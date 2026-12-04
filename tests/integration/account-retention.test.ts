// Integration tests for account deletion, child deletion cascade/isolation,
// and locked-account retention purge (issue #31; AC-04/AC-10/AC-12/AC-14/
// AC-16; FR-10/FR-11/FR-12/FR-36/FR-37/FR-38; TR-08).
//
// Skipped unless TEST_DATABASE_URL points at a disposable PostgreSQL 16
// database with the migrated schema (`npm run migrate`).
import { spawnSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { Pool, type QueryResult } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const describeDb = TEST_DATABASE_URL ? describe : describe.skip;

// Pin cloud launch-enabled env before importing modules that lazily read env.
// STRIPE_API_BASE points at a dead local port so any unintended live Stripe
// call fails hermetically.
process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.AUTH_SECRET =
  "integration-test-secret-not-a-real-secret-0123456789";
process.env.APP_URL = "https://127.0.0.1:4173";
process.env.DEPLOYMENT_MODE = "cloud";
process.env.CLOUD_APP_ENABLED = "true";
process.env.SMTP_HOST = "127.0.0.1";
process.env.SMTP_PORT = "1025";
process.env.SMTP_USER = "integration";
process.env.SMTP_PASSWORD = "integration";
process.env.STRIPE_SECRET_KEY = "sk_test_not_a_real_key";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_local_fixture_secret";
process.env.STRIPE_PRICE_ID = "price_test_monthly_sgd5";
process.env.STRIPE_API_BASE = "http://127.0.0.1:9";

import "../../src/server/db/register-database-check";
import "../../src/server/auth/register-checks";
import "../../src/server/billing/register-checks";

const PASSWORD = "correct-horse-battery-31";
let pool: Pool;

type SeededOwner = {
  userId: string;
  email: string;
  childId: string;
  childNickname: string;
  templateId: string;
  dayLogId: string;
  entryId: string;
  sessionToken: string;
};

function signedCookieHeaders(token: string): Headers {
  const sig = createHmac("sha256", process.env.AUTH_SECRET ?? "")
    .update(token)
    .digest("base64");
  const value = encodeURIComponent(`${token}.${sig}`);
  return new Headers({
    cookie: `__Secure-better-auth.session_token=${value}`,
  });
}

async function seedOwnerWithFullData(
  label: string,
  opts: {
    emailOverride?: string;
    childNickname?: string;
    entryNote?: string;
    subscription?: {
      status: string;
      stripeCustomerId?: string;
      stripeSubscriptionId?: string | null;
      currentPeriodEnd?: Date | null;
      paymentFailedAt?: Date | null;
      accessEndAt?: Date | null;
      updatedAt?: Date;
    };
    withMarketingConsent?: boolean;
  } = {},
): Promise<SeededOwner> {
  const { hashPassword } = await import("better-auth/crypto");
  const userId = randomUUID();
  const email =
    opts.emailOverride ?? `${label}.${randomUUID()}@retention.test.example`;
  const childNickname = opts.childNickname ?? `Baby-${label.slice(0, 8)}`;
  const passwordHash = await hashPassword(PASSWORD);

  await pool.query(
    `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, true, now(), now())`,
    [userId, label, email],
  );
  await pool.query(
    `INSERT INTO "account" ("id", "accountId", "providerId", "userId", "password", "createdAt", "updatedAt")
     VALUES ($1, $2, 'credential', $3, $4, now(), now())`,
    [randomUUID(), userId, userId, passwordHash],
  );

  // Two active sessions + one password-reset verification token
  const sessionToken =
    randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
  await pool.query(
    `INSERT INTO "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId")
     VALUES ($1, now() + interval '30 days', $2, now(), now(), $3),
            ($4, now() + interval '30 days', $5, now(), now(), $3)`,
    [randomUUID(), sessionToken, userId, randomUUID(), randomUUID()],
  );
  await pool.query(
    `INSERT INTO "verification" ("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, now() + interval '1 hour', now(), now())`,
    [randomUUID(), `reset-password:${randomUUID()}`, userId],
  );

  // Child, template, day log, care entry
  const childRes = await pool.query<{ id: string }>(
    `INSERT INTO "child_profile" ("user_id", "nickname") VALUES ($1, $2) RETURNING "id"`,
    [userId, childNickname],
  );
  const childId = childRes.rows[0].id;

  const tmplRes = await pool.query<{ id: string }>(
    `INSERT INTO "sheet_template" ("user_id", "name", "config")
     VALUES ($1, $2, $3) RETURNING "id"`,
    [userId, `Template ${label}`, JSON.stringify({ items: [{ label: "Feed" }] })],
  );
  const templateId = tmplRes.rows[0].id;

  const logRes = await pool.query<{ id: string }>(
    `INSERT INTO "day_log" ("user_id", "child_id", "log_date", "template_id", "config_snapshot")
     VALUES ($1, $2, '2026-12-01', $3, $4) RETURNING "id"`,
    [userId, childId, templateId, JSON.stringify({ items: [{ label: "Feed" }] })],
  );
  const dayLogId = logRes.rows[0].id;

  const entryRes = await pool.query<{ id: string }>(
    `INSERT INTO "care_entry" ("day_log_id", "item_index", "item_label", "occurred_time", "value", "note", "client_key")
     VALUES ($1, 0, 'Feed', '08:30:00', '120ml', $2, $3) RETURNING "id"`,
    [dayLogId, opts.entryNote ?? `Note for ${label}`, randomUUID()],
  );
  const entryId = entryRes.rows[0].id;

  if (opts.subscription) {
    await pool.query(
      `INSERT INTO "subscription" (
         "user_id", "stripe_customer_id", "stripe_subscription_id", "price_id",
         "status", "current_period_end", "cancel_at_period_end",
         "payment_failed_at", "access_end_at", "updated_at"
       ) VALUES ($1, $2, $3, 'price_test_monthly_sgd5', $4, $5, false, $6, $7, $8)`,
      [
        userId,
        opts.subscription.stripeCustomerId ?? `cus_${randomUUID().slice(0, 12)}`,
        opts.subscription.stripeSubscriptionId === undefined
          ? `sub_${randomUUID().slice(0, 12)}`
          : opts.subscription.stripeSubscriptionId,
        opts.subscription.status,
        opts.subscription.currentPeriodEnd ?? null,
        opts.subscription.paymentFailedAt ?? null,
        opts.subscription.accessEndAt ?? null,
        opts.subscription.updatedAt ?? new Date(),
      ],
    );
  }

  if (opts.withMarketingConsent) {
    await pool.query(
      `INSERT INTO "marketing_consent_event" ("user_id", "purpose", "action", "text_version", "source")
       VALUES ($1, 'marketing_data', 'granted', 'v1', 'account_settings')`,
      [userId],
    );
  }

  return {
    userId,
    email,
    childId,
    childNickname,
    templateId,
    dayLogId,
    entryId,
    sessionToken,
  };
}

async function ownerTableCounts(
  owner: Pick<SeededOwner, "userId" | "email" | "dayLogId">,
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const queries: Array<[string, string, unknown[]]> = [
    ["user", `SELECT count(*)::int AS n FROM "user" WHERE "id" = $1`, [owner.userId]],
    ["session", `SELECT count(*)::int AS n FROM "session" WHERE "userId" = $1`, [owner.userId]],
    ["account", `SELECT count(*)::int AS n FROM "account" WHERE "userId" = $1`, [owner.userId]],
    [
      "verification",
      `SELECT count(*)::int AS n FROM "verification" WHERE "value" = $1 OR "identifier" = $2`,
      [owner.userId, owner.email],
    ],
    [
      "child_profile",
      `SELECT count(*)::int AS n FROM "child_profile" WHERE "user_id" = $1`,
      [owner.userId],
    ],
    [
      "sheet_template",
      `SELECT count(*)::int AS n FROM "sheet_template" WHERE "user_id" = $1`,
      [owner.userId],
    ],
    ["day_log", `SELECT count(*)::int AS n FROM "day_log" WHERE "user_id" = $1`, [owner.userId]],
    [
      "care_entry",
      `SELECT count(*)::int AS n FROM "care_entry" WHERE "day_log_id" = $1`,
      [owner.dayLogId],
    ],
    [
      "subscription",
      `SELECT count(*)::int AS n FROM "subscription" WHERE "user_id" = $1`,
      [owner.userId],
    ],
    [
      "marketing_consent_event",
      `SELECT count(*)::int AS n FROM "marketing_consent_event" WHERE "user_id" = $1`,
      [owner.userId],
    ],
  ];
  for (const [name, sql, params] of queries) {
    const res = await pool.query<{ n: number }>(sql, params);
    counts[name] = res.rows[0].n;
  }
  return counts;
}

const OWNER_ROWS_INTACT = {
  user: 1,
  session: 2,
  account: 1,
  verification: 1,
  child_profile: 1,
  sheet_template: 1,
  day_log: 1,
  care_entry: 1,
  subscription: 1,
  marketing_consent_event: 0,
};

const OWNER_ROWS_DELETED = {
  user: 0,
  session: 0,
  account: 0,
  verification: 0,
  child_profile: 0,
  sheet_template: 0,
  day_log: 0,
  care_entry: 0,
  subscription: 0,
  marketing_consent_event: 0,
};

const CLOUD_ENV: Record<string, string | undefined> = {
  DEPLOYMENT_MODE: "cloud",
  STRIPE_SECRET_KEY: "sk_test_not_a_real_key",
};

/**
 * A locked mirror row whose two-month retention window has elapsed at
 * `PURGE_NOW`.
 */
const PURGE_ACCESS_END = new Date("2026-10-01T00:00:00.000Z");
const PURGE_NOW = new Date("2026-12-10T00:00:00.000Z");

const LOCK_MIRROR_SQL = `SELECT "user_id" FROM "subscription"
  WHERE "user_id" = $1 FOR UPDATE`;

/**
 * Waits until some OTHER session is blocked on the subscription mirror row
 * lock — the deletion sequence's `SELECT … FOR UPDATE`, or a mirror write
 * queued behind it — so a controlled transition can commit INSIDE the purge's
 * selection → lock window. Same technique as the day-log ownership race in
 * logs.test.ts. Fails the test on timeout instead of passing vacuously.
 */
async function waitForMirrorLockWait(): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const activity = await pool.query(
      `SELECT 1 FROM pg_stat_activity
       WHERE wait_event_type = 'Lock'
         AND state = 'active'
         AND query ILIKE '%"subscription"%'
         AND (query ILIKE '%for update%'
              OR query ILIKE 'update "subscription"%')`,
    );
    if ((activity.rowCount ?? 0) > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("no session reached the subscription mirror lock wait");
}

/**
 * Takes the owner's mirror row lock without waiting. Resolves immediately
 * when it is free; rejects with SQLSTATE 55P03 while another session holds
 * it — a deterministic probe for "is the mirror row locked right now?".
 */
async function tryLockMirrorNowait(userId: string): Promise<void> {
  const prober = await pool.connect();
  try {
    await prober.query(
      `SELECT 1 FROM "subscription" WHERE "user_id" = $1 FOR UPDATE NOWAIT`,
      [userId],
    );
  } finally {
    prober.release();
  }
}

/**
 * Holds the owner's mirror row lock in a separate session, writes
 * `transitionSql` inside it (uncommitted), starts `startConcurrent`, waits
 * until that work is provably blocked on the lock, and only then commits and
 * releases. The concurrent work therefore re-reads the mirror strictly after
 * the transition committed — a deterministic stand-in for a webhook landing
 * between the purge's selection and its per-account decision.
 */
async function runAcrossMirrorTransition<T>(
  userId: string,
  transitionSql: string,
  transitionParams: unknown[],
  startConcurrent: () => Promise<T>,
): Promise<T> {
  const locker = await pool.connect();
  let pending: Promise<T> | null = null;
  let committed = false;
  try {
    await locker.query("BEGIN");
    await locker.query(LOCK_MIRROR_SQL, [userId]);
    await locker.query(transitionSql, transitionParams);
    pending = startConcurrent();
    await waitForMirrorLockWait();
    await locker.query("COMMIT");
    committed = true;
    return await pending;
  } finally {
    if (!committed) {
      await locker.query("ROLLBACK").catch(() => {});
      // Let the blocked work drain behind the rollback instead of leaking.
      pending?.catch(() => {});
    }
    locker.release();
  }
}

describeDb("account deletion, child deletion, and locked retention purge (#31)", () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DATABASE_URL });
  });

  afterAll(async () => {
    const { getDatabasePool } = await import("../../src/server/db/pool");
    await pool.end();
    await getDatabasePool().end().catch(() => {});
  });

  it("cloud user-initiated account deletion requires re-auth, cancels Stripe first, hard-deletes all owner rows/sessions, and kills endpoints", async () => {
    const { deleteOwnedAccount } = await import(
      "../../src/server/auth/account-delete"
    );
    const { getAuthInstance } = await import(
      "../../src/server/auth/instance"
    );
    const { handleExportRequest } = await import(
      "../../src/server/handlers/export"
    );

    const subId = `sub_del_ok_${randomUUID().slice(0, 8)}`;
    const owner = await seedOwnerWithFullData("cloud-del", {
      subscription: {
        status: "active",
        stripeSubscriptionId: subId,
        currentPeriodEnd: new Date("2027-01-01T00:00:00.000Z"),
      },
      withMarketingConsent: true,
    });
    const bystander = await seedOwnerWithFullData("bystander", {
      subscription: {
        status: "active",
        currentPeriodEnd: new Date("2027-01-01T00:00:00.000Z"),
      },
    });
    // Non-owner tables that MUST survive user deletion (ADR-003 §4 + FR-30)
    const suppressionHash = `hash_${randomUUID()}`;
    const stripeEventId = `evt_${randomUUID()}`;
    await pool.query(
      `INSERT INTO "marketing_suppression" ("subject_hash", "reason", "source")
       VALUES ($1, 'withdrawal', 'account_settings')`,
      [suppressionHash],
    );
    await pool.query(
      `INSERT INTO "stripe_event" ("id", "type", "outcome")
       VALUES ($1, 'customer.subscription.updated', 'applied')`,
      [stripeEventId],
    );

    const now = new Date("2026-12-04T12:00:00.000Z");
    const staleSession = new Date(now.getTime() - 16 * 60 * 1000);
    const freshSession = new Date(now.getTime() - 5 * 60 * 1000);

    const canceller = vi.fn(async () => {});

    // 1. Stale session without password -> rejected, no Stripe call, no deletion
    const staleDenied = await deleteOwnedAccount({
      userId: owner.userId,
      sessionCreatedAt: staleSession,
      confirm: "DELETE",
      now,
      pool,
      cancelSubscription: canceller,
    });
    expect(staleDenied.ok).toBe(false);
    if (!staleDenied.ok) {
      expect(staleDenied.error.code).toBe("VALIDATION");
    }
    expect(canceller).not.toHaveBeenCalled();

    // 2. Wrong password EVEN on a fresh session -> rejected, no deletion
    const wrongPass = await deleteOwnedAccount({
      userId: owner.userId,
      sessionCreatedAt: freshSession,
      confirm: "DELETE",
      password: "wrong-password-attempt",
      now,
      pool,
      cancelSubscription: canceller,
    });
    expect(wrongPass.ok).toBe(false);
    expect(canceller).not.toHaveBeenCalled();

    // Pre-delete session works on export endpoint
    const preExport = await handleExportRequest(
      "GET",
      signedCookieHeaders(owner.sessionToken),
    );
    expect(preExport.status).toBe(200);

    // 3. Stale session WITH correct password -> cancels Stripe first, then hard-deletes all owner rows
    const order: string[] = [];
    const trackedCanceller = vi.fn(async (id: string) => {
      order.push(`stripe:${id}`);
      // Verify local user row STILL exists while Stripe cancel runs
      const check = await pool.query(
        `SELECT count(*)::int AS n FROM "user" WHERE "id" = $1`,
        [owner.userId],
      );
      expect(check.rows[0].n).toBe(1);
    });

    const deleted = await deleteOwnedAccount({
      userId: owner.userId,
      sessionCreatedAt: staleSession,
      confirm: "DELETE",
      password: PASSWORD,
      now,
      pool,
      cancelSubscription: trackedCanceller,
    });
    expect(deleted).toEqual({ ok: true, data: { deleted: true } });
    expect(trackedCanceller).toHaveBeenCalledTimes(1);
    expect(order).toEqual([`stripe:${subId}`]);

    // Zero rows across EVERY owner table
    expect(await ownerTableCounts(owner)).toEqual({
      user: 0,
      session: 0,
      account: 0,
      verification: 0,
      child_profile: 0,
      sheet_template: 0,
      day_log: 0,
      care_entry: 0,
      subscription: 0,
      marketing_consent_event: 0,
    });

    // Bystander, suppression, and global stripe_event untouched
    const bystanderCounts = await ownerTableCounts(bystander);
    expect(bystanderCounts.user).toBe(1);
    expect(bystanderCounts.child_profile).toBe(1);
    expect(bystanderCounts.care_entry).toBe(1);

    const supp = await pool.query(
      `SELECT count(*)::int AS n FROM "marketing_suppression" WHERE "subject_hash" = $1`,
      [suppressionHash],
    );
    expect(supp.rows[0].n).toBe(1);
    const evt = await pool.query(
      `SELECT count(*)::int AS n FROM "stripe_event" WHERE "id" = $1`,
      [stripeEventId],
    );
    expect(evt.rows[0].n).toBe(1);

    // Post-delete session & endpoint checks
    const postSession = await getAuthInstance().api.getSession({
      headers: signedCookieHeaders(owner.sessionToken),
    });
    expect(postSession).toBeNull();

    const postExport = await handleExportRequest(
      "GET",
      signedCookieHeaders(owner.sessionToken),
    );
    expect(postExport.status).toBe(401);
  });

  it("cloud Stripe cancellation failure aborts user deletion with zero local rows removed", async () => {
    const { deleteOwnedAccount } = await import(
      "../../src/server/auth/account-delete"
    );
    const { handleExportRequest } = await import(
      "../../src/server/handlers/export"
    );

    const owner = await seedOwnerWithFullData("stripe-fail", {
      subscription: {
        status: "active",
        currentPeriodEnd: new Date("2027-01-01T00:00:00.000Z"),
      },
      withMarketingConsent: true,
    });

    const now = new Date("2026-12-04T12:00:00.000Z");
    const result = await deleteOwnedAccount({
      userId: owner.userId,
      sessionCreatedAt: new Date(now.getTime() - 60_000),
      confirm: "DELETE",
      now,
      pool,
      cancelSubscription: async () => {
        throw new Error("Stripe 503 service unavailable");
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("DEPENDENCY_UNAVAILABLE");
      expect(result.error.message.toLowerCase()).toContain("support");
    }

    // EVERY owner row remains intact
    expect(await ownerTableCounts(owner)).toEqual({
      user: 1,
      session: 2,
      account: 1,
      verification: 1,
      child_profile: 1,
      sheet_template: 1,
      day_log: 1,
      care_entry: 1,
      subscription: 1,
      marketing_consent_event: 1,
    });

    // Existing session still works
    const postExport = await handleExportRequest(
      "GET",
      signedCookieHeaders(owner.sessionToken),
    );
    expect(postExport.status).toBe(200);
  });

  it("self-host account deletion works with zero Stripe configuration (AC-12/AC-14)", async () => {
    const { deleteOwnedAccount } = await import(
      "../../src/server/auth/account-delete"
    );
    const owner = await seedOwnerWithFullData("selfhost-del");
    const now = new Date("2026-12-04T12:00:00.000Z");

    // Self-host env with NO Stripe variables whatsoever
    const selfhostEnv: Record<string, string | undefined> = {
      DEPLOYMENT_MODE: "selfhost",
      DATABASE_URL: TEST_DATABASE_URL,
      AUTH_SECRET: process.env.AUTH_SECRET,
      APP_URL: "http://127.0.0.1:4173",
    };

    const result = await deleteOwnedAccount({
      userId: owner.userId,
      sessionCreatedAt: new Date(now.getTime() - 2 * 60 * 1000),
      confirm: "DELETE",
      now,
      env: selfhostEnv,
      pool,
    });
    expect(result).toEqual({ ok: true, data: { deleted: true } });

    expect(await ownerTableCounts(owner)).toEqual({
      user: 0,
      session: 0,
      account: 0,
      verification: 0,
      child_profile: 0,
      sheet_template: 0,
      day_log: 0,
      care_entry: 0,
      subscription: 0,
      marketing_consent_event: 0,
    });
  });

  it("billing-only onboarding account can delete; locked account has no login or settings exception (FR-11/OD-01)", async () => {
    const { requireSettingsAccess, signInAllowedForEmail } = await import(
      "../../src/server/billing/entitlement"
    );
    const { deleteOwnedAccount } = await import(
      "../../src/server/auth/account-delete"
    );

    const onboarding = await seedOwnerWithFullData("onboarding");
    const locked = await seedOwnerWithFullData("locked-no-exc", {
      subscription: {
        status: "canceled",
        currentPeriodEnd: new Date("2026-11-01T00:00:00.000Z"),
        accessEndAt: new Date("2026-11-01T00:00:00.000Z"),
      },
    });
    const now = new Date("2026-12-04T12:00:00.000Z");

    // Locked account: sign-in refused, settings denied (no exception)
    expect(await signInAllowedForEmail(locked.email, now)).toBe(false);
    const lockedSettings = await requireSettingsAccess(locked.userId, now);
    expect(lockedSettings?.ok).toBe(false);
    if (lockedSettings && !lockedSettings.ok) {
      expect(lockedSettings.error.code).toBe("FORBIDDEN");
    }

    // Billing-only onboarding account: settings allowed & can delete itself
    expect(await requireSettingsAccess(onboarding.userId, now)).toBeNull();
    const deleted = await deleteOwnedAccount({
      userId: onboarding.userId,
      sessionCreatedAt: new Date(now.getTime() - 60_000),
      confirm: "DELETE",
      now,
      pool,
    });
    expect(deleted).toEqual({ ok: true, data: { deleted: true } });
  });

  it("local hard-delete rolls back atomically on mid-transaction database failure (TR-08)", async () => {
    const { hardDeleteUserAccount } = await import(
      "../../src/server/care/account-delete"
    );
    const owner = await seedOwnerWithFullData("tx-rollback", {
      subscription: {
        status: "canceled",
        accessEndAt: new Date("2026-09-01T00:00:00.000Z"),
      },
    });

    const trigName = `test_fail_child_del_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
    await pool.query(
      `CREATE OR REPLACE FUNCTION ${trigName}_fn() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN RAISE EXCEPTION 'injected child_profile delete failure'; END; $$;`,
    );
    await pool.query(
      `CREATE TRIGGER ${trigName} BEFORE DELETE ON "child_profile"
       FOR EACH ROW WHEN (OLD."user_id" = '${owner.userId}')
       EXECUTE FUNCTION ${trigName}_fn();`,
    );

    try {
      await expect(
        hardDeleteUserAccount(owner.userId, { pool }),
      ).rejects.toThrow("injected child_profile delete failure");

      // Nothing was partially deleted — sessions, verification, user, child, logs, entries all rolled back
      expect(await ownerTableCounts(owner)).toEqual({
        user: 1,
        session: 2,
        account: 1,
        verification: 1,
        child_profile: 1,
        sheet_template: 1,
        day_log: 1,
        care_entry: 1,
        subscription: 1,
        marketing_consent_event: 0,
      });
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS ${trigName} ON "child_profile"`);
      await pool.query(`DROP FUNCTION IF EXISTS ${trigName}_fn()`);
    }
  });

  it("two-account child deletion requires exact confirmation, cascades logs/entries, and returns 404 for cross-owner IDs (AC-04/AC-14)", async () => {
    const { deleteChildConfirmed } = await import(
      "../../src/server/care/children"
    );

    const ownerA = await seedOwnerWithFullData("child-owner-a", {
      childNickname: "Milo",
    });
    const ownerB = await seedOwnerWithFullData("child-owner-b", {
      childNickname: "Luna",
    });

    // Give ownerA a second child with its own log + entry to verify sibling survives
    const siblingRes = await pool.query<{ id: string }>(
      `INSERT INTO "child_profile" ("user_id", "nickname") VALUES ($1, 'Pip') RETURNING "id"`,
      [ownerA.userId],
    );
    const siblingChildId = siblingRes.rows[0].id;
    const siblingLogRes = await pool.query<{ id: string }>(
      `INSERT INTO "day_log" ("user_id", "child_id", "log_date", "config_snapshot")
       VALUES ($1, $2, '2026-12-02', '{"items":[{"label":"Sleep"}]}') RETURNING "id"`,
      [ownerA.userId, siblingChildId],
    );
    await pool.query(
      `INSERT INTO "care_entry" ("day_log_id", "item_index", "item_label", "occurred_time", "client_key")
       VALUES ($1, 0, 'Sleep', '13:00:00', $2)`,
      [siblingLogRes.rows[0].id, randomUUID()],
    );

    // 1. Cross-owner delete (even with exact matching nickname!) -> NOT_FOUND (404)
    const crossOwner = await deleteChildConfirmed(
      ownerB.userId,
      ownerA.childId,
      ownerA.childNickname,
    );
    expect(crossOwner).toEqual({
      ok: false,
      error: { code: "NOT_FOUND", message: "Not found" },
    });

    // 2. Owner A with wrong confirmation -> VALIDATION, nothing deleted
    const wrongConfirm = await deleteChildConfirmed(
      ownerA.userId,
      ownerA.childId,
      "milo",
    );
    expect(wrongConfirm.ok).toBe(false);
    if (!wrongConfirm.ok) {
      expect(wrongConfirm.error.code).toBe("VALIDATION");
    }

    // Verify Owner A's child + log + entry still exist
    const beforeLogs = await pool.query(
      `SELECT count(*)::int AS n FROM "day_log" WHERE "child_id" = $1`,
      [ownerA.childId],
    );
    expect(beforeLogs.rows[0].n).toBe(1);

    // 3. Owner A with exact confirmation -> deletes child and cascades logs/entries
    const okDelete = await deleteChildConfirmed(
      ownerA.userId,
      ownerA.childId,
      ownerA.childNickname,
    );
    expect(okDelete).toEqual({ ok: true, data: { deleted: true } });

    const afterChild = await pool.query(
      `SELECT count(*)::int AS n FROM "child_profile" WHERE "id" = $1`,
      [ownerA.childId],
    );
    const afterLogs = await pool.query(
      `SELECT count(*)::int AS n FROM "day_log" WHERE "id" = $1`,
      [ownerA.dayLogId],
    );
    const afterEntries = await pool.query(
      `SELECT count(*)::int AS n FROM "care_entry" WHERE "day_log_id" = $1`,
      [ownerA.dayLogId],
    );
    expect(afterChild.rows[0].n).toBe(0);
    expect(afterLogs.rows[0].n).toBe(0);
    expect(afterEntries.rows[0].n).toBe(0);

    // Sibling child, Owner A's template, and Owner B's child/logs/entries survive
    const siblingCheck = await pool.query(
      `SELECT count(*)::int AS n FROM "care_entry" WHERE "day_log_id" = $1`,
      [siblingLogRes.rows[0].id],
    );
    expect(siblingCheck.rows[0].n).toBe(1);
    const ownerBCounts = await ownerTableCounts(ownerB);
    expect(ownerBCounts.child_profile).toBe(1);
    expect(ownerBCounts.day_log).toBe(1);
    expect(ownerBCounts.care_entry).toBe(1);
  });

  it("PostgreSQL UTC 2-month interval matches retentionPurgeAt across month-end and leap-year edges", async () => {
    const { retentionPurgeAt } = await import(
      "../../src/server/billing/retention-purge"
    );
    const anchors = [
      "2026-12-31T12:00:00.000Z", // non-leap -> Feb 28
      "2027-12-31T12:00:00.000Z", // leap -> Feb 29
      "2026-07-31T10:15:30.000Z", // 31 -> 30 (Sep 30)
      "2026-01-31T00:00:00.000Z", // 31 -> 31 (Mar 31)
      "2026-02-28T08:00:00.000Z", // Feb 28 -> Apr 28
      "2028-02-29T08:00:00.000Z", // Feb 29 -> Apr 29
    ];
    for (const iso of anchors) {
      const res = await pool.query<{ cutoff: Date }>(
        `SELECT (($1::timestamptz AT TIME ZONE 'UTC') + INTERVAL '2 months') AT TIME ZONE 'UTC' AS cutoff`,
        [iso],
      );
      expect(res.rows[0].cutoff.toISOString()).toBe(
        retentionPurgeAt(new Date(iso)).toISOString(),
      );
    }
  });

  it("retention purge enforces controlled-clock boundaries, Stripe cancel failure/retry, untouched accounts, idempotency, batch limit, and self-host safety", async () => {
    const { runRetentionPurge } = await import(
      "../../src/server/billing/retention-purge"
    );

    // Clean any leftover subscription rows from earlier tests so batch counts are exact
    await pool.query(`DELETE FROM "subscription"`);

    // 1. Locked terminal (canceled) at Dec 31, 2026 -> cutoff 2027-02-28T12:00:00.000Z
    const lockedTerminal = await seedOwnerWithFullData("purge-term", {
      subscription: {
        status: "canceled",
        stripeSubscriptionId: `sub_term_${randomUUID().slice(0, 8)}`,
        accessEndAt: new Date("2026-12-31T12:00:00.000Z"),
      },
    });
    // 2. Locked non-terminal (unpaid) at Dec 31, 2026 -> cutoff 2027-02-28T12:00:00.000Z
    const unpaidSubId = `sub_unpaid_${randomUUID().slice(0, 8)}`;
    const lockedUnpaid = await seedOwnerWithFullData("purge-unpaid", {
      subscription: {
        status: "unpaid",
        stripeSubscriptionId: unpaidSubId,
        accessEndAt: new Date("2026-12-31T12:00:00.000Z"),
      },
    });
    // 3. Locked post-grace past_due (non-terminal) at Nov 15, 2026 -> already past cutoff
    const pastDueSubId = `sub_pd_${randomUUID().slice(0, 8)}`;
    const lockedPastDue = await seedOwnerWithFullData("purge-pd", {
      subscription: {
        status: "past_due",
        stripeSubscriptionId: pastDueSubId,
        paymentFailedAt: new Date("2026-11-01T12:00:00.000Z"),
        accessEndAt: new Date("2026-11-15T12:00:00.000Z"),
      },
    });
    // 4. Active unexpired user (MUST remain untouched)
    const activeUser = await seedOwnerWithFullData("keep-active", {
      subscription: {
        status: "active",
        currentPeriodEnd: new Date("2027-06-01T00:00:00.000Z"),
        accessEndAt: null,
      },
    });
    // 5. In-grace past_due user (MUST remain untouched)
    const inGraceUser = await seedOwnerWithFullData("keep-grace", {
      subscription: {
        status: "past_due",
        paymentFailedAt: new Date("2027-02-26T00:00:00.000Z"),
        accessEndAt: null,
      },
    });
    // 6. Never-subscribed user (MUST remain untouched)
    const neverSubUser = await seedOwnerWithFullData("keep-nosub");
    // 7. Incomplete onboarding user (MUST remain untouched)
    const incompleteUser = await seedOwnerWithFullData("keep-incomp", {
      subscription: {
        status: "incomplete",
        accessEndAt: null,
      },
    });
    // 8. Defense-in-depth: active unexpired row with stale non-null access_end_at (MUST be skipped)
    const staleActiveUser = await seedOwnerWithFullData("keep-stale-active", {
      subscription: {
        status: "active",
        currentPeriodEnd: new Date("2027-06-01T00:00:00.000Z"),
        accessEndAt: new Date("2026-10-01T00:00:00.000Z"),
      },
    });

    const cloudEnv: Record<string, string | undefined> = {
      DEPLOYMENT_MODE: "cloud",
      STRIPE_SECRET_KEY: "sk_test_not_a_real_key",
    };

    // A. Self-host mode MUST be a complete no-op (no Stripe needed, zero rows touched)
    const selfhostRes = await runRetentionPurge({
      pool,
      now: new Date("2027-03-10T00:00:00.000Z"),
      env: { DEPLOYMENT_MODE: "selfhost" },
    });
    expect(selfhostRes.ok).toBe(true);
    expect(selfhostRes.outcome).toBe("noop_selfhost");
    expect((await ownerTableCounts(lockedPastDue)).user).toBe(1);

    // B. 1 ms BEFORE Dec 31 -> Feb 28 cutoff: only lockedPastDue is eligible; lockedTerminal & lockedUnpaid retained
    const justBefore = new Date("2027-02-28T11:59:59.999Z");
    const dryBefore = await runRetentionPurge({
      pool,
      now: justBefore,
      dryRun: true,
      env: cloudEnv,
    });
    expect(dryBefore.ok).toBe(true);
    expect(dryBefore.outcome).toBe("dry_run_ok");
    expect(dryBefore.counts.selected).toBe(2); // lockedPastDue + staleActiveUser
    expect(dryBefore.counts.wouldDelete).toBe(1);
    expect(dryBefore.counts.wouldCancelStripe).toBe(1);
    expect(dryBefore.counts.skippedNotLocked).toBe(1);
    // Dry run deleted nothing
    expect((await ownerTableCounts(lockedPastDue)).user).toBe(1);

    const canceledIds: string[] = [];
    const realBefore = await runRetentionPurge({
      pool,
      now: justBefore,
      dryRun: false,
      env: cloudEnv,
      cancelSubscription: async (subId) => {
        canceledIds.push(subId);
      },
    });
    expect(realBefore.ok).toBe(true);
    expect(realBefore.outcome).toBe("completed");
    expect(realBefore.counts.deleted).toBe(1);
    expect(realBefore.counts.stripeCanceled).toBe(1);
    expect(realBefore.counts.skippedNotLocked).toBe(1);
    expect(canceledIds).toEqual([pastDueSubId]);

    // lockedPastDue is completely gone; lockedTerminal & lockedUnpaid STILL retained (1 ms before boundary)
    expect((await ownerTableCounts(lockedPastDue)).user).toBe(0);
    expect((await ownerTableCounts(lockedTerminal)).user).toBe(1);
    expect((await ownerTableCounts(lockedUnpaid)).user).toBe(1);

    // C. AT exact boundary (2027-02-28T12:00:00.000Z): Stripe cancel fails for unpaid user ->
    //    lockedTerminal deleted cleanly; lockedUnpaid skipped with ALL rows intact + recorded failure
    const exactBoundary = new Date("2027-02-28T12:00:00.000Z");
    const boundaryWithFailure = await runRetentionPurge({
      pool,
      now: exactBoundary,
      dryRun: false,
      env: cloudEnv,
      cancelSubscription: async (subId) => {
        if (subId === unpaidSubId) {
          throw new Error("Stripe 500 failure");
        }
      },
    });
    expect(boundaryWithFailure.ok).toBe(false);
    expect(boundaryWithFailure.outcome).toBe("completed_with_failures");
    expect(boundaryWithFailure.counts.deleted).toBe(1);
    expect(boundaryWithFailure.counts.stripeAlreadyTerminal).toBe(1);
    expect(boundaryWithFailure.counts.skippedCancelFailed).toBe(1);
    expect(boundaryWithFailure.counts.skippedNotLocked).toBe(1);

    expect(await ownerTableCounts(lockedTerminal)).toEqual({
      user: 0,
      session: 0,
      account: 0,
      verification: 0,
      child_profile: 0,
      sheet_template: 0,
      day_log: 0,
      care_entry: 0,
      subscription: 0,
      marketing_consent_event: 0,
    });
    // Failed unpaid user keeps EVERY row intact for retry
    expect(await ownerTableCounts(lockedUnpaid)).toEqual({
      user: 1,
      session: 2,
      account: 1,
      verification: 1,
      child_profile: 1,
      sheet_template: 1,
      day_log: 1,
      care_entry: 1,
      subscription: 1,
      marketing_consent_event: 0,
    });

    // D. Next run succeeds for unpaid user (Stripe cancel succeeds, then hard-delete)
    const retryCanceled: string[] = [];
    const retryRun = await runRetentionPurge({
      pool,
      now: exactBoundary,
      dryRun: false,
      env: cloudEnv,
      cancelSubscription: async (subId) => {
        retryCanceled.push(subId);
      },
    });
    expect(retryRun.ok).toBe(true);
    expect(retryRun.outcome).toBe("completed");
    expect(retryRun.counts.deleted).toBe(1);
    expect(retryRun.counts.stripeCanceled).toBe(1);
    expect(retryCanceled).toEqual([unpaidSubId]);
    expect((await ownerTableCounts(lockedUnpaid)).user).toBe(0);

    // E. Idempotent re-run: deletes 0, succeeds cleanly
    const idempotentRun = await runRetentionPurge({
      pool,
      now: exactBoundary,
      dryRun: false,
      env: cloudEnv,
      cancelSubscription: async () => {
        throw new Error("should not be called on idempotent run");
      },
    });
    expect(idempotentRun.ok).toBe(true);
    expect(idempotentRun.counts.deleted).toBe(0);
    expect(idempotentRun.counts.skippedNotLocked).toBe(1);

    // F. Every non-eligible account remains 100% untouched
    for (const kept of [
      activeUser,
      inGraceUser,
      neverSubUser,
      incompleteUser,
      staleActiveUser,
    ]) {
      const c = await ownerTableCounts(kept);
      expect(c.user).toBe(1);
      expect(c.child_profile).toBe(1);
      expect(c.day_log).toBe(1);
      expect(c.care_entry).toBe(1);
    }

    // G. Bounded batch size (`limit`) + `hasMore`
    await pool.query(`DELETE FROM "subscription"`);
    const b1 = await seedOwnerWithFullData("batch-1", {
      subscription: {
        status: "canceled",
        accessEndAt: new Date("2026-10-01T00:00:00.000Z"),
      },
    });
    const b2 = await seedOwnerWithFullData("batch-2", {
      subscription: {
        status: "canceled",
        accessEndAt: new Date("2026-10-02T00:00:00.000Z"),
      },
    });
    const b3 = await seedOwnerWithFullData("batch-3", {
      subscription: {
        status: "canceled",
        accessEndAt: new Date("2026-10-03T00:00:00.000Z"),
      },
    });

    const firstBatch = await runRetentionPurge({
      pool,
      now: new Date("2027-01-01T00:00:00.000Z"),
      limit: 2,
      env: cloudEnv,
    });
    expect(firstBatch.ok).toBe(true);
    expect(firstBatch.counts.selected).toBe(2);
    expect(firstBatch.counts.deleted).toBe(2);
    expect(firstBatch.hasMore).toBe(true);
    expect((await ownerTableCounts(b1)).user).toBe(0);
    expect((await ownerTableCounts(b2)).user).toBe(0);
    expect((await ownerTableCounts(b3)).user).toBe(1);

    const secondBatch = await runRetentionPurge({
      pool,
      now: new Date("2027-01-01T00:00:00.000Z"),
      limit: 2,
      env: cloudEnv,
    });
    expect(secondBatch.ok).toBe(true);
    expect(secondBatch.counts.selected).toBe(1);
    expect(secondBatch.counts.deleted).toBe(1);
    expect(secondBatch.hasMore).toBe(false);
    expect((await ownerTableCounts(b3)).user).toBe(0);
  });

  it("one-shot CLI command runs dry-run and real-run with clean counts-only log hygiene (FR-38; AC-14/AC-16)", async () => {
    await pool.query(`DELETE FROM "subscription"`);

    const sentinelEmail = `sentinel-cli-${randomUUID().slice(0, 8)}@hygiene.test.example`;
    const sentinelNick = "SentinelBabyNick99";
    const sentinelNote = "SensitiveCareNoteXYZ88";
    const sentinelCustomer = `cus_hygiene_${randomUUID().slice(0, 8)}`;
    const sentinelSub = `sub_hygiene_${randomUUID().slice(0, 8)}`;

    const target = await seedOwnerWithFullData("cli-target", {
      emailOverride: sentinelEmail,
      childNickname: sentinelNick,
      entryNote: sentinelNote,
      subscription: {
        status: "canceled",
        stripeCustomerId: sentinelCustomer,
        stripeSubscriptionId: sentinelSub,
        accessEndAt: new Date("2026-10-15T00:00:00.000Z"),
      },
    });

    const baseEnv = {
      ...process.env,
      DEPLOYMENT_MODE: "cloud",
      DATABASE_URL: TEST_DATABASE_URL,
      STRIPE_SECRET_KEY: "sk_test_not_a_real_key",
    };

    const dry = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "scripts/purge-locked-accounts.mjs",
        "--dry-run",
        "--limit",
        "10",
        "--now",
        "2026-12-15T00:00:00.000Z",
      ],
      { env: baseEnv, encoding: "utf8" },
    );
    expect(dry.status).toBe(0);
    const dryCombined = `${dry.stdout}\n${dry.stderr}`;
    const dryJson = JSON.parse(dry.stdout.trim()) as {
      outcome: string;
      dry_run: boolean;
      counts: { would_delete: number; deleted: number };
    };
    expect(dryJson.outcome).toBe("dry_run_ok");
    expect(dryJson.dry_run).toBe(true);
    expect(dryJson.counts.would_delete).toBe(1);
    expect(dryJson.counts.deleted).toBe(0);
    expect((await ownerTableCounts(target)).user).toBe(1);

    const real = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "scripts/purge-locked-accounts.mjs",
        "--limit",
        "10",
        "--now",
        "2026-12-15T00:00:00.000Z",
      ],
      { env: baseEnv, encoding: "utf8" },
    );
    expect(real.status).toBe(0);
    const realCombined = `${real.stdout}\n${real.stderr}`;
    const realJson = JSON.parse(real.stdout.trim()) as {
      outcome: string;
      dry_run: boolean;
      counts: { deleted: number; stripe_already_terminal: number };
    };
    expect(realJson.outcome).toBe("completed");
    expect(realJson.dry_run).toBe(false);
    expect(realJson.counts.deleted).toBe(1);
    expect(realJson.counts.stripe_already_terminal).toBe(1);
    expect((await ownerTableCounts(target)).user).toBe(0);

    // Log hygiene scan: zero PII, child data, emails, tokens, user IDs, or Stripe IDs
    for (const forbidden of [
      sentinelEmail,
      sentinelNick,
      sentinelNote,
      sentinelCustomer,
      sentinelSub,
      target.userId,
      target.sessionToken,
    ]) {
      expect(dryCombined).not.toContain(forbidden);
      expect(realCombined).not.toContain(forbidden);
    }
  });

  // Controlled mirror-transition races (PR #72 review P1).
  //
  // The selection snapshot the purge reads is only a hint. Every decision —
  // eligibility, WHICH Stripe subscription to cancel, and the deletion
  // itself — must be made on the mirror row as it is under lock. Each test
  // below holds the owner's mirror row lock in a separate session, writes a
  // transition inside it, starts the concurrent deletion work, waits until
  // that work is provably blocked on the lock, and only then commits. The
  // concurrent work therefore re-reads the row strictly after the transition.

  it("purge: a recovery committed after selection is neither canceled from the stale snapshot nor deleted", async () => {
    const { runRetentionPurge } = await import(
      "../../src/server/billing/retention-purge"
    );
    await pool.query(`DELETE FROM "subscription"`);

    // Committed row the purge will SELECT: locked (unpaid) and past the window.
    const staleSubId = `sub_stale_${randomUUID().slice(0, 8)}`;
    const owner = await seedOwnerWithFullData("purge-race-recover", {
      subscription: {
        status: "unpaid",
        stripeSubscriptionId: staleSubId,
        accessEndAt: PURGE_ACCESS_END,
      },
    });
    const canceller = vi.fn(async () => {});

    const summary = await runAcrossMirrorTransition(
      owner.userId,
      // customer.subscription.updated -> active: access returns and the
      // access end clears.
      `UPDATE "subscription"
       SET "status" = 'active', "current_period_end" = $2,
           "access_end_at" = NULL, "updated_at" = now()
       WHERE "user_id" = $1`,
      [owner.userId, new Date("2027-06-01T00:00:00.000Z")],
      () =>
        runRetentionPurge({
          pool,
          now: PURGE_NOW,
          env: CLOUD_ENV,
          cancelSubscription: canceller,
        }),
    );

    // The paying customer's subscription was NOT canceled from the stale
    // snapshot.
    expect(canceller).not.toHaveBeenCalled();
    // A recovered account is simply no longer purge-eligible: not a failure.
    expect(summary.outcome).toBe("completed");
    expect(summary.counts.deleted).toBe(0);
    expect(summary.counts.skippedChanged).toBe(1);
    expect(summary.counts.skippedCancelFailed).toBe(0);

    // Every row intact, and the mirror reflects the recovery.
    expect(await ownerTableCounts(owner)).toEqual(OWNER_ROWS_INTACT);
    const mirror = await pool.query(
      `SELECT "status", "access_end_at" FROM "subscription"
       WHERE "user_id" = $1`,
      [owner.userId],
    );
    expect(mirror.rows[0].status).toBe("active");
    expect(mirror.rows[0].access_end_at).toBeNull();
  }, 20_000);

  it("purge: a retention window that restarted after selection is neither canceled nor deleted", async () => {
    const { runRetentionPurge } = await import(
      "../../src/server/billing/retention-purge"
    );
    await pool.query(`DELETE FROM "subscription"`);

    const owner = await seedOwnerWithFullData("purge-race-restart", {
      subscription: {
        status: "unpaid",
        stripeSubscriptionId: `sub_restart_${randomUUID().slice(0, 8)}`,
        accessEndAt: PURGE_ACCESS_END,
      },
    });
    const canceller = vi.fn(async () => {});

    const summary = await runAcrossMirrorTransition(
      owner.userId,
      // Lapsed -> recovered -> lapsed again since selection: still locked, but
      // the fresh access end restarts the two-month window.
      `UPDATE "subscription"
       SET "access_end_at" = $2, "updated_at" = now()
       WHERE "user_id" = $1`,
      [owner.userId, new Date("2026-12-05T00:00:00.000Z")],
      () =>
        runRetentionPurge({
          pool,
          now: PURGE_NOW,
          env: CLOUD_ENV,
          cancelSubscription: canceller,
        }),
    );

    expect(canceller).not.toHaveBeenCalled();
    expect(summary.outcome).toBe("completed");
    expect(summary.counts.deleted).toBe(0);
    expect(summary.counts.skippedChanged).toBe(1);
    expect(await ownerTableCounts(owner)).toEqual(OWNER_ROWS_INTACT);
    const accessEnd = await pool.query(
      `SELECT "access_end_at" FROM "subscription" WHERE "user_id" = $1`,
      [owner.userId],
    );
    expect(accessEnd.rows[0].access_end_at).toEqual(
      new Date("2026-12-05T00:00:00.000Z"),
    );
  }, 20_000);

  it("purge: cancels the subscription the LOCKED mirror names, never the stale selection snapshot", async () => {
    const { runRetentionPurge } = await import(
      "../../src/server/billing/retention-purge"
    );
    await pool.query(`DELETE FROM "subscription"`);

    const staleSubId = `sub_old_${randomUUID().slice(0, 8)}`;
    const currentSubId = `sub_new_${randomUUID().slice(0, 8)}`;
    const owner = await seedOwnerWithFullData("purge-race-repoint", {
      subscription: {
        status: "unpaid",
        stripeSubscriptionId: staleSubId,
        accessEndAt: PURGE_ACCESS_END,
      },
    });
    const canceller = vi.fn(async () => {});

    const summary = await runAcrossMirrorTransition(
      owner.userId,
      // The webhook re-points the mirror at a different subscription once the
      // previous one left active/trialing/past_due. Still locked, same access
      // end, so the account stays purge-eligible — but the subscription to
      // cancel is now a different one.
      `UPDATE "subscription"
       SET "stripe_subscription_id" = $2, "status" = 'paused',
           "updated_at" = now()
       WHERE "user_id" = $1`,
      [owner.userId, currentSubId],
      () =>
        runRetentionPurge({
          pool,
          now: PURGE_NOW,
          env: CLOUD_ENV,
          cancelSubscription: canceller,
        }),
    );

    // Exactly the current subscription was canceled — never the stale one.
    expect(canceller).toHaveBeenCalledTimes(1);
    expect(canceller).toHaveBeenCalledWith(currentSubId);
    expect(summary.counts.deleted).toBe(1);
    expect(summary.counts.stripeCanceled).toBe(1);
    expect(summary.counts.skippedChanged).toBe(0);
    expect(await ownerTableCounts(owner)).toEqual(OWNER_ROWS_DELETED);
  }, 20_000);

  it("purge: the mirror row stays locked across the Stripe cancel, so a recovery arriving mid-cancel cannot interleave", async () => {
    const { runRetentionPurge } = await import(
      "../../src/server/billing/retention-purge"
    );
    await pool.query(`DELETE FROM "subscription"`);

    const owner = await seedOwnerWithFullData("purge-lock-span", {
      subscription: {
        status: "unpaid",
        stripeSubscriptionId: `sub_span_${randomUUID().slice(0, 8)}`,
        accessEndAt: PURGE_ACCESS_END,
      },
    });

    let lockProbeError: unknown = null;
    // Holder object: assignments made inside the canceller are visible after.
    const held: { recoveryWrite?: Promise<QueryResult> } = {};

    const summary = await runRetentionPurge({
      pool,
      now: PURGE_NOW,
      env: CLOUD_ENV,
      cancelSubscription: async () => {
        // Deterministic: the purge transaction holds the mirror row lock right
        // now, while the Stripe cancel is in flight.
        try {
          await tryLockMirrorNowait(owner.userId);
        } catch (error) {
          lockProbeError = error;
        }
        if (lockProbeError === null) {
          // Nothing is locked (the defect); let the assertion below report it.
          return;
        }
        // A recovery webhook write issued DURING the cancel waits on that lock.
        held.recoveryWrite = pool.query(
          `UPDATE "subscription"
           SET "status" = 'active', "access_end_at" = NULL, "updated_at" = now()
           WHERE "user_id" = $1`,
          [owner.userId],
        );
        await waitForMirrorLockWait();
      },
    });

    expect(lockProbeError).toMatchObject({ code: "55P03" });
    const recoveryWrite = held.recoveryWrite;
    if (recoveryWrite === undefined) {
      throw new Error("the recovery write was never issued");
    }
    // Resolves only once the purge transaction ended; by then the mirror row
    // was deleted inside that same transaction.
    const recovered = await recoveryWrite;
    expect(recovered.rowCount).toBe(0);
    expect(summary.counts.deleted).toBe(1);
    expect(await ownerTableCounts(owner)).toEqual(OWNER_ROWS_DELETED);
  }, 20_000);

  it("purge: a local failure AFTER a successful cancel rolls back the same transaction — rows intact, lock released, retry idempotent", async () => {
    const { runRetentionPurge } = await import(
      "../../src/server/billing/retention-purge"
    );
    await pool.query(`DELETE FROM "subscription"`);

    const owner = await seedOwnerWithFullData("purge-cancel-rollback", {
      subscription: {
        status: "unpaid",
        stripeSubscriptionId: `sub_rb_${randomUUID().slice(0, 8)}`,
        accessEndAt: PURGE_ACCESS_END,
      },
    });

    const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
    const trigName = `test_fail_purge_del_${suffix}`;
    await pool.query(
      `CREATE OR REPLACE FUNCTION ${trigName}_fn() RETURNS trigger
       LANGUAGE plpgsql AS $$
       BEGIN RAISE EXCEPTION 'injected child_profile delete failure'; END; $$;`,
    );
    await pool.query(
      `CREATE TRIGGER ${trigName} BEFORE DELETE ON "child_profile"
       FOR EACH ROW WHEN (OLD."user_id" = '${owner.userId}')
       EXECUTE FUNCTION ${trigName}_fn();`,
    );

    try {
      const first = await runRetentionPurge({
        pool,
        now: PURGE_NOW,
        env: CLOUD_ENV,
        cancelSubscription: async () => {},
      });
      expect(first.ok).toBe(false);
      expect(first.outcome).toBe("completed_with_failures");
      expect(first.counts.deleted).toBe(0);
      expect(first.counts.skippedDbFailed).toBe(1);
      expect(first.counts.skippedCancelFailed).toBe(0);
      // Stripe really was canceled: the evidence says so even though local
      // deletion was rolled back and is retried.
      expect(first.counts.stripeCanceled).toBe(1);

      // TR-08: no partial owner data — the cancel and the deletes share one
      // transaction, so the rollback undid every local write.
      expect(await ownerTableCounts(owner)).toEqual(OWNER_ROWS_INTACT);

      // The mirror row lock died with the rollback: another session takes it
      // without waiting.
      await tryLockMirrorNowait(owner.userId);
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS ${trigName} ON "child_profile"`);
      await pool.query(`DROP FUNCTION IF EXISTS ${trigName}_fn()`);
    }

    // Next run: Stripe reports the subscription already canceled (idempotent
    // cancel), so local deletion completes.
    const retry = await runRetentionPurge({
      pool,
      now: PURGE_NOW,
      env: CLOUD_ENV,
      cancelSubscription: async () => {
        throw {
          type: "StripeInvalidRequestError",
          code: "resource_missing",
          statusCode: 404,
        };
      },
    });
    expect(retry.ok).toBe(true);
    expect(retry.counts.deleted).toBe(1);
    expect(retry.counts.stripeAlreadyCanceled).toBe(1);
    expect(await ownerTableCounts(owner)).toEqual(OWNER_ROWS_DELETED);
  });

  it("user-initiated deletion runs the same locked sequence: it cancels the subscription the LOCKED mirror names", async () => {
    const { deleteOwnedAccount } = await import(
      "../../src/server/auth/account-delete"
    );

    const staleSubId = `sub_user_old_${randomUUID().slice(0, 8)}`;
    const currentSubId = `sub_user_new_${randomUUID().slice(0, 8)}`;
    const owner = await seedOwnerWithFullData("user-del-race", {
      subscription: {
        status: "active",
        stripeSubscriptionId: staleSubId,
        currentPeriodEnd: new Date("2027-06-01T00:00:00.000Z"),
      },
    });
    const canceller = vi.fn(async () => {});

    const result = await runAcrossMirrorTransition(
      owner.userId,
      `UPDATE "subscription"
       SET "stripe_subscription_id" = $2, "updated_at" = now()
       WHERE "user_id" = $1`,
      [owner.userId, currentSubId],
      () =>
        deleteOwnedAccount({
          userId: owner.userId,
          sessionCreatedAt: new Date(PURGE_NOW.getTime() - 60_000),
          confirm: "DELETE",
          now: PURGE_NOW,
          pool,
          cancelSubscription: canceller,
        }),
    );

    expect(result).toEqual({ ok: true, data: { deleted: true } });
    expect(canceller).toHaveBeenCalledTimes(1);
    expect(canceller).toHaveBeenCalledWith(currentSubId);
    expect(await ownerTableCounts(owner)).toEqual(OWNER_ROWS_DELETED);
  }, 20_000);

  it("user-initiated deletion and the purge take the SAME mirror lock first: they serialize with no deadlock and no second cancel", async () => {
    const { runRetentionPurge } = await import(
      "../../src/server/billing/retention-purge"
    );
    const { deleteOwnedAccount } = await import(
      "../../src/server/auth/account-delete"
    );
    await pool.query(`DELETE FROM "subscription"`);

    const owner = await seedOwnerWithFullData("both-flows-serialize", {
      subscription: {
        status: "unpaid",
        stripeSubscriptionId: `sub_ser_${randomUUID().slice(0, 8)}`,
        accessEndAt: PURGE_ACCESS_END,
      },
    });

    // Park the purge mid-cancel, holding the mirror lock, until released.
    let releaseCancel: () => void = () => {};
    const cancelGate = new Promise<void>((resolve) => {
      releaseCancel = resolve;
    });
    const purgeCanceller = vi.fn(async () => {
      await cancelGate;
    });
    const purgePromise = runRetentionPurge({
      pool,
      now: PURGE_NOW,
      env: CLOUD_ENV,
      cancelSubscription: purgeCanceller,
    });
    await vi.waitFor(() => expect(purgeCanceller).toHaveBeenCalledTimes(1));

    const userCanceller = vi.fn(async () => {});
    const deletionPromise = deleteOwnedAccount({
      userId: owner.userId,
      sessionCreatedAt: new Date(PURGE_NOW.getTime() - 60_000),
      confirm: "DELETE",
      now: PURGE_NOW,
      pool,
      cancelSubscription: userCanceller,
    });
    try {
      // The user-initiated flow queues on the purge's mirror lock BEFORE it
      // cancels anything — same first lock, hence no inverted lock order.
      await waitForMirrorLockWait();
      expect(userCanceller).not.toHaveBeenCalled();
    } finally {
      releaseCancel();
    }

    const [purgeSummary, deleteResult] = await Promise.all([
      purgePromise,
      deletionPromise,
    ]);
    expect(purgeSummary.counts.deleted).toBe(1);
    expect(purgeCanceller).toHaveBeenCalledTimes(1);
    // The second flow found nothing left: no duplicate cancel, honest refusal.
    expect(userCanceller).not.toHaveBeenCalled();
    expect(deleteResult.ok).toBe(false);
    if (!deleteResult.ok) {
      expect(deleteResult.error.message).toBe("Sign in to continue.");
    }
    expect(await ownerTableCounts(owner)).toEqual(OWNER_ROWS_DELETED);
  }, 20_000);
});

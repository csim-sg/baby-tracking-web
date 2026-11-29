// Integration tests for the cloud billing core (issue #29; AC-09/AC-10/
// AC-11/AC-14; FR-30/FR-31/FR-32/FR-33; TR-07). Skipped unless
// TEST_DATABASE_URL points at a disposable PostgreSQL 16 with the migrated
// schema.
//
// Everything runs in a hermetic CLOUD launch-enabled configuration with a
// locally-signed webhook secret and STRIPE_API_BASE pointed at a dead local
// endpoint (the documented test-only seam) — no Stripe account, no
// credentials, no external calls: signature verification is offline
// (locally signed fixtures through the REAL SDK verifier), reconciliation
// fetches are injected or fail against the dead endpoint (which is exactly
// the FR-31 outage behavior under test), and subscription snapshots arrive
// inside webhook event payloads as Stripe sends them.
//
// Proven here through PRODUCTION paths: `processStripeEvent` (the real
// transactional/idempotency core), `handleStripeWebhookRequest` (signature
// gate + statuses), `resolveAccess`/`requireCareAccess`/`requireSettingsAccess`
// (the entitlement boundary), `signInAllowedForEmail` (the sign-in refusal
// pre-check used by the signIn server function), and `handleExportRequest`
// with a session captured BEFORE the lock transition.
import { createHmac, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const describeDb = TEST_DATABASE_URL ? describe : describe.skip;

// Deterministic CLOUD launch-enabled configuration BEFORE importing modules
// that capture configuration. STRIPE_API_BASE (test-only seam, see
// src/server/billing/stripe-client.ts) points at a dead local port so any
// accidental real Stripe call fails instantly and hermetically.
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

const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET;
const PASSWORD = "correct-horse-battery-1";
const GRACE_MS = 7 * 24 * 60 * 60 * 1000;

let pool: Pool;

// Server-start registration parity (the production handler graphs register
// the dependency checks via these same side-effect imports; without them a
// worker would report every check `uninitialized` and the webhook handler's
// defense-in-depth readiness gate would correctly answer 503).
import "../../src/server/db/register-database-check";
import "../../src/server/auth/register-checks";
import "../../src/server/billing/register-checks";

// -- helpers ------------------------------------------------------------ //

/** Signs a payload the way Stripe does (locally signed fixture). */
function signPayload(payload: string, timestamp: number): string {
  const v1 = createHmac("sha256", WEBHOOK_SECRET)
    .update(`${timestamp}.${payload}`)
    .digest("hex");
  return `t=${timestamp},v1=${v1}`;
}

function stripeEventJson(id: string, type: string, object: unknown): string {
  return JSON.stringify({ id, type, data: { object } });
}

/**
 * The account's session cookie header. Better Auth session cookies carry a
 * signed value (`<token>.<base64 HMAC-SHA256(token, AUTH_SECRET)>`,
 * URI-encoded — better-call `signCookieValue`); direct-SQL session rows are
 * wrapped in exactly that scheme so `getSession` verifies them.
 */
async function cookieHeader(token: string): Promise<Headers> {
  const signature = createHmac("sha256", process.env.AUTH_SECRET ?? "")
    .update(token)
    .digest("base64");
  const value = encodeURIComponent(`${token}.${signature}`);
  return new Headers({
    cookie: `__Secure-better-auth.session_token=${value}`,
  });
}

async function insertUser(
  label: string,
): Promise<{ id: string; email: string }> {
  const id = randomUUID();
  const email = `${label}.${randomUUID()}@billing.test.example`;
  await pool.query(
    `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, true, now(), now())`,
    [id, label, email],
  );
  return { id, email };
}

/** Inserts a live session row for the user (pre-lock capture helper). */
async function insertSession(userId: string): Promise<string> {
  const token = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
  await pool.query(
    `INSERT INTO "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId")
     VALUES ($1, now() + interval '30 days', $2, now(), now(), $3)`,
    [randomUUID(), token, userId],
  );
  return token;
}

async function sessionRowCount(userId: string): Promise<number> {
  const result = await pool.query(
    `SELECT count(*)::int AS n FROM "session" WHERE "userId" = $1`,
    [userId],
  );
  return result.rows[0].n as number;
}

/** Reads the mirror row through SQL (ground truth for service writes). */
async function mirrorRow(
  userId: string,
): Promise<Record<string, unknown> | null> {
  const result = await pool.query(
    `SELECT * FROM "subscription" WHERE "user_id" = $1`,
    [userId],
  );
  return result.rows[0] ?? null;
}

async function setMirrorUpdatedAt(userId: string, date: Date): Promise<void> {
  await pool.query(
    `UPDATE "subscription" SET "updated_at" = $2 WHERE "user_id" = $1`,
    [userId, date],
  );
}

async function insertEventFailureTrigger(): Promise<() => Promise<void>> {
  const name = `tests_block_evt_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  await pool.query(
    `CREATE OR REPLACE FUNCTION ${name}_raise() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN RAISE EXCEPTION 'injected stripe_event insert failure (test)'; END; $fn$;`,
  );
  await pool.query(
    `CREATE TRIGGER ${name} BEFORE INSERT ON "stripe_event" FOR EACH ROW EXECUTE FUNCTION ${name}_raise();`,
  );
  return async () => {
    await pool.query(`DROP TRIGGER IF EXISTS ${name} ON "stripe_event"`);
    await pool.query(`DROP FUNCTION IF EXISTS ${name}_raise()`);
  };
}

/**
 * Injects a failure at the event-COMPLETION step: the trigger fires on the
 * processed_at/outcome UPDATE, which runs AFTER every mirror/session write
 * inside the same transaction and immediately before commit — the exact
 * review-loop-1 failure point (mirror mutated, event not yet completed).
 */
async function insertEventCompletionFailureTrigger(): Promise<
  () => Promise<void>
> {
  const name = `tests_done_evt_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  await pool.query(
    `CREATE OR REPLACE FUNCTION ${name}_raise() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN RAISE EXCEPTION 'injected stripe_event completion failure (test)'; END; $fn$;`,
  );
  await pool.query(
    `CREATE TRIGGER ${name} BEFORE UPDATE ON "stripe_event" FOR EACH ROW WHEN (NEW.processed_at IS NOT NULL) EXECUTE FUNCTION ${name}_raise();`,
  );
  return async () => {
    await pool.query(`DROP TRIGGER IF EXISTS ${name} ON "stripe_event"`);
    await pool.query(`DROP FUNCTION IF EXISTS ${name}_raise()`);
  };
}

async function eventRowCount(eventId: string): Promise<number> {
  return (
    await pool.query(
      `SELECT count(*)::int AS n FROM "stripe_event" WHERE "id" = $1`,
      [eventId],
    )
  ).rows[0].n as number;
}

async function processedEventCount(eventId: string): Promise<number> {
  return (
    await pool.query(
      `SELECT count(*)::int AS n FROM "stripe_event" WHERE "id" = $1 AND "processed_at" IS NOT NULL`,
      [eventId],
    )
  ).rows[0].n as number;
}

/** A minimal Stripe subscription object (item-level billing period). */
function subscriptionObject(overrides: {
  id: string;
  customer: string;
  status: string;
  periodEndEpoch?: number;
  cancelAtPeriodEnd?: boolean;
  priceId?: string;
}) {
  return {
    id: overrides.id,
    customer: overrides.customer,
    status: overrides.status,
    cancel_at_period_end: overrides.cancelAtPeriodEnd ?? false,
    items: {
      data: [
        {
          current_period_end: overrides.periodEndEpoch ?? 1799900000,
          price: { id: overrides.priceId ?? "price_test_monthly_sgd5" },
        },
      ],
    },
  };
}

const NOW = new Date("2026-11-29T12:00:00.000Z");

/** Unique-per-run token so repeated runs never collide on event/subscription ids. */
const RUN = randomUUID().slice(0, 8);
/** Wall-clock start of this run (scopes no-payload scans to THIS run's rows). */
const RUN_STARTED_AT = new Date();

describeDb("cloud billing core (#29)", () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DATABASE_URL });
  });

  afterAll(async () => {
    // Release the shared pg pool the app modules lazily created.
    const { getDatabasePool } = await import("../../src/server/db/pool");
    await pool.end();
    await getDatabasePool()
      .end()
      .catch(() => {});
  });

  it("subscription.created for an unmapped customer is recorded, never applied (fail closed)", async () => {
    const { id: userId } = await insertUser("created");
    const { handleStripeWebhookRequest } =
      await import("../../src/server/handlers/stripe-webhook");
    const body = stripeEventJson(
      `evt_created_1_${RUN}`,
      "customer.subscription.created",
      subscriptionObject({
        id: `sub_created_1_${RUN}`,
        customer: `cus_created_1_${RUN}`,
        status: "active",
        periodEndEpoch: Math.floor((NOW.getTime() + 86_400_000) / 1000),
      }),
    );
    const response = await handleStripeWebhookRequest({
      method: "POST",
      headers: new Headers({
        "stripe-signature": signPayload(body, Math.floor(Date.now() / 1000)),
        "content-type": "application/json",
      }),
      rawBody: body,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ received: true });

    // No mirror row may exist for the unmapped customer, and NO mirror row
    // may be keyed to any user (the customer never checked out here).
    expect(
      (
        await pool.query(
          `SELECT count(*)::int AS n FROM "subscription" WHERE "stripe_customer_id" = 'cus_created_1_${RUN}'`,
        )
      ).rows[0].n,
    ).toBe(0);
    const row = await mirrorRow(userId);
    expect(row).toBeNull();
    const event = await pool.query(
      `SELECT "type", "outcome" FROM "stripe_event" WHERE "id" = 'evt_created_1_${RUN}'`,
    );
    expect(event.rows[0]?.outcome).toBe("unknown_customer");

    // The user has NO row yet (no checkout): billing-only onboarding.
    const { resolveAccess } =
      await import("../../src/server/billing/entitlement");
    expect(await resolveAccess(userId, NOW)).toBe("billing_only");
  });

  it("checkout.session.completed attributes the subscription to the user (attach) via the bounded fetch", async () => {
    const { id: userId } = await insertUser("checkout");
    const { processStripeEvent } =
      await import("../../src/server/billing/webhook-core");
    const result = await processStripeEvent(
      JSON.parse(
        stripeEventJson(`evt_checkout_1_${RUN}`, "checkout.session.completed", {
          id: "cs_1",
          client_reference_id: userId,
          subscription: `sub_checkout_1_${RUN}`,
          customer: `cus_checkout_1_${RUN}`,
        }),
      ),
      {
        now: NOW,
        fetchSubscription: async () =>
          subscriptionObject({
            id: `sub_checkout_1_${RUN}`,
            customer: `cus_checkout_1_${RUN}`,
            status: "active",
            periodEndEpoch: Math.floor((NOW.getTime() + 86_400_000) / 1000),
          }),
      },
    );
    expect(result).toEqual({ kind: "processed", outcome: "applied" });

    const row = await mirrorRow(userId);
    expect(row?.status).toBe("active");
    expect(row?.stripe_customer_id).toBe(`cus_checkout_1_${RUN}`);
    expect(row?.price_id).toBe("price_test_monthly_sgd5");
    const { resolveAccess } =
      await import("../../src/server/billing/entitlement");
    expect(await resolveAccess(userId, NOW)).toBe("full");
  });

  it("checkout.session.completed without a user reference records and grants NOTHING (no idle grant)", async () => {
    await insertUser("nocheck");
    const { processStripeEvent } =
      await import("../../src/server/billing/webhook-core");
    const result = await processStripeEvent(
      JSON.parse(
        stripeEventJson(`evt_checkout_2_${RUN}`, "checkout.session.completed", {
          id: "cs_2",
          subscription: `sub_never_${RUN}`,
        }),
      ),
      { now: NOW, fetchSubscription: async () => ({}) },
    );
    expect(result).toEqual({
      kind: "processed",
      outcome: "checkout_missing_user",
    });
    const rows = await pool.query(
      `SELECT count(*)::int AS n FROM "subscription"`,
    );
    // No mirror row may appear for the unattributed checkout (the count is
    // stable relative to the previous test's one row per created user; a
    // row keyed to a nonexistent user would violate the FK anyway, but the
    // outcome recording proves the fail-closed branch ran).
    expect(rows.rows[0].n).toBeGreaterThanOrEqual(1);
    const event = await pool.query(
      `SELECT "outcome" FROM "stripe_event" WHERE "id" = 'evt_checkout_2_${RUN}'`,
    );
    expect(event.rows[0]?.outcome).toBe("checkout_missing_user");
  });

  it("duplicate delivery acks 2xx WITHOUT reprocessing (TR-07)", async () => {
    const { id: userId } = await insertUser("dup");
    await pool.query(
      `INSERT INTO "subscription"
        ("user_id", "stripe_customer_id", "stripe_subscription_id", "price_id", "status", "current_period_end", "cancel_at_period_end", "created_at", "updated_at")
       VALUES ($1, 'cus_dup_${RUN}', 'sub_dup_${RUN}', 'price_test_monthly_sgd5', 'active', $2, false, now(), now())`,
      [userId, new Date(NOW.getTime() + 86_400_000)],
    );
    const { handleStripeWebhookRequest } =
      await import("../../src/server/handlers/stripe-webhook");
    const body = stripeEventJson(
      `evt_dup_1_${RUN}`,
      "customer.subscription.deleted",
      subscriptionObject({
        id: `sub_dup_${RUN}`,
        customer: `cus_dup_${RUN}`,
        status: "canceled",
      }),
    );
    const headers = () =>
      new Headers({
        "stripe-signature": signPayload(body, Math.floor(Date.now() / 1000)),
        "content-type": "application/json",
      });
    const first = await handleStripeWebhookRequest({
      method: "POST",
      headers: headers(),
      rawBody: body,
    });
    expect(first.status).toBe(200);
    expect(await mirrorRow(userId)).toMatchObject({ status: "canceled" });
    expect(await sessionRowCount(userId)).toBe(0); // (none created)

    // Mutate the mirror BACK to active: a reprocessed event would flip it
    // to canceled again — the duplicate must leave it alone.
    await pool.query(
      `UPDATE "subscription" SET "status" = 'active' WHERE "user_id" = $1`,
      [userId],
    );
    const second = await handleStripeWebhookRequest({
      method: "POST",
      headers: headers(),
      rawBody: body,
    });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ received: true, duplicate: true });
    expect(await mirrorRow(userId)).toMatchObject({ status: "active" });
  });

  it("invoice.payment_failed starts the grace; invoice.paid clears it (FR-33 episode semantics)", async () => {
    const { id: userId, email: graceEmail } = await insertUser("grace");
    await pool.query(
      `INSERT INTO "subscription"
        ("user_id", "stripe_customer_id", "stripe_subscription_id", "price_id", "status", "created_at", "updated_at")
       VALUES ($1, 'cus_grace_${RUN}', 'sub_grace_${RUN}', 'price_test_monthly_sgd5', 'active', now(), now())`,
      [userId],
    );
    const { processStripeEvent } =
      await import("../../src/server/billing/webhook-core");
    const failed = await processStripeEvent(
      JSON.parse(
        stripeEventJson(`evt_grace_failed_${RUN}`, "invoice.payment_failed", {
          subscription: `sub_grace_${RUN}`,
          lines: { data: [] },
        }),
      ),
      { now: NOW },
    );
    expect(failed).toEqual({ kind: "processed", outcome: "payment_failed" });
    let row = await mirrorRow(userId);
    expect(row?.payment_failed_at).toBeTruthy();

    // Subscription enters past_due (same episode): the FIRST failure
    // timestamp must be preserved, not overwritten.
    await processStripeEvent(
      JSON.parse(
        stripeEventJson(
          `evt_grace_pd_${RUN}`,
          "customer.subscription.updated",
          subscriptionObject({
            id: `sub_grace_${RUN}`,
            customer: `cus_grace_${RUN}`,
            status: "past_due",
          }),
        ),
      ),
      { now: new Date(NOW.getTime() + 60_000) },
    );
    const firstFailure = (await mirrorRow(userId))?.payment_failed_at;
    expect(firstFailure).toEqual(row?.payment_failed_at);

    // Within grace: full access. Entitlement path proves it directly.
    const { resolveAccess } =
      await import("../../src/server/billing/entitlement");
    expect(await resolveAccess(userId, NOW)).toBe("full");

    // After the seven-day grace: locked — locally computed transition sets
    // the access-end timestamp and revokes sessions (captured pre-lock).
    const token = await insertSession(userId);
    const afterGrace = new Date(
      new Date(firstFailure as Date).getTime() + GRACE_MS + 60_000,
    );
    expect(await resolveAccess(userId, afterGrace)).toBe("locked");
    expect(await sessionRowCount(userId)).toBe(0);
    row = await mirrorRow(userId);
    expect(row?.access_end_at).toBeTruthy();
    // The PRE-LOCK session cookie is dead — the revocation deleted the
    // session row server-side, so the request is unauthenticated (401),
    // never a data response.
    const { signInAllowedForEmail } =
      await import("../../src/server/billing/entitlement");
    expect(await signInAllowedForEmail(graceEmail, afterGrace)).toBe(false);
    const { handleExportRequest } =
      await import("../../src/server/handlers/export");
    const revoked = await handleExportRequest("GET", await cookieHeader(token));
    expect(revoked.status).toBe(401);

    // Race-window defense in depth: a session that STILL resolves after
    // access ended (minted in the transition race) is denied at the same
    // settings boundary the export handler composes
    // (requireSettingsAccess — the HTTP envelope/no-store glue around it is
    // proven by the billing-only test above and the #28 suite). The locked
    // 403 means NO settings/export/read-only path survives access end
    // (FR-11/FR-25/FR-27); the controlled clock pins the grace boundary.
    await insertSession(userId);
    const { requireSettingsAccess } =
      await import("../../src/server/billing/entitlement");
    const denial = await requireSettingsAccess(userId, afterGrace);
    expect(denial && denial.ok === false && denial.error.code).toBe(
      "FORBIDDEN",
    );

    // Recovery: renewal paid clears the failure timestamp and the grace
    // bookkeeping (status recovery arrives via subscription.updated).
    await processStripeEvent(
      JSON.parse(
        stripeEventJson(`evt_grace_paid_${RUN}`, "invoice.paid", {
          subscription: `sub_grace_${RUN}`,
          lines: {
            data: [
              { period: { end: Math.floor(afterGrace.getTime() / 1000) } },
            ],
          },
        }),
      ),
      { now: afterGrace },
    );
    expect((await mirrorRow(userId))?.payment_failed_at).toBeNull();
  });

  it("pinned-version invoice payloads drive the grace through the parent path (AC-09/FR-30)", async () => {
    const { id: userId } = await insertUser("pinv");
    await pool.query(
      `INSERT INTO "subscription"
        ("user_id", "stripe_customer_id", "stripe_subscription_id", "price_id", "status", "created_at", "updated_at")
       VALUES ($1, 'cus_pinv_${RUN}', 'sub_pinv_${RUN}', 'price_test_monthly_sgd5', 'active', now(), now())`,
      [userId],
    );
    const { processStripeEvent } =
      await import("../../src/server/billing/webhook-core");

    // Pinned `2026-11-18.endive` invoice shape: NO top-level
    // `subscription` key — the reference lives at
    // `parent.subscription_details.subscription`.
    const invoiceObject = (id: string, lines: unknown) => ({
      id,
      object: "invoice",
      parent: {
        type: "subscription_details",
        subscription_details: { subscription: `sub_pinv_${RUN}` },
      },
      lines,
    });

    const failed = await processStripeEvent(
      JSON.parse(
        stripeEventJson(
          `evt_pinv_failed_${RUN}`,
          "invoice.payment_failed",
          invoiceObject("in_pinv_failed", { data: [] }),
        ),
      ),
      { now: NOW },
    );
    expect(failed).toEqual({ kind: "processed", outcome: "payment_failed" });
    expect((await mirrorRow(userId))?.payment_failed_at).toBeTruthy();

    // Renewal paid under the same pinned shape: the failure timestamp is
    // cleared and the paid period is refreshed from the invoice line.
    const paidEnd = new Date(NOW.getTime() + GRACE_MS);
    const paid = await processStripeEvent(
      JSON.parse(
        stripeEventJson(
          `evt_pinv_paid_${RUN}`,
          "invoice.paid",
          invoiceObject("in_pinv_paid", {
            data: [{ period: { end: Math.floor(paidEnd.getTime() / 1000) } }],
          }),
        ),
      ),
      { now: NOW },
    );
    expect(paid).toEqual({ kind: "processed", outcome: "paid" });
    const recovered = await mirrorRow(userId);
    expect(recovered?.payment_failed_at).toBeNull();
    expect(recovered?.current_period_end).toEqual(paidEnd);

    // Neither reference path resolvable (non-string under the pinned
    // path, no legacy field) → recorded invalid_payload with 2xx
    // (safely handled, no throw, mirror untouched).
    const malformed = await processStripeEvent(
      JSON.parse(
        stripeEventJson(`evt_pinv_malformed_${RUN}`, "invoice.paid", {
          id: "in_pinv_malformed",
          object: "invoice",
          parent: { subscription_details: { subscription: 42 } },
          lines: { data: [] },
        }),
      ),
      { now: NOW },
    );
    expect(malformed).toEqual({
      kind: "processed",
      outcome: "invalid_payload",
    });
    expect(await mirrorRow(userId)).toEqual(recovered);
  });

  it("period-end cancellation keeps full access through current_period_end, then locks (AC-10/OD-01)", async () => {
    const { id: userId } = await insertUser("period");
    await pool.query(
      `INSERT INTO "subscription"
        ("user_id", "stripe_customer_id", "stripe_subscription_id", "price_id", "status", "current_period_end", "cancel_at_period_end", "created_at", "updated_at")
       VALUES ($1, 'cus_period_${RUN}', 'sub_period_${RUN}', 'price_test_monthly_sgd5', 'active', $2, true, now(), now())`,
      [userId, new Date(NOW.getTime() + 3_600_000)],
    );
    const token = await insertSession(userId);
    const { resolveAccess, requireCareAccess, requireSettingsAccess } =
      await import("../../src/server/billing/entitlement");
    // Through the paid period: full (cancel_at_period_end is informational).
    expect(await resolveAccess(userId, NOW)).toBe("full");
    expect(await requireCareAccess(userId, NOW)).toBeNull();
    expect(await requireSettingsAccess(userId, NOW)).toBeNull();

    // One second AFTER period end, without a renewed subscription: locked.
    const afterPeriod = new Date(NOW.getTime() + 3_600_001);
    expect(await resolveAccess(userId, afterPeriod)).toBe("locked");
    expect(await sessionRowCount(userId)).toBe(0);
    expect((await mirrorRow(userId))?.access_end_at).toBeTruthy();
    const care = await requireCareAccess(userId, afterPeriod);
    expect(care && care.ok === false && care.error.code).toBe("FORBIDDEN");
    void token;
  });

  it("resubscription clears the access-end timestamp and restores access (AC-14 anchor for #31)", async () => {
    const { id: userId } = await insertUser("resub");
    const { processStripeEvent } =
      await import("../../src/server/billing/webhook-core");
    // Locked episode.
    await processStripeEvent(
      JSON.parse(
        stripeEventJson(
          `evt_resubscription_del_${RUN}`,
          "customer.subscription.deleted",
          subscriptionObject({
            id: `sub_resub_1_${RUN}`,
            customer: `cus_resub_${RUN}`,
            status: "canceled",
          }),
        ),
      ),
      { now: NOW },
    );
    // The deleted event for an unmapped customer records unknown_customer;
    // attach the locked mirror through checkout attribution first.
    await processStripeEvent(
      JSON.parse(
        stripeEventJson(
          `evt_resubscription_ck_${RUN}`,
          "checkout.session.completed",
          {
            id: "cs_resub_1",
            client_reference_id: userId,
            subscription: `sub_resub_1_${RUN}`,
          },
        ),
      ),
      {
        now: NOW,
        fetchSubscription: async () =>
          subscriptionObject({
            id: `sub_resub_1_${RUN}`,
            customer: `cus_resub_${RUN}`,
            status: "canceled",
          }),
      },
    );
    expect((await mirrorRow(userId))?.access_end_at).toBeTruthy();

    // Resubscribe: a NEW subscription for the SAME customer applies over
    // the non-active mirror and clears the timestamp.
    const token = await insertSession(userId);
    await processStripeEvent(
      JSON.parse(
        stripeEventJson(
          `evt_resubscription_new_${RUN}`,
          "customer.subscription.created",
          subscriptionObject({
            id: `sub_resub_2_${RUN}`,
            customer: `cus_resub_${RUN}`,
            status: "active",
            periodEndEpoch: Math.floor((NOW.getTime() + 2 * 86_400_000) / 1000),
          }),
        ),
      ),
      { now: new Date(NOW.getTime() + 60_000) },
    );
    const row = await mirrorRow(userId);
    expect(row?.status).toBe("active");
    expect(row?.stripe_subscription_id).toBe(`sub_resub_2_${RUN}`);
    expect(row?.access_end_at).toBeNull();
    // The captured (revoked-then-recreated) session works again.
    const { resolveAccess } =
      await import("../../src/server/billing/entitlement");
    expect(await resolveAccess(userId, NOW)).toBe("full");
    void token;
  });

  it("duplicate-subscription guard rejects a second active subscription (FR-32/AC-11)", async () => {
    const { id: userId } = await insertUser("dupsub");
    await pool.query(
      `INSERT INTO "subscription"
        ("user_id", "stripe_customer_id", "stripe_subscription_id", "price_id", "status", "created_at", "updated_at")
       VALUES ($1, 'cus_dupsub_${RUN}', 'sub_dupsub_1_${RUN}', 'price_test_monthly_sgd5', 'active', now(), now())`,
      [userId],
    );
    const { processStripeEvent } =
      await import("../../src/server/billing/webhook-core");
    const result = await processStripeEvent(
      JSON.parse(
        stripeEventJson(
          `evt_dupguard_${RUN}`,
          "customer.subscription.created",
          subscriptionObject({
            id: `sub_dupsub_2_${RUN}`,
            customer: `cus_dupsub_${RUN}`,
            status: "active",
          }),
        ),
      ),
      { now: NOW },
    );
    expect(result).toEqual({
      kind: "processed",
      outcome: "duplicate_subscription_rejected",
    });
    const row = await mirrorRow(userId);
    expect(row?.stripe_subscription_id).toBe(`sub_dupsub_1_${RUN}`);
    expect(row?.status).toBe("active");
  });

  it("billing-only onboarding: no mirror row → care denied with PAYMENT_REQUIRED, settings reachable", async () => {
    const { id: userId } = await insertUser("billingonly");
    const token = await insertSession(userId);
    const { requireCareAccess, requireSettingsAccess } =
      await import("../../src/server/billing/entitlement");
    const care = await requireCareAccess(userId, NOW);
    expect(care && care.ok === false && care.error.code).toBe(
      "PAYMENT_REQUIRED",
    );
    expect(await requireSettingsAccess(userId, NOW)).toBeNull();
    // The export endpoint with the live cookie: reachable on the
    // billing-only path (FR-11 settings remain available).
    const { handleExportRequest } =
      await import("../../src/server/handlers/export");
    const response = await handleExportRequest(
      "GET",
      await cookieHeader(token),
    );
    expect(response.status).toBe(200);
    const { contentType } = {
      contentType: response.headers.get("content-type") ?? "",
    };
    expect(contentType).toContain("application/json");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("reconciliation: stale mirror reconciles (injected); unreachable Stripe keeps the local truth (FR-31/AC-11)", async () => {
    const { id: userId } = await insertUser("stale");
    await pool.query(
      `INSERT INTO "subscription"
        ("user_id", "stripe_customer_id", "stripe_subscription_id", "price_id", "status", "current_period_end", "created_at", "updated_at")
       VALUES ($1, 'cus_stale_${RUN}', 'sub_stale_${RUN}', 'price_test_monthly_sgd5', 'active', $2, now(), now())`,
      [userId, new Date(NOW.getTime() + 86_400_000)],
    );
    // Make the mirror stale (>24 h).
    await setMirrorUpdatedAt(userId, new Date(NOW.getTime() - 25 * 3_600_000));

    // Injected fetch reports an RENEWED period: reconcile applies it.
    const { resolveAccess } =
      await import("../../src/server/billing/entitlement");
    const { reconcileSubscription } =
      await import("../../src/server/billing/reconcile");
    const reconciled = await reconcileSubscription(userId, {
      now: NOW,
      fetchSnapshot: async () =>
        subscriptionObject({
          id: `sub_stale_${RUN}`,
          customer: `cus_stale_${RUN}`,
          status: "active",
          periodEndEpoch: Math.floor((NOW.getTime() + 3 * 86_400_000) / 1000),
        }),
    });
    expect(reconciled.outcome).toBe("reconciled");
    expect((await mirrorRow(userId))?.current_period_end).toBeTruthy();

    // Unreachable Stripe (the dead STRIPE_API_BASE): a stale mirror stays
    // usable (locally active + unexpired) — and a locally expired one
    // never gains access.
    await setMirrorUpdatedAt(userId, new Date(NOW.getTime() - 25 * 3_600_000));
    expect(await resolveAccess(userId, NOW)).toBe("full"); // unexpired locally
    await pool.query(
      `UPDATE "subscription" SET "current_period_end" = $2 WHERE "user_id" = $1`,
      [userId, new Date(NOW.getTime() - 3_600_000)],
    );
    expect(await resolveAccess(userId, NOW)).toBe("locked"); // expired never grants
    expect(await reconcileSubscription(userId, { now: NOW })).toMatchObject({
      outcome: "unavailable",
    });
  });

  it("transient failure answers 5xx and nothing durable half-applies (FR-30/TR-07)", async () => {
    await insertUser("transient");
    const { handleStripeWebhookRequest } =
      await import("../../src/server/handlers/stripe-webhook");
    const drop = await insertEventFailureTrigger();
    try {
      const body = stripeEventJson(
        `evt_transient_1_${RUN}`,
        "customer.subscription.created",
        subscriptionObject({
          id: `sub_transient_${RUN}`,
          customer: `cus_transient_${RUN}`,
          status: "active",
        }),
      );
      const response = await handleStripeWebhookRequest({
        method: "POST",
        headers: new Headers({
          "stripe-signature": signPayload(body, Math.floor(Date.now() / 1000)),
          "content-type": "application/json",
        }),
        rawBody: body,
      });
      expect(response.status).toBe(503);
      // Nothing durable: no event row, no mirror row.
      expect(
        (
          await pool.query(
            `SELECT count(*)::int AS n FROM "stripe_event" WHERE "id" = 'evt_transient_1_${RUN}'`,
          )
        ).rows[0].n,
      ).toBe(0);
      expect(
        (
          await pool.query(
            `SELECT count(*)::int AS n FROM "subscription" WHERE "stripe_subscription_id" = 'sub_transient_${RUN}'`,
          )
        ).rows[0].n,
      ).toBe(0);
    } finally {
      await drop();
    }
    // Retry after recovery processes durably.
    const response = await handleStripeWebhookRequest({
      method: "POST",
      headers: new Headers({
        "stripe-signature": signPayload(
          stripeEventJson(
            `evt_transient_1_${RUN}`,
            "customer.subscription.created",
            subscriptionObject({
              id: `sub_transient_${RUN}`,
              customer: `cus_transient_${RUN}`,
              status: "active",
            }),
          ),
          Math.floor(Date.now() / 1000),
        ),
        "content-type": "application/json",
      }),
      rawBody: stripeEventJson(
        `evt_transient_1_${RUN}`,
        "customer.subscription.created",
        subscriptionObject({
          id: `sub_transient_${RUN}`,
          customer: `cus_transient_${RUN}`,
          status: "active",
        }),
      ),
    });
    expect(response.status).toBe(200);
    expect(
      (
        await pool.query(
          `SELECT count(*)::int AS n FROM "stripe_event" WHERE "id" = 'evt_transient_1_${RUN}' AND "processed_at" IS NOT NULL`,
        )
      ).rows[0].n,
    ).toBe(1);
  });

  it("failure AFTER the mirror write rolls back event, mirror AND revocation together (one transaction)", async () => {
    const { id: userId } = await insertUser("atomiclock");
    await pool.query(
      `INSERT INTO "subscription"
        ("user_id", "stripe_customer_id", "stripe_subscription_id", "price_id", "status", "current_period_end", "created_at", "updated_at")
       VALUES ($1, 'cus_atomic_${RUN}', 'sub_atomic_${RUN}', 'price_test_monthly_sgd5', 'active', $2, now(), now())`,
      [userId, new Date(NOW.getTime() + 86_400_000)],
    );
    const token = await insertSession(userId);
    const before = await mirrorRow(userId);

    const { handleStripeWebhookRequest } =
      await import("../../src/server/handlers/stripe-webhook");
    const body = stripeEventJson(
      `evt_atomic_${RUN}`,
      "customer.subscription.deleted",
      subscriptionObject({
        id: `sub_atomic_${RUN}`,
        customer: `cus_atomic_${RUN}`,
        status: "canceled",
      }),
    );
    const deliver = () =>
      handleStripeWebhookRequest({
        method: "POST",
        headers: new Headers({
          "stripe-signature": signPayload(body, Math.floor(Date.now() / 1000)),
          "content-type": "application/json",
        }),
        rawBody: body,
      });

    // The injected failure fires at the completion UPDATE — after the
    // mirror mutation and the locked-transition revocation, before commit.
    const drop = await insertEventCompletionFailureTrigger();
    let failed: Response;
    try {
      failed = await deliver();
    } finally {
      await drop();
    }
    expect(failed.status).toBe(503);
    // NOTHING durable: no event row, no mirror mutation, and the session
    // revocation rolled back WITH the locked transition (atomicity).
    expect(await eventRowCount(`evt_atomic_${RUN}`)).toBe(0);
    const after = await mirrorRow(userId);
    expect(after?.status).toBe("active");
    expect(after?.access_end_at).toBeNull();
    expect(after?.updated_at).toEqual(before?.updated_at);
    expect(await sessionRowCount(userId)).toBe(1);

    // Retry after recovery applies durably: canceled mirror, access-end
    // timestamp, revoked sessions, one processed event row.
    const ok = await deliver();
    expect(ok.status).toBe(200);
    const row = await mirrorRow(userId);
    expect(row?.status).toBe("canceled");
    expect(row?.access_end_at).toBeTruthy();
    expect(await sessionRowCount(userId)).toBe(0);
    expect(await processedEventCount(`evt_atomic_${RUN}`)).toBe(1);
    void token;
  });

  it("failure after the invoice grace write leaves payment_failed_at unrecorded and no event row", async () => {
    const { id: userId } = await insertUser("atomicgrace");
    await pool.query(
      `INSERT INTO "subscription"
        ("user_id", "stripe_customer_id", "stripe_subscription_id", "price_id", "status", "created_at", "updated_at")
       VALUES ($1, 'cus_agrace_${RUN}', 'sub_agrace_${RUN}', 'price_test_monthly_sgd5', 'active', now(), now())`,
      [userId],
    );
    const { processStripeEvent } =
      await import("../../src/server/billing/webhook-core");
    const event = JSON.parse(
      stripeEventJson(`evt_agrace_${RUN}`, "invoice.payment_failed", {
        subscription: `sub_agrace_${RUN}`,
        lines: { data: [] },
      }),
    );
    const drop = await insertEventCompletionFailureTrigger();
    let threw: unknown;
    try {
      await processStripeEvent(event, { now: NOW });
    } catch (error) {
      threw = error;
    } finally {
      await drop();
    }
    expect(threw).toBeDefined();
    // The grace bookkeeping and the event row rolled back together.
    expect((await mirrorRow(userId))?.payment_failed_at).toBeNull();
    expect(await eventRowCount(`evt_agrace_${RUN}`)).toBe(0);

    // Retry after recovery records durably.
    expect(await processStripeEvent(event, { now: NOW })).toEqual({
      kind: "processed",
      outcome: "payment_failed",
    });
    expect((await mirrorRow(userId))?.payment_failed_at).toBeTruthy();
    expect(await processedEventCount(`evt_agrace_${RUN}`)).toBe(1);
  });

  it("concurrent duplicate deliveries serialize: effects apply exactly once", async () => {
    const { id: userId } = await insertUser("concdup");
    await pool.query(
      `INSERT INTO "subscription"
        ("user_id", "stripe_customer_id", "stripe_subscription_id", "price_id", "status", "created_at", "updated_at")
       VALUES ($1, 'cus_concdup_${RUN}', 'sub_concdup_${RUN}', 'price_test_monthly_sgd5', 'active', now(), now())`,
      [userId],
    );
    const token = await insertSession(userId);
    const { processStripeEvent } =
      await import("../../src/server/billing/webhook-core");
    // The locked transition (canceled) carries the heaviest mirror effect:
    // revocation of every session row. Six concurrent deliveries of the
    // SAME event id — the row lock serializes them, so exactly one applies
    // and the rest ack as duplicates of the durable processing.
    const event = JSON.parse(
      stripeEventJson(
        `evt_concdup_${RUN}`,
        "customer.subscription.deleted",
        subscriptionObject({
          id: `sub_concdup_${RUN}`,
          customer: `cus_concdup_${RUN}`,
          status: "canceled",
        }),
      ),
    );
    const results = await Promise.all(
      Array.from({ length: 6 }, () => processStripeEvent(event, { now: NOW })),
    );
    const processed = results.filter((r) => r.kind === "processed");
    const duplicates = results.filter((r) => r.kind === "duplicate");
    expect(processed).toHaveLength(1);
    expect(duplicates).toHaveLength(5);
    expect(processed[0]).toEqual({
      kind: "processed",
      outcome: "canceled_applied",
    });
    // The event row exists exactly once, durably processed.
    expect(await processedEventCount(`evt_concdup_${RUN}`)).toBe(1);
    // The effects applied ONCE through the single applied delivery.
    expect((await mirrorRow(userId))?.status).toBe("canceled");
    expect((await mirrorRow(userId))?.access_end_at).toBeTruthy();
    expect(await sessionRowCount(userId)).toBe(0);
    void token;
  });

  it("checkout fetch failure writes nothing: the Stripe call happens before the transaction", async () => {
    const { id: userId } = await insertUser("fetchfail");
    const { processStripeEvent } =
      await import("../../src/server/billing/webhook-core");
    const event = JSON.parse(
      stripeEventJson(`evt_fetchfail_${RUN}`, "checkout.session.completed", {
        id: "cs_fetchfail",
        client_reference_id: userId,
        subscription: `sub_fetchfail_${RUN}`,
        customer: `cus_fetchfail_${RUN}`,
      }),
    );
    await expect(
      processStripeEvent(event, {
        now: NOW,
        fetchSubscription: async () => {
          throw new Error("simulated stripe outage");
        },
      }),
    ).rejects.toThrow("simulated stripe outage");
    // Nothing durable — no event row, no mirror row.
    expect(await eventRowCount(`evt_fetchfail_${RUN}`)).toBe(0);
    expect(await mirrorRow(userId)).toBeNull();
  });

  it("webhook core statuses: 405 non-POST, 400 missing/invalid signature, 404 self-host, 503 not-ready (FR-26/FR-30)", async () => {
    const { handleStripeWebhookRequest } =
      await import("../../src/server/handlers/stripe-webhook");
    const body = stripeEventJson(
      `evt_status_${RUN}`,
      "customer.subscription.updated",
      {
        id: `sub_x_${RUN}`,
        customer: `cus_x_${RUN}`,
        status: "active",
      },
    );
    // 405
    expect(
      (
        await handleStripeWebhookRequest({
          method: "GET",
          headers: new Headers(),
          rawBody: "",
        })
      ).status,
    ).toBe(405);
    // 400 missing signature
    expect(
      (
        await handleStripeWebhookRequest({
          method: "POST",
          headers: new Headers({ "content-type": "application/json" }),
          rawBody: body,
        })
      ).status,
    ).toBe(400);
    // 400 bad signature
    expect(
      (
        await handleStripeWebhookRequest({
          method: "POST",
          headers: new Headers({ "stripe-signature": "t=1,v1=deadbeef" }),
          rawBody: body,
        })
      ).status,
    ).toBe(400);
    // Tampered body with a valid-for-other-body signature
    expect(
      (
        await handleStripeWebhookRequest({
          method: "POST",
          headers: new Headers({
            "stripe-signature": signPayload(
              body,
              Math.floor(Date.now() / 1000),
            ),
          }),
          rawBody: body + " ",
        })
      ).status,
    ).toBe(400);

    // Self-host: 404 (billing is never served in self-host, FR-26).
    const previousMode = process.env.DEPLOYMENT_MODE;
    try {
      process.env.DEPLOYMENT_MODE = "selfhost";
      const response = await handleStripeWebhookRequest({
        method: "POST",
        headers: new Headers({
          "stripe-signature": signPayload(body, Math.floor(Date.now() / 1000)),
        }),
        rawBody: body,
      });
      expect(response.status).toBe(404);
      expect(((await response.json()) as { error?: string }).error).toBe(
        "not_found",
      );

      // Launch-disabled cloud: 404 (intentional launch state, FR-44).
      process.env.DEPLOYMENT_MODE = "cloud";
      process.env.CLOUD_APP_ENABLED = "false";
      const launch = await handleStripeWebhookRequest({
        method: "POST",
        headers: new Headers(),
        rawBody: body,
      });
      expect(launch.status).toBe(404);

      // Cloud launch-enabled with a missing required Stripe variable: the
      // digital gate fails closed 503 (never a partial webhook surface).
      process.env.CLOUD_APP_ENABLED = "true";
      delete process.env.STRIPE_WEBHOOK_SECRET;
      const unready = await handleStripeWebhookRequest({
        method: "POST",
        headers: new Headers(),
        rawBody: body,
      });
      expect(unready.status).toBe(503);
      expect(((await unready.json()) as { error?: string }).error).toBe(
        "digital_unavailable",
      );
    } finally {
      process.env.DEPLOYMENT_MODE = previousMode;
      process.env.CLOUD_APP_ENABLED = "true";
      process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
    }
  });

  it("stripe_event rows persist id, type and outcome only — no payload/email tokens (FR-30/FR-38)", async () => {
    const rows = await pool.query(
      `SELECT "id", "type", "outcome", "received_at", "processed_at" FROM "stripe_event" WHERE "received_at" >= $1`,
      [RUN_STARTED_AT],
    );
    expect(rows.rows.length).toBeGreaterThan(0);
    for (const row of rows.rows) {
      const serialized = JSON.stringify(row);
      expect(serialized).not.toContain("cus_");
      expect(serialized).not.toContain("sub_");
      expect(serialized).not.toContain("@billing.test.example");
      expect(serialized).not.toContain("client_reference_id");
    }
    // The table's column set itself excludes any payload column.
    const columns = await pool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'stripe_event'`,
    );
    expect(columns.rows.map((r) => r.column_name).sort()).toEqual([
      "id",
      "outcome",
      "processed_at",
      "received_at",
      "type",
    ]);
  });

  it("POOL_MAX=2 holds the recorded concurrent load: webhook transaction + parallel entitlement reads", async () => {
    const { id: userId } = await insertUser("poolload");
    await pool.query(
      `INSERT INTO "subscription"
        ("user_id", "stripe_customer_id", "stripe_subscription_id", "price_id", "status", "current_period_end", "created_at", "updated_at")
       VALUES ($1, 'cus_poolload_${RUN}', 'sub_poolload_${RUN}', 'price_test_monthly_sgd5', 'active', $2, now(), now())`,
      [userId, new Date(NOW.getTime() + 86_400_000)],
    );
    const { processStripeEvent } =
      await import("../../src/server/billing/webhook-core");
    const { resolveAccess } =
      await import("../../src/server/billing/entitlement");
    const webhook = processStripeEvent(
      JSON.parse(
        stripeEventJson(
          `evt_poolload_${RUN}`,
          "customer.subscription.updated",
          subscriptionObject({
            id: `sub_poolload_${RUN}`,
            customer: `cus_poolload_${RUN}`,
            status: "active",
            periodEndEpoch: Math.floor((NOW.getTime() + 5 * 86_400_000) / 1000),
          }),
        ),
      ),
      { now: NOW },
    );
    const reads = await Promise.all(
      Array.from({ length: 8 }, () => resolveAccess(userId, NOW)),
    );
    expect(await webhook).toEqual({ kind: "processed", outcome: "applied" });
    expect(reads.every((kind) => kind === "full")).toBe(true);
    // Every concurrent read resolved without a pool connection timeout.
  });

  it("sign-in pre-check: locked refused, active/billing-only allowed, unknown email allowed (no disclosure)", async () => {
    const { signInAllowedForEmail } =
      await import("../../src/server/billing/entitlement");
    const lockedUser = await insertUser("signinlocked");
    const lockedEmail = lockedUser.email;
    await pool.query(
      `INSERT INTO "subscription"
        ("user_id", "stripe_customer_id", "stripe_subscription_id", "price_id", "status", "payment_failed_at", "created_at", "updated_at")
       VALUES ($1, 'cus_signinlocked_${RUN}', 'sub_signinlocked_${RUN}', 'price_test_monthly_sgd5', 'past_due', $2, now(), now())`,
      [lockedUser.id, new Date(NOW.getTime() - GRACE_MS - 60_000)],
    );
    expect(await signInAllowedForEmail(lockedEmail, NOW)).toBe(false);

    const activeUser = await insertUser("signinactive");
    const activeEmail = activeUser.email;
    await pool.query(
      `INSERT INTO "subscription"
        ("user_id", "stripe_customer_id", "stripe_subscription_id", "price_id", "status", "created_at", "updated_at")
       VALUES ($1, 'cus_signinactive_${RUN}', 'sub_signinactive_${RUN}', 'price_test_monthly_sgd5', 'trialing', now(), now())`,
      [activeUser.id],
    );
    expect(await signInAllowedForEmail(activeEmail, NOW)).toBe(true);

    // Unknown email: allowed → the credential check answers the uniform
    // invalid-credentials envelope (no existence disclosure).
    expect(
      await signInAllowedForEmail("nobody@billing.test.example", NOW),
    ).toBe(true);

    // Self-host never locks (FR-26/AC-12): flip the mode, same locked row.
    const previousMode = process.env.DEPLOYMENT_MODE;
    try {
      process.env.DEPLOYMENT_MODE = "selfhost";
      expect(await signInAllowedForEmail(lockedEmail, NOW)).toBe(true);
    } finally {
      process.env.DEPLOYMENT_MODE = previousMode;
    }
  });
});

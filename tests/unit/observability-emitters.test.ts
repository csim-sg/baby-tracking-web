// Structured events at the emitters that need no database (issue #33;
// AC-16; FR-38; FR-40/FR-43; SPEC §Observability "Logs"). The deep paths
// that need a real account/subscription (sign-up hook, verification mail,
// a processed webhook, an export body) are driven against a disposable
// PostgreSQL by tests/integration/observability.test.ts; what is provable
// without one is pinned here:
//
// - the ONE classification behind both the sign-in envelope and its log
//   reason code (a failed sign-in never states whether the email exists);
// - the boot line and the readiness-transition line;
// - the webhook and export handlers' gate outcomes: which ones are events,
//   and that a self-host instance writes no billing event even when probed;
// - the account-deletion flows of #31: `account.deleted` is written exactly
//   once by the user-initiated flow, for a deletion that COMMITTED, and
//   never for a refusal or a rolled-back attempt; the retention purge, an
//   unattended command, writes nothing to the log and counts instead.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Pool } from "pg";

import { classifyAuthFailure } from "../../src/server/auth/auth-failure";
import type { RawSubscriptionMirrorRow } from "../../src/server/billing/cancel-subscription";
import {
  resetLogSink,
  setLogSink,
} from "../../src/server/observability/logger";
import {
  emitStartupEvent,
  logReadinessChange,
} from "../../src/server/observability/signals";
import type { CheckResult, DigitalReadiness } from "../../src/server/readiness";

// Server-start registration parity with the production handler graphs.
import "../../src/server/db/register-database-check";
import "../../src/server/auth/register-checks";
import "../../src/server/billing/register-checks";

// The two handlers load the billing clock, whose `billing_clock.*` boot
// event fires on import — before any beforeEach runs. A sink has to be in
// place first, or that one line goes to the real stdout.
setLogSink(() => {});
const { handleExportRequest } =
  await import("../../src/server/handlers/export");
const { handleStripeWebhookRequest } =
  await import("../../src/server/handlers/stripe-webhook");
// #31's two deletion orchestrators, for the same reason: they load the
// billing modules.
const { deleteOwnedAccount } =
  await import("../../src/server/auth/account-delete");
const { formatPurgeLogRecord, runRetentionPurge } =
  await import("../../src/server/billing/retention-purge");

let lines: string[];
const parsed = () =>
  lines.map((line) => JSON.parse(line) as Record<string, unknown>);
const events = () =>
  parsed().filter((record) => record.event !== "http.request");

beforeEach(() => {
  lines = [];
  setLogSink((line) => {
    lines.push(line);
  });
});

afterEach(() => {
  resetLogSink();
  for (const name of [
    "DEPLOYMENT_MODE",
    "CLOUD_APP_ENABLED",
    "DATABASE_URL",
    "AUTH_SECRET",
    "APP_URL",
    "SMTP_HOST",
    "SMTP_PORT",
    "SMTP_USER",
    "SMTP_PASSWORD",
    "STRIPE_SECRET_KEY",
    "STRIPE_WEBHOOK_SECRET",
    "STRIPE_PRICE_ID",
  ]) {
    delete process.env[name];
  }
});

describe("sign-in failure classification (one mapping for envelope and log)", () => {
  it("maps an unknown email and a wrong password to the SAME class", () => {
    // Better Auth answers both with INVALID_EMAIL_OR_PASSWORD.
    expect(classifyAuthFailure("INVALID_EMAIL_OR_PASSWORD")).toBe(
      "invalid_credentials",
    );
    expect(classifyAuthFailure("UNAUTHORIZED")).toBe("invalid_credentials");
  });

  it("names only the unverified state and an unspecific error", () => {
    expect(classifyAuthFailure("EMAIL_NOT_VERIFIED")).toBe(
      "email_not_verified",
    );
    expect(classifyAuthFailure("FORBIDDEN")).toBe("email_not_verified");
    for (const statusName of [
      undefined,
      "INTERNAL_SERVER_ERROR",
      "USER_ALREADY_EXISTS",
      "alice.smith@example.com",
      "INVALID_EMAIL_OR_PASSWORD password=hunter2",
    ]) {
      expect(classifyAuthFailure(statusName), String(statusName)).toBe("error");
    }
    // A numeric HTTP status is never a symbolic name.
    expect(classifyAuthFailure(401 as unknown as string)).toBe("error");
  });

  it("exposes no class that could state account existence", () => {
    const classes = new Set(
      [
        "UNAUTHORIZED",
        "INVALID_EMAIL_OR_PASSWORD",
        "FORBIDDEN",
        "EMAIL_NOT_VERIFIED",
        "x",
      ].map(classifyAuthFailure),
    );
    expect([...classes].sort()).toEqual([
      "email_not_verified",
      "error",
      "invalid_credentials",
    ]);
  });
});

describe("boot line (app.started)", () => {
  it("names the mode, the launch flags and the configuration problems by VARIABLE name", () => {
    delete (globalThis as { __toddlebook_app_started__?: boolean })
      .__toddlebook_app_started__;
    Object.assign(process.env, {
      DEPLOYMENT_MODE: "cloud",
      CLOUD_APP_ENABLED: "true",
      AUTH_SECRET: "CANARY-auth-secret-value",
      APP_URL: "https://toddlebook.example",
    });
    emitStartupEvent();
    expect(lines).toHaveLength(1);
    expect(parsed()[0]).toMatchObject({
      level: "info",
      event: "app.started",
      mode: "cloud",
      request_id: null,
      digital_enabled: true,
      launch_disabled: false,
      config_problems: [
        "DATABASE_URL: not set",
        "SMTP_HOST: not set",
        "SMTP_PORT: not set",
        "SMTP_USER: not set",
        "SMTP_PASSWORD: not set",
        "STRIPE_SECRET_KEY: not set",
        "STRIPE_WEBHOOK_SECRET: not set",
        "STRIPE_PRICE_ID: not set",
      ],
    });
    // The one variable that IS set contributed its name — never its value.
    expect(lines[0]).not.toContain("CANARY");
    expect(lines[0]).not.toContain("toddlebook.example");
  });

  it("reads an unknown mode as unknown and never logs its raw value", () => {
    delete (globalThis as { __toddlebook_app_started__?: boolean })
      .__toddlebook_app_started__;
    process.env.DEPLOYMENT_MODE = "alice.smith@example.com";
    emitStartupEvent();
    expect(parsed()[0]).toMatchObject({
      mode: "unknown",
      digital_enabled: false,
      launch_disabled: false,
      config_problems: [
        'DEPLOYMENT_MODE: unknown value; must be "cloud" or "selfhost"; the digital surface is disabled',
      ],
    });
    expect(lines[0]).not.toContain("alice.smith");
  });

  it("is written once per process, whatever the environment becomes later", () => {
    delete (globalThis as { __toddlebook_app_started__?: boolean })
      .__toddlebook_app_started__;
    emitStartupEvent();
    process.env.DEPLOYMENT_MODE = "selfhost";
    emitStartupEvent();
    expect(lines).toHaveLength(1);
    expect(parsed()[0]).toMatchObject({ mode: "unknown" });
  });
});

describe("readiness transitions (readiness.changed)", () => {
  const check = (name: string, status: CheckResult["status"]): CheckResult => ({
    name,
    status,
    detail: `detail text for ${name} (never logged)`,
  });
  const state = (
    ready: boolean,
    checks: CheckResult[],
    variables: string[] = [],
    mode: DigitalReadiness["mode"] = "selfhost",
  ): DigitalReadiness => ({
    mode,
    digitalEnabled: mode !== null,
    launchDisabled: false,
    configValid: ready,
    ready,
    problems: variables.map((variable) => ({ variable, detail: "not set" })),
    checks,
  });
  const healthy = [check("database", "ok"), check("auth", "ok")];

  it("writes the first evaluation, then only changes", () => {
    logReadinessChange(state(true, healthy));
    expect(parsed()).toHaveLength(1);
    expect(parsed()[0]).toMatchObject({
      level: "info",
      event: "readiness.changed",
      ready: true,
      failed_checks: [],
      problem_variables: [],
    });
    // The same outcome again: silent — even if a detail text changed.
    const same = state(true, [
      { ...healthy[0]!, detail: "a different detail text" },
      healthy[1]!,
    ]);
    logReadinessChange(same);
    logReadinessChange(same);
    expect(parsed()).toHaveLength(1);
  });

  it("names the failed checks and the offending variables on a 200 → 503 flip", () => {
    logReadinessChange(state(true, healthy));
    logReadinessChange(
      state(
        false,
        [check("database", "fail"), check("auth", "uninitialized")],
        ["DATABASE_URL"],
      ),
    );
    expect(parsed().at(-1)).toMatchObject({
      level: "warn",
      ready: false,
      failed_checks: ["database", "auth"],
      problem_variables: ["DATABASE_URL"],
    });
    expect(lines.join()).not.toContain("detail text");
  });

  it("reports a new failure reason as a change even when it stayed not ready", () => {
    logReadinessChange(state(false, [check("database", "fail")]));
    logReadinessChange(state(false, [check("database", "fail")]));
    logReadinessChange(
      state(
        false,
        [check("database", "fail"), check("stripe", "fail")],
        [],
        "cloud",
      ),
    );
    expect(parsed().map((record) => record.failed_checks)).toEqual([
      ["database"],
      ["database", "stripe"],
    ]);
  });
});

describe("webhook endpoint outcomes (no database)", () => {
  it("405 is not a webhook failure event", async () => {
    const response = await handleStripeWebhookRequest({
      method: "GET",
      headers: new Headers(),
      rawBody: "",
    });
    expect(response.status).toBe(405);
    expect(events()).toEqual([]);
  });

  it("self-host answers 404 and writes NO billing event, even when probed with a payload", async () => {
    process.env.DEPLOYMENT_MODE = "selfhost";
    const response = await handleStripeWebhookRequest({
      method: "POST",
      headers: new Headers({ "stripe-signature": "t=1,v1=deadbeef" }),
      rawBody: JSON.stringify({
        id: "evt_probe",
        type: "customer.subscription.created",
        data: { object: { customer_email: "alice.smith@example.com" } },
      }),
    });
    expect(response.status).toBe(404);
    expect(events()).toEqual([]);
    expect(lines.join()).not.toContain("alice.smith");
  });

  it("launch-disabled cloud answers 404 without a billing event", async () => {
    process.env.DEPLOYMENT_MODE = "cloud";
    const response = await handleStripeWebhookRequest({
      method: "POST",
      headers: new Headers(),
      rawBody: "{}",
    });
    expect(response.status).toBe(404);
    expect(events()).toEqual([]);
  });

  it("a launch-enabled cloud that is not ready answers 503 — the retryable failure the alert counts", async () => {
    Object.assign(process.env, {
      DEPLOYMENT_MODE: "cloud",
      CLOUD_APP_ENABLED: "true",
      AUTH_SECRET: "CANARY-auth-secret-value",
      APP_URL: "https://toddlebook.example",
      SMTP_HOST: "smtp.internal.example",
      SMTP_PORT: "587",
      SMTP_USER: "CANARY-smtp-user",
      SMTP_PASSWORD: "CANARY-smtp-password",
      STRIPE_SECRET_KEY: "sk_test_CANARYstripekey",
      STRIPE_WEBHOOK_SECRET: "whsec_CANARYwebhooksecret",
      STRIPE_PRICE_ID: "price_CANARYprice",
      // DATABASE_URL deliberately absent: the database check fails.
    });
    const response = await handleStripeWebhookRequest({
      method: "POST",
      headers: new Headers({ "stripe-signature": "t=1,v1=deadbeef" }),
      rawBody: JSON.stringify({
        id: "evt_probe",
        type: "invoice.payment_failed",
        data: { object: { customer: "cus_CANARYcustomer", card: "4242" } },
      }),
    });
    expect(response.status).toBe(503);
    expect(events()).toEqual([
      {
        timestamp: expect.any(String),
        level: "error",
        event: "billing.webhook_failed",
        request_id: null,
        mode: "cloud",
        route_template: null,
        method: null,
        status: null,
        duration_ms: null,
        reason: "surface_not_ready",
      },
    ]);
    // Neither a configuration value nor a payload value reaches the line.
    for (const canary of [
      "CANARY",
      "smtp.internal",
      "toddlebook.example",
      "evt_probe",
      "invoice.payment_failed",
      "cus_",
      "4242",
    ]) {
      expect(lines.join(), canary).not.toContain(canary);
    }
  });
});

describe("export endpoint outcomes (no database)", () => {
  it("405, the 503 gate and the 404 gate are request statuses, not export events", async () => {
    expect((await handleExportRequest("POST", new Headers())).status).toBe(405);
    expect((await handleExportRequest("GET", new Headers())).status).toBe(503);
    process.env.DEPLOYMENT_MODE = "cloud";
    expect((await handleExportRequest("GET", new Headers())).status).toBe(404);
    expect(events()).toEqual([]);
  });
});

// -- account deletion: the #31 flows behind the #33 `account.deleted` ------- //
//
// Both deletion flows of #31 end in the one hard-delete service and its real
// transaction shape. A scripted pool answers that shape statement by
// statement, so every line below is written by the production code path. (A
// live purge batch is deliberately not driven from the integration suite: it
// is unscoped, and would delete the accounts the parallel #31 suite uses.)

type CandidateRow = RawSubscriptionMirrorRow & { user_id: string };

/** A locked, purge-eligible mirror: canceled, access ended ten months ago. */
function lockedMirror(
  overrides: Partial<RawSubscriptionMirrorRow> = {},
): RawSubscriptionMirrorRow {
  return {
    stripe_subscription_id: "sub_CANARYsubscription",
    status: "canceled",
    current_period_end: null,
    payment_failed_at: null,
    access_end_at: "2026-01-31T00:00:00.000Z",
    updated_at: "2026-02-01T00:00:00.000Z",
    ...overrides,
  };
}

/**
 * One scripted PostgreSQL surface for a deletion: what the purge's candidate
 * SELECT returns, what each account's locked re-read returns, which accounts
 * are gone by the time their row is locked, and which fail at the `"user"`
 * delete. `statements` records every statement, in order.
 */
function deletionDatabase(script: {
  candidates?: CandidateRow[];
  locked?: Record<string, RawSubscriptionMirrorRow | null>;
  missing?: string[];
  failing?: string[];
}): { pool: Pool; statements: string[] } {
  const missing = new Set(script.missing ?? []);
  const failing = new Set(script.failing ?? []);
  const statements: string[] = [];
  const client = {
    query: async (text: string, params: unknown[] = []) => {
      statements.push(text);
      const userId = String(params[0]);
      if (text.startsWith("SELECT") && text.includes('FROM "subscription"')) {
        const row = script.locked?.[userId];
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (
        text.startsWith("SELECT") &&
        text.includes('FROM "user" WHERE "id"')
      ) {
        if (missing.has(userId)) {
          return { rows: [], rowCount: 0 };
        }
        // The row carries the address the verification delete keys on.
        return {
          rows: [{ id: userId, email: `${userId}@care-log.example` }],
          rowCount: 1,
        };
      }
      // The lock statement above reads `SELECT … FROM "user" WHERE "id"`;
      // this one is `DELETE FROM "user" WHERE "id" = $1`.
      if (text.startsWith('DELETE FROM "user"')) {
        if (failing.has(userId)) {
          throw new Error("injected failure (scripted pool)");
        }
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => {},
  };
  return {
    statements,
    pool: {
      connect: async () => client,
      query: async (text: string) => {
        statements.push(text);
        const rows = script.candidates ?? [];
        return { rows, rowCount: rows.length };
      },
    } as unknown as Pool,
  };
}

describe("account deletion: one `account.deleted` per committed user-initiated deletion; the purge counts instead", () => {
  const NOW = new Date("2026-12-05T00:00:00.000Z");
  /** Authenticated a minute ago: no password is needed to confirm. */
  const RECENT = new Date(NOW.getTime() - 60_000);
  /** Authenticated half an hour ago: re-authentication is required. */
  const STALE = new Date(NOW.getTime() - 30 * 60_000);
  /** The whole record: the base keys, and not one key more. */
  const LINE = (mode: string) => ({
    timestamp: expect.any(String),
    level: "info",
    event: "account.deleted",
    request_id: null,
    mode,
    route_template: null,
    method: null,
    status: null,
    duration_ms: null,
  });
  let stripeCalls: string[];
  /** The cancellation seam; a call would also be a Stripe round trip. */
  const cancelSubscription = async (subscriptionId: string) => {
    stripeCalls.push(subscriptionId);
  };

  beforeEach(() => {
    stripeCalls = [];
  });

  it("user-initiated: one line, written after the COMMIT — the name is the whole record", async () => {
    process.env.DEPLOYMENT_MODE = "cloud";
    const userId = "user-initiated-CANARY";
    const db = deletionDatabase({ locked: { [userId]: lockedMirror() } });
    const result = await deleteOwnedAccount({
      userId,
      sessionCreatedAt: RECENT,
      confirm: "DELETE",
      now: NOW,
      env: process.env,
      pool: db.pool,
      cancelSubscription,
    });
    expect(result).toEqual({ ok: true, data: { deleted: true } });
    expect(db.statements.at(-1)).toBe("COMMIT");
    // The mirror is canceled, which is terminal: Stripe is not called.
    expect(stripeCalls).toEqual([]);
    // The only event of the whole flow is that one line.
    expect(events()).toEqual([LINE("cloud")]);
    // No address, no subscription id, no user id — nothing but the labels.
    for (const canary of ["CANARY", "care-log.example", userId]) {
      expect(lines.join(), canary).not.toContain(canary);
    }
  });

  it("user-initiated: a refusal writes nothing and touches no row", async () => {
    process.env.DEPLOYMENT_MODE = "cloud";
    const userId = "user-refused-CANARY";
    const db = deletionDatabase({ locked: { [userId]: lockedMirror() } });
    const attempt = (input: { sessionCreatedAt: Date; confirm: string }) =>
      deleteOwnedAccount({
        userId,
        now: NOW,
        env: process.env,
        pool: db.pool,
        cancelSubscription,
        ...input,
      });
    // Neither a stale session nor a wrong confirmation phrase deletes.
    expect(
      (await attempt({ sessionCreatedAt: STALE, confirm: "DELETE" })).ok,
    ).toBe(false);
    expect(
      (await attempt({ sessionCreatedAt: RECENT, confirm: "delete" })).ok,
    ).toBe(false);
    expect(db.statements).toEqual([]);
    expect(events()).toEqual([]);
  });

  it("user-initiated: a failed Stripe cancellation aborts before any local delete — no line", async () => {
    process.env.DEPLOYMENT_MODE = "cloud";
    const userId = "user-cancel-failed-CANARY";
    // A live subscription: the guard has to cancel it first.
    const db = deletionDatabase({
      locked: {
        [userId]: lockedMirror({ status: "active", access_end_at: null }),
      },
    });
    const result = await deleteOwnedAccount({
      userId,
      sessionCreatedAt: RECENT,
      confirm: "DELETE",
      now: NOW,
      env: process.env,
      pool: db.pool,
      cancelSubscription: async () => {
        // The shape of a raw Stripe error: never a log line's business.
        throw new Error("StripeUnavailableError: CANARY raw error text");
      },
    });
    expect(result).toMatchObject({
      ok: false,
      error: { code: "DEPENDENCY_UNAVAILABLE" },
    });
    // Rolled back while the mirror lock was held; the user row was never read.
    expect(db.statements).toEqual([
      "BEGIN",
      expect.stringContaining('FROM "subscription"'),
      "ROLLBACK",
    ]);
    expect(events()).toEqual([]);
  });

  it("user-initiated: a deletion that fails mid-transaction rolls back and writes no line", async () => {
    process.env.DEPLOYMENT_MODE = "cloud";
    const userId = "user-db-failed-CANARY";
    const db = deletionDatabase({
      locked: { [userId]: lockedMirror() },
      failing: [userId],
    });
    const result = await deleteOwnedAccount({
      userId,
      sessionCreatedAt: RECENT,
      confirm: "DELETE",
      now: NOW,
      env: process.env,
      pool: db.pool,
      cancelSubscription,
    });
    expect(result).toMatchObject({ ok: false, error: { code: "INTERNAL" } });
    expect(db.statements.at(-1)).toBe("ROLLBACK");
    expect(events()).toEqual([]);
  });

  it("self-host deletes without composing Stripe — one line labeled selfhost", async () => {
    process.env.DEPLOYMENT_MODE = "selfhost";
    const userId = "user-selfhost-CANARY";
    const db = deletionDatabase({});
    const result = await deleteOwnedAccount({
      userId,
      sessionCreatedAt: RECENT,
      confirm: "DELETE",
      now: NOW,
      env: process.env,
      pool: db.pool,
      cancelSubscription,
    });
    expect(result).toEqual({ ok: true, data: { deleted: true } });
    // No mirror statement at all: the billing guard is never composed.
    expect(
      db.statements.filter((text) => text.includes('"subscription"')),
    ).toEqual([]);
    expect(stripeCalls).toEqual([]);
    expect(events()).toEqual([LINE("selfhost")]);
  });

  it("an unknown mode deletes nothing and writes no line", async () => {
    delete process.env.DEPLOYMENT_MODE;
    const userId = "user-unknown-mode-CANARY";
    const db = deletionDatabase({});
    const result = await deleteOwnedAccount({
      userId,
      sessionCreatedAt: RECENT,
      confirm: "DELETE",
      now: NOW,
      env: process.env,
      pool: db.pool,
      cancelSubscription,
    });
    expect(result).toMatchObject({
      ok: false,
      error: { code: "DEPENDENCY_UNAVAILABLE" },
    });
    expect(db.statements).toEqual([]);
    expect(events()).toEqual([]);
  });

  it("retention purge: a real batch writes NOTHING to the structured log — its deletions are the count in its own one record", async () => {
    process.env.DEPLOYMENT_MODE = "cloud";
    const ids = {
      deleted: "purge-deleted-CANARY",
      recovered: "purge-recovered-CANARY",
      missing: "purge-missing-CANARY",
      failed: "purge-failed-CANARY",
    };
    const db = deletionDatabase({
      // The selection snapshot: all four look eligible.
      candidates: Object.values(ids).map((user_id) => ({
        user_id,
        ...lockedMirror(),
      })),
      locked: {
        [ids.deleted]: lockedMirror(),
        // Access returned since the selection: the locked row no longer
        // selects the account, so nothing is canceled or deleted.
        [ids.recovered]: lockedMirror({
          status: "active",
          access_end_at: null,
        }),
        [ids.failed]: lockedMirror(),
      },
      missing: [ids.missing],
      failing: [ids.failed],
    });
    const summary = await runRetentionPurge({
      pool: db.pool,
      now: NOW,
      limit: 10,
      env: process.env,
      cancelSubscription,
    });
    expect(summary.counts).toMatchObject({
      selected: 4,
      deleted: 1,
      skippedChanged: 2,
      skippedDbFailed: 1,
    });
    expect(stripeCalls).toEqual([]);

    // The purge is an unattended command. It does not write `account.deleted`:
    // with no identifier allowed on a line, one per account could not tell
    // accounts apart, and would only repeat this count a thousand times.
    expect(events()).toEqual([]);
    // The count is where the operator reads it: #31's own single record.
    const record = JSON.parse(formatPurgeLogRecord(summary, NOW)) as {
      event: string;
      counts: Record<string, number>;
    };
    expect(record.event).toBe("retention.purge");
    expect(record.counts.deleted).toBe(1);
    for (const canary of [
      "CANARY",
      "care-log.example",
      ...Object.values(ids),
    ]) {
      expect(lines.join(), canary).not.toContain(canary);
      expect(JSON.stringify(record), canary).not.toContain(canary);
    }
  });

  it("retention purge: a dry run, self-host and an unknown mode write none either", async () => {
    const db = deletionDatabase({
      candidates: [{ user_id: "purge-nop-CANARY", ...lockedMirror() }],
    });
    process.env.DEPLOYMENT_MODE = "cloud";
    const dry = await runRetentionPurge({
      pool: db.pool,
      now: NOW,
      dryRun: true,
      env: process.env,
      cancelSubscription,
    });
    expect(dry.outcome).toBe("dry_run_ok");
    expect(dry.counts.wouldDelete).toBe(1);
    // Only the candidate SELECT ran: no connection was even opened.
    expect(db.statements).toEqual([
      expect.stringContaining('FROM "subscription"'),
    ]);

    process.env.DEPLOYMENT_MODE = "selfhost";
    expect(
      (await runRetentionPurge({ pool: db.pool, now: NOW, env: process.env }))
        .outcome,
    ).toBe("noop_selfhost");
    delete process.env.DEPLOYMENT_MODE;
    expect(
      (await runRetentionPurge({ pool: db.pool, now: NOW, env: process.env }))
        .outcome,
    ).toBe("aborted_invalid_mode");

    expect(db.statements).toHaveLength(1);
    expect(stripeCalls).toEqual([]);
    expect(events()).toEqual([]);
  });
});

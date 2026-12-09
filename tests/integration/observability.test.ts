// Integration log-capture test (issue #33; AC-16; FR-35/FR-38; SPEC
// §Observability "Logs"; §Testing Strategy "Log redaction: no email,
// nickname, note, token, or payload in serialized log records").
// Skipped unless TEST_DATABASE_URL points at a disposable PostgreSQL 16
// with the migrated schema.
//
// Representative events are driven through PRODUCTION paths against the real
// database — the runtime Better Auth instance (sign-up hook, verification
// mail callback), the signed webhook endpoint (real SDK verifier, real
// transactional core), the entitlement boundary, the export endpoint core,
// the account-deletion orchestrator (#31) and the real one-shot migration
// command — while EVERY line the application writes is captured from the
// logger sink.
//
// The proof has two halves. First the sensitive values are shown to EXIST:
// the export body must contain the email, nickname, item label, value and
// note; the tokens are read back from the mail the fake SMTP transport
// received and from the database. Then the whole captured log is scanned
// for every one of them — plus the Stripe payload identifiers and card
// number, the database URL's credentials, and every configured secret.
//
// (The two auth events emitted inside the sign-in / reset server functions
// need a TanStack request runtime and are not reachable from a Vitest
// worker; their reason-code mapping is pinned DB-less by
// tests/unit/observability-emitters.test.ts.)
import { execFile } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { Pool } from "pg";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const describeDb = TEST_DATABASE_URL ? describe : describe.skip;

// Hermetic CLOUD launch-enabled configuration (the #29 integration shape):
// signature verification is offline, the Stripe API base is a dead local
// port, and SMTP is replaced by a capture transport below.
process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.AUTH_SECRET = "integration-test-auth-secret-CANARY-0123456789";
process.env.APP_URL = "https://127.0.0.1:4173";
process.env.DEPLOYMENT_MODE = "cloud";
process.env.CLOUD_APP_ENABLED = "true";
process.env.SMTP_HOST = "smtp.internal.invalid";
process.env.SMTP_PORT = "587";
process.env.SMTP_USER = "canary-smtp-user-CANARY";
process.env.SMTP_PASSWORD = "canary-smtp-password-CANARY";
process.env.STRIPE_SECRET_KEY = "sk_test_not_a_real_key_CANARY";
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_local_fixture_secret_CANARY";
process.env.STRIPE_PRICE_ID = "price_test_monthly_sgd5";
process.env.STRIPE_API_BASE = "http://127.0.0.1:9";

const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET as string;
const MIGRATIONS_DIR = join(process.cwd(), "src", "server", "db", "migrations");

// -- canaries -------------------------------------------------------------- //

/** Unique per run so repeated runs never collide. */
const RUN = randomUUID();
const SHORT = RUN.replace(/-/g, "").slice(0, 12);
const TAG = `obs${SHORT}`;

const EMAIL = `alice.smith.${RUN}@care-log.example`;
const PASSWORD = `Correct-Horse-Battery-${SHORT}`;
const NEW_PASSWORD = `Staple-Harmonic-Glass-${SHORT}`;
const NICKNAME = `BabyAda-${SHORT}`;
const TEMPLATE_NAME = `NightKit-${SHORT}`;
const ITEM_LABEL = `CanaryItem-${SHORT}`;
const ENTRY_VALUE = `120ml-${SHORT}`;
const ENTRY_NOTE = `fever385note-${SHORT}`;
const STRIPE_CUSTOMER = `cus_CANARY${SHORT}`;
const STRIPE_SUBSCRIPTION = `sub_CANARY${SHORT}`;
const PAYLOAD_EMAIL = `billing.${SHORT}@stripe-customer.example`;
const CARD_NUMBER = "4242424242424242";
const DB_URL = new URL(TEST_DATABASE_URL ?? "postgres://x:y@z.invalid/z");

/** Every sensitive value that must never appear on a log line. */
const canaries: string[] = [
  EMAIL,
  PASSWORD,
  NEW_PASSWORD,
  NICKNAME,
  TEMPLATE_NAME,
  ITEM_LABEL,
  ENTRY_VALUE,
  ENTRY_NOTE,
  STRIPE_CUSTOMER,
  STRIPE_SUBSCRIPTION,
  PAYLOAD_EMAIL,
  CARD_NUMBER,
  SHORT,
  process.env.AUTH_SECRET as string,
  process.env.SMTP_USER as string,
  process.env.SMTP_PASSWORD as string,
  process.env.STRIPE_SECRET_KEY as string,
  process.env.STRIPE_WEBHOOK_SECRET as string,
  decodeURIComponent(DB_URL.password),
  decodeURIComponent(DB_URL.username),
  DB_URL.pathname.replace(/^\//, ""),
  DB_URL.host,
];

// -- capture --------------------------------------------------------------- //

type SentMail = { to: string | string[]; subject: string; text: string };
const sentMails: SentMail[] = [];

/** While set, every mail send fails the way an SMTP server rejects a recipient. */
let mailRejection: boolean = false;

// The mailer reads its transport from the process-wide anchor on first use;
// installing a capture transport here keeps every mail in memory (tokens
// become canaries) and sends nothing anywhere.
(
  globalThis as { __toddlebook_smtp_transport__?: unknown }
).__toddlebook_smtp_transport__ = {
  sendMail: async (mail: SentMail) => {
    if (mailRejection) {
      // nodemailer's EENVELOPE error: the server's response, recipient and all.
      throw new Error(
        `Can't send mail - all recipients were rejected: 550 5.1.1 <${mail.to}>: Recipient address rejected: User unknown`,
      );
    }
    sentMails.push(mail);
    return { accepted: [mail.to], rejected: [] };
  },
};

// Server-start registration parity with the production handler graphs.
import "../../src/server/db/register-database-check";
import "../../src/server/auth/register-checks";
import "../../src/server/billing/register-checks";
import {
  resetLogSink,
  setLogSink,
} from "../../src/server/observability/logger";

const log: string[] = [];
const parsed = () =>
  log.map((line) => JSON.parse(line) as Record<string, unknown>);
const events = (name: string) =>
  parsed().filter((record) => record.event === name);

// -- what bypasses the sink would have to go through ----------------------- //
//
// The logger sink captures what the APPLICATION writes. A dependency could
// still write straight to the console or the network, where neither the
// request ids nor the redaction apply. So the two remaining exits are
// recorded too, and the expectation is that both stay empty:
//
// - every `console.*` call (this is where Better Auth's default logger
//   writes; its mail-failure line carries the mailer's raw error, and a
//   rejected SMTP response quotes the recipient address);
// - every `fetch` (the library has a telemetry hook; it must never fire).
const consoleCalls: string[] = [];
const CONSOLE_LEVELS = ["log", "info", "warn", "error", "debug"] as const;
const originalConsole = CONSOLE_LEVELS.map((level) => console[level]);
for (const [index, level] of CONSOLE_LEVELS.entries()) {
  console[level] = (...args: unknown[]) => {
    consoleCalls.push(
      `${level}: ` +
        args
          .map((arg) =>
            arg instanceof Error
              ? `${arg.name}: ${arg.message}`
              : typeof arg === "string"
                ? arg
                : JSON.stringify(arg),
          )
          .join(" "),
    );
  };
}

const outboundFetches: string[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  outboundFetches.push(url);
  throw new Error("unexpected outbound fetch during the log-capture suite");
}) as typeof fetch;

/** Nothing reached either exit; prints what did when the claim is false. */
function expectNoBypass(context: string): void {
  expect(consoleCalls, `${context}: console calls`).toEqual([]);
  expect(outboundFetches, `${context}: outbound fetches`).toEqual([]);
}

function expectNoCanaries(context: string): void {
  expect(log.length, `${context}: nothing was captured`).toBeGreaterThan(0);
  const haystack = log.join("\n");
  for (const canary of canaries) {
    expect(haystack.includes(canary), `${context}: canary on a log line`).toBe(
      false,
    );
  }
}

/**
 * `token=…` of the first link in a captured mail. Better Auth 1.7.28
 * tokens are JWTs — three dot-separated segments whose payload embeds the
 * email and user id, which is exactly why one must never reach a log line.
 */
function tokenFromMail(mail: SentMail | undefined): string {
  const match = /token=([A-Za-z0-9_.-]+)/.exec(mail?.text ?? "");
  if (!match) {
    throw new Error("captured mail carries no token link");
  }
  return decodeURIComponent(match[1] as string);
}

/** The worker's environment minus the runner's own Node options. */
function childEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...overrides };
  delete env.NODE_OPTIONS;
  return env;
}

function signPayload(payload: string, timestamp: number): string {
  const v1 = createHmac("sha256", WEBHOOK_SECRET)
    .update(`${timestamp}.${payload}`)
    .digest("hex");
  return `t=${timestamp},v1=${v1}`;
}

function subscriptionObject(status: string) {
  return {
    id: STRIPE_SUBSCRIPTION,
    customer: STRIPE_CUSTOMER,
    status,
    cancel_at_period_end: false,
    // Payload canaries: none of this may reach a log line.
    customer_email: PAYLOAD_EMAIL,
    default_payment_method: {
      card: { number: CARD_NUMBER, last4: "4242" },
    },
    items: {
      data: [
        {
          current_period_end: Math.floor((Date.now() + 86_400_000) / 1000),
          price: { id: "price_test_monthly_sgd5" },
        },
      ],
    },
  };
}

function unwrap<T>(
  envelope: { ok: true; data: T } | { ok: false; error: unknown },
): T {
  if (!envelope.ok) {
    throw new Error(`seed step failed: ${JSON.stringify(envelope.error)}`);
  }
  return envelope.data;
}

function config(label: string): Record<string, unknown> {
  return {
    version: 1,
    mainLanguage: "English",
    subLanguage: "中文",
    daysPerPage: 1,
    items: [{ label, translation: null, icon: "Baby" }],
  };
}

/**
 * The failure message of a webhook delivery that did not answer 200: the
 * endpoint's own stable reason, and what it answered — a 503 is either the
 * readiness gate (`surface_not_ready`) or a failed processing
 * (`transient_failure`), and the two have different causes.
 */
function deliveryFailure(answer: string): string {
  return JSON.stringify({
    logged: events("billing.webhook_failed").at(-1) ?? null,
    answer,
  });
}

/** One delivery to the webhook endpoint core, signed unless asked otherwise. */
async function deliverWebhook(
  id: string,
  type: string,
  object: unknown,
  signed = true,
) {
  const { handleStripeWebhookRequest } =
    await import("../../src/server/handlers/stripe-webhook");
  const rawBody = JSON.stringify({ id, type, data: { object } });
  const headers = new Headers({ "content-type": "application/json" });
  if (signed) {
    headers.set(
      "stripe-signature",
      signPayload(rawBody, Math.floor(Date.now() / 1000)),
    );
  }
  const response = await handleStripeWebhookRequest({
    method: "POST",
    headers,
    rawBody,
  });
  return {
    response,
    body: (await response.json()) as Record<string, unknown>,
  };
}

/**
 * Delivers until the answer is not the retryable 5xx (bounded).
 *
 * tests/integration/billing.test.ts runs in parallel on the same database
 * and, for its own failure test, briefly installs a trigger that makes
 * EVERY insert into `stripe_event` raise. A delivery that lands in that
 * window fails in processing — the case the endpoint answers 5xx for, so
 * that Stripe retries — so it is retried the same way here. A real
 * processing defect still fails the test: the attempts exhaust and the
 * last answer is returned.
 */
async function deliverUntilProcessed(
  id: string,
  type: string,
  object: unknown,
) {
  let result = await deliverWebhook(id, type, object);
  for (
    let attempt = 1;
    result.response.status === 503 && attempt < 30;
    attempt += 1
  ) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    result = await deliverWebhook(id, type, object);
  }
  return result;
}

/**
 * The precondition of every delivery below that has to PROCESS: readiness is
 * ok. Stated rather than assumed, so that an unmet precondition fails here,
 * at its own line, instead of as a confusing difference further on (the
 * endpoints answer 503, `surface_not_ready`, while any check fails).
 * Evaluating readiness writes no event of its own.
 */
async function awaitReadiness(): Promise<void> {
  const { getDigitalReadiness } = await import("../../src/server/readiness");
  const deadline = Date.now() + 15_000;
  for (;;) {
    const readiness = await getDigitalReadiness();
    if (readiness.ready) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `readiness never became ok: ${JSON.stringify(
          readiness.checks.map((check) => [check.name, check.status]),
        )}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

describeDb("log capture with representative events (#33)", () => {
  let pool: Pool;
  let userId = "";
  let sessionCookie = "";
  let resetToken = "";

  /**
   * How many rows an account still owns, per table. `entryLogId` is the one
   * day log whose entries are counted.
   */
  async function ownedRowCounts(
    ownerId: string,
    entryLogId: string,
  ): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    for (const [table, column] of [
      ["user", "id"],
      ["session", "userId"],
      ["child_profile", "user_id"],
      ["sheet_template", "user_id"],
      ["day_log", "user_id"],
      ["subscription", "user_id"],
    ] as const) {
      const result = await pool.query(
        `SELECT count(*)::int AS n FROM "${table}" WHERE "${column}" = $1`,
        [ownerId],
      );
      counts[table] = result.rows[0].n as number;
    }
    const entries = await pool.query(
      'SELECT count(*)::int AS n FROM "care_entry" WHERE "day_log_id" = $1',
      [entryLogId],
    );
    counts.care_entry = entries.rows[0].n as number;
    return counts;
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DATABASE_URL });
    log.length = 0;
    setLogSink((line) => {
      log.push(line);
    });
  });

  afterAll(async () => {
    resetLogSink();
    CONSOLE_LEVELS.forEach((level, index) => {
      console[level] = originalConsole[index] as never;
    });
    globalThis.fetch = originalFetch;
    const { getDatabasePool } = await import("../../src/server/db/pool");
    await pool.end();
    await getDatabasePool()
      .end()
      .catch(() => {});
  });

  it("sign-up counts `auth.signup` once and `auth.verification_sent` once — no email, password or token", async () => {
    const { getAuthInstance } = await import("../../src/server/auth/instance");
    await getAuthInstance().api.signUpEmail({
      body: { email: EMAIL, password: PASSWORD, name: "" },
      returnHeaders: true,
    });
    // The mail exists (so the token exists) — and nothing of it is logged.
    expect(sentMails).toHaveLength(1);
    const token = tokenFromMail(sentMails[0]);
    expect(String(sentMails[0]?.to)).toBe(EMAIL);
    canaries.push(token);

    expect(events("auth.signup")).toHaveLength(1);
    expect(events("auth.signup")[0]).toMatchObject({
      level: "info",
      request_id: null,
      mode: "cloud",
    });
    expect(events("auth.verification_sent")).toHaveLength(1);
    expectNoCanaries("sign-up");
  });

  it("a not-yet-subscribed account is denied care access — one `entitlement.denied`, no user reference", async () => {
    const { getAuthInstance } = await import("../../src/server/auth/instance");
    const token = tokenFromMail(sentMails[0]);
    const verified = await getAuthInstance().api.verifyEmail({
      query: { token },
      returnHeaders: true,
    });
    canaries.push(token);
    const cookies = verified.headers.getSetCookie();
    for (const cookie of cookies) {
      // The whole cookie value (session token + signature) is a canary.
      canaries.push(cookie.split(";")[0] as string);
    }
    sessionCookie = cookies
      .map((cookie) => cookie.split(";")[0] ?? "")
      .join("; ");
    const rows = await pool.query(
      'SELECT "id" FROM "user" WHERE "email" = $1',
      [EMAIL],
    );
    userId = rows.rows[0].id as string;
    canaries.push(userId);

    const { requireCareAccess, requireSettingsAccess } =
      await import("../../src/server/billing/entitlement");
    expect(await requireCareAccess(userId)).toMatchObject({
      ok: false,
      error: { code: "PAYMENT_REQUIRED" },
    });
    // Settings stay reachable for billing-only onboarding: no denial event.
    expect(await requireSettingsAccess(userId)).toBeNull();

    const denials = events("entitlement.denied");
    expect(denials).toHaveLength(1);
    expect(denials[0]).toMatchObject({
      level: "warn",
      surface: "care",
      access: "billing_only",
      request_id: null,
    });
    // The record is exactly the base keys plus the two labels.
    expect(Object.keys(denials[0] as object).sort()).toEqual(
      [
        "access",
        "duration_ms",
        "event",
        "level",
        "method",
        "mode",
        "request_id",
        "route_template",
        "status",
        "surface",
        "timestamp",
      ].sort(),
    );
    expectNoCanaries("entitlement denial");
  });

  it("the webhook endpoint logs event id, type and outcome only", async () => {
    await awaitReadiness();

    // The mirror row a Checkout would have left for this account.
    await pool.query(
      `INSERT INTO "subscription"
        ("user_id", "stripe_customer_id", "stripe_subscription_id", "price_id", "status",
         "current_period_end", "cancel_at_period_end", "created_at", "updated_at")
       VALUES ($1, $2, $3, 'price_test_monthly_sgd5', 'incomplete',
               now() + interval '10 days', false, now(), now())`,
      [userId, STRIPE_CUSTOMER, STRIPE_SUBSCRIPTION],
    );
    const before = events("billing.webhook_processed").length;

    // 400: unverified input — no event id/type is trusted or logged, and
    // the unverified payload's identifiers are not either.
    const unsigned = await deliverWebhook(
      `evt_unsigned_${TAG}`,
      "customer.subscription.created",
      subscriptionObject("active"),
      false,
    );
    expect(unsigned.response.status).toBe(400);
    expect(events("billing.webhook_failed").at(-1)).toMatchObject({
      level: "warn",
      reason: "invalid_signature",
    });
    expect(
      Object.keys(events("billing.webhook_failed").at(-1) as object),
    ).not.toContain("event_id");

    // 200: applied.
    const createdId = `evt_created_${randomUUID().slice(0, 8)}`;
    const created = await deliverUntilProcessed(
      createdId,
      "customer.subscription.created",
      subscriptionObject("active"),
    );
    expect(
      created.response.status,
      deliveryFailure(JSON.stringify(created.body)),
    ).toBe(200);
    const processed = events("billing.webhook_processed");
    expect(processed).toHaveLength(before + 1);
    expect(processed.at(-1)).toEqual({
      timestamp: expect.any(String),
      level: "info",
      event: "billing.webhook_processed",
      request_id: null,
      mode: "cloud",
      route_template: null,
      method: null,
      status: null,
      duration_ms: null,
      event_id: createdId,
      event_type: "customer.subscription.created",
      outcome: "applied",
    });

    // 200: a duplicate is acknowledged without reprocessing.
    const duplicate = await deliverUntilProcessed(
      createdId,
      "customer.subscription.created",
      subscriptionObject("active"),
    );
    expect(duplicate.body).toEqual({ received: true, duplicate: true });
    expect(events("billing.webhook_processed").at(-1)).toMatchObject({
      event_id: createdId,
      outcome: "duplicate",
    });

    // 200: a failed renewal payment is bookkeeping, not a webhook failure.
    const failedPayment = await deliverUntilProcessed(
      `evt_invoice_${randomUUID().slice(0, 8)}`,
      "invoice.payment_failed",
      {
        customer_email: PAYLOAD_EMAIL,
        parent: { subscription_details: { subscription: STRIPE_SUBSCRIPTION } },
        lines: {
          data: [{ period: { end: Math.floor(Date.now() / 1000) + 3600 } }],
        },
      },
    );
    expect(failedPayment.response.status).toBe(200);
    expect(events("billing.webhook_processed").at(-1)).toMatchObject({
      event_type: "invoice.payment_failed",
      outcome: "payment_failed",
    });
    expectNoCanaries("webhook 2xx/400");
  });

  it("a transient processing failure is a 5xx and one error-level `billing.webhook_failed` naming only the verified id/type", async () => {
    await awaitReadiness();
    const { handleStripeWebhookRequest } =
      await import("../../src/server/handlers/stripe-webhook");
    const id = `evt_fail_${randomUUID().slice(0, 8)}`;
    // Scoped to ONE event id so concurrent suites are unaffected.
    const fn = `obs_raise_${SHORT}`;
    await pool.query(
      `CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'injected failure (observability test)'; END; $f$;`,
    );
    await pool.query(
      `CREATE TRIGGER obs_block_${SHORT} BEFORE INSERT ON "stripe_event"
         FOR EACH ROW WHEN (NEW."id" = '${id}') EXECUTE FUNCTION ${fn}();`,
    );
    try {
      const type = "customer.subscription.updated";
      const rawBody = JSON.stringify({
        id,
        type,
        data: { object: subscriptionObject("active") },
      });
      const response = await handleStripeWebhookRequest({
        method: "POST",
        headers: new Headers({
          "content-type": "application/json",
          "stripe-signature": signPayload(
            rawBody,
            Math.floor(Date.now() / 1000),
          ),
        }),
        rawBody,
      });
      expect(response.status).toBe(503);
      const failure = events("billing.webhook_failed").at(-1);
      expect(failure).toEqual({
        timestamp: expect.any(String),
        level: "error",
        event: "billing.webhook_failed",
        request_id: null,
        mode: "cloud",
        route_template: null,
        method: null,
        status: null,
        duration_ms: null,
        reason: "transient_failure",
        event_id: id,
        event_type: type,
      });
      // The injected database error text never reaches the line either.
      expect(log.join("\n")).not.toContain("injected failure");
      expectNoCanaries("webhook transient failure");
    } finally {
      await pool.query(
        `DROP TRIGGER IF EXISTS obs_block_${SHORT} ON "stripe_event"`,
      );
      await pool.query(`DROP FUNCTION IF EXISTS ${fn}()`);
    }
  });

  it("care data exists (it is exported verbatim) and `export.created` carries none of it", async () => {
    await awaitReadiness();
    const { requireCareAccess } =
      await import("../../src/server/billing/entitlement");
    expect(await requireCareAccess(userId)).toBeNull();

    const { createChild } = await import("../../src/server/care/children");
    const { createTemplate } = await import("../../src/server/care/templates");
    const { createLog } = await import("../../src/server/care/logs");
    const { createEntry } = await import("../../src/server/care/entries");
    const childId = unwrap(await createChild(userId, NICKNAME)).id;
    const templateId = unwrap(
      await createTemplate(userId, TEMPLATE_NAME, config(ITEM_LABEL)),
    ).id;
    const logId = unwrap(
      await createLog(userId, childId, "2026-01-05", templateId),
    ).id;
    unwrap(
      await createEntry(userId, logId, {
        itemIndex: 0,
        occurredTime: "09:30",
        value: ENTRY_VALUE,
        note: ENTRY_NOTE,
        clientKey: randomUUID(),
      }),
    );
    canaries.push(childId, templateId, logId);

    const { handleExportRequest } =
      await import("../../src/server/handlers/export");
    const response = await handleExportRequest(
      "GET",
      new Headers({ cookie: sessionCookie }),
    );
    const body = await response.text();
    expect(
      response.status,
      JSON.stringify(events("export.failed").at(-1) ?? null),
    ).toBe(200);
    // Half one of the proof: the sensitive values are really there.
    for (const canary of [
      EMAIL,
      NICKNAME,
      TEMPLATE_NAME,
      ITEM_LABEL,
      ENTRY_VALUE,
      ENTRY_NOTE,
      childId,
      templateId,
      logId,
    ]) {
      expect(body).toContain(canary);
    }
    // Half two: the export event is a bare counter.
    expect(events("export.created")).toHaveLength(1);
    expect(Object.keys(events("export.created")[0] as object).sort()).toEqual(
      [
        "duration_ms",
        "event",
        "level",
        "method",
        "mode",
        "request_id",
        "route_template",
        "status",
        "timestamp",
      ].sort(),
    );
    expectNoCanaries("export");
  });

  it("locking the account is one `entitlement.denied` per refused boundary", async () => {
    await awaitReadiness();
    const id = `evt_deleted_${randomUUID().slice(0, 8)}`;
    const type = "customer.subscription.deleted";
    const deleted = await deliverUntilProcessed(
      id,
      type,
      subscriptionObject("canceled"),
    );
    expect(
      deleted.response.status,
      deliveryFailure(JSON.stringify(deleted.body)),
    ).toBe(200);
    expect(events("billing.webhook_processed").at(-1)).toMatchObject({
      outcome: "canceled_applied",
      event_id: id,
      event_type: type,
    });

    const { requireCareAccess, requireSettingsAccess, signInAllowedForEmail } =
      await import("../../src/server/billing/entitlement");
    const before = events("entitlement.denied").length;
    expect((await requireCareAccess(userId))?.ok).toBe(false);
    expect((await requireSettingsAccess(userId))?.ok).toBe(false);
    // The sign-in refusal pre-check is a boolean; its denial is logged by
    // the signIn server function, not here.
    expect(await signInAllowedForEmail(EMAIL)).toBe(false);
    expect(
      events("entitlement.denied")
        .slice(before)
        .map((record) => [record.surface, record.access]),
    ).toEqual([
      ["care", "locked"],
      ["settings", "locked"],
    ]);
    expectNoCanaries("lock");

    // The capture is done, so access returns — the other half of the
    // transition, and it clears the access-end timestamp. From here the
    // suite leaves no purge-eligible row in a database that other suites'
    // unscoped purge tests read whole
    // (tests/integration/account-retention.test.ts).
    const renewed = await deliverUntilProcessed(
      `evt_renewed_${randomUUID().slice(0, 8)}`,
      "customer.subscription.updated",
      subscriptionObject("active"),
    );
    expect(
      renewed.response.status,
      deliveryFailure(JSON.stringify(renewed.body)),
    ).toBe(200);
    expect(events("billing.webhook_processed").at(-1)).toMatchObject({
      event_type: "customer.subscription.updated",
      outcome: "applied",
    });
    expect(await requireCareAccess(userId)).toBeNull();
    expectNoCanaries("renewal");
  });

  it("the reset token is real (the reset completes with it) — and on no log line", async () => {
    const { getAuthInstance } = await import("../../src/server/auth/instance");
    await getAuthInstance().api.requestPasswordReset({
      body: { email: EMAIL },
      returnHeaders: true,
    });
    const resetMail = sentMails.at(-1);
    expect(resetMail?.subject).toContain("Reset");
    resetToken = tokenFromMail(resetMail);
    expect(resetToken.length).toBeGreaterThan(20);
    canaries.push(resetToken);

    // Completing the reset with that very token succeeds — proof the token
    // was a live credential. It also revokes every session; the new
    // password and any remaining session tokens are canaries too.
    await getAuthInstance().api.resetPassword({
      body: { newPassword: NEW_PASSWORD, token: resetToken },
      returnHeaders: true,
    });
    const sessions = await pool.query(
      'SELECT "token" FROM "session" WHERE "userId" = $1',
      [userId],
    );
    for (const row of sessions.rows) {
      canaries.push(String(row.token));
    }
    // The new credential signs in at the library level (the app-level lock
    // is enforced above the library).
    const signedIn = await getAuthInstance().api.signInEmail({
      body: { email: EMAIL, password: NEW_PASSWORD },
      returnHeaders: true,
    });
    for (const cookie of signedIn.headers.getSetCookie()) {
      canaries.push(cookie.split(";")[0] as string);
    }
    expect(signedIn.response.user.id).toBe(userId);
    expectNoCanaries("password reset");
  });

  it("the real migration command writes one `migration.completed` with the migration version and no connection detail", async () => {
    const run = promisify(execFile);
    const env = childEnv({ DATABASE_URL: TEST_DATABASE_URL as string });
    const { stdout, stderr } = await run(
      process.execPath,
      ["--experimental-strip-types", "scripts/migrate.mjs"],
      { env, cwd: process.cwd() },
    );
    const jsonLines = stdout.split("\n").filter((line) => line.startsWith("{"));
    expect(jsonLines).toHaveLength(1);
    const files = readdirSync(MIGRATIONS_DIR)
      .filter((name) => name.endsWith(".sql"))
      .sort();
    expect(JSON.parse(jsonLines[0] as string)).toMatchObject({
      level: "info",
      event: "migration.completed",
      migrations: files.length,
      latest: (files.at(-1) as string).replace(/\.sql$/, ""),
    });
    // The operator lines remain, but the connection URL is nowhere — not
    // even credential-masked.
    expect(stdout).toContain("migrate: OK");
    expect(stdout).toContain("connection URL is never logged");
    expect(`${stdout}\n${stderr}`).not.toContain("://");
    for (const canary of [
      decodeURIComponent(DB_URL.password),
      decodeURIComponent(DB_URL.username),
      DB_URL.pathname.replace(/^\//, ""),
      DB_URL.host,
    ]) {
      expect(`${stdout}\n${stderr}`).not.toContain(canary);
    }
  }, 120_000);

  it("a failing migration run writes one `migration.failed` with a stable code, never the driver text", async () => {
    const run = promisify(execFile);
    const env = childEnv({
      // Port 1 on loopback is closed: the connection is refused at once.
      DATABASE_URL: `postgres://canary-user-CANARY:canary-password-CANARY@127.0.0.1:1/canary-db-CANARY`,
    });
    const outcome = await run(
      process.execPath,
      ["--experimental-strip-types", "scripts/migrate.mjs"],
      { env, cwd: process.cwd() },
    ).then(
      () => null,
      (error: { stdout?: string; stderr?: string; code?: number }) => error,
    );
    expect(outcome?.code).toBe(1);
    const jsonLines = (outcome?.stdout ?? "")
      .split("\n")
      .filter((line) => line.startsWith("{"));
    expect(jsonLines).toHaveLength(1);
    expect(JSON.parse(jsonLines[0] as string)).toMatchObject({
      level: "error",
      event: "migration.failed",
      code: "AUTH_RUNNER_FAILED",
    });
    const streams = `${outcome?.stdout}\n${outcome?.stderr}`;
    expect(streams).not.toContain("canary-password-CANARY");
    expect(streams).not.toContain("canary-user-CANARY");
    expect(streams).not.toContain("canary-db-CANARY");
  }, 120_000);

  // -- the auth library's own log calls ----------------------------------- //
  //
  // Better Auth's default logger prints straight to the console, with raw
  // error objects attached: a failed sign-in said which check failed, and a
  // rejected mail printed the mailer's error — whose text quotes the
  // recipient address. The runtime instance routes the library's logger into
  // the structured logger instead (src/server/auth/library-log.ts). These
  // drive the real library down every path where it logs, and require that
  // nothing reaches the console and that each call is one data-free record.

  /** `[level, code]` of every `auth.library_log` written so far. */
  const libraryLog = (): Array<[unknown, unknown]> =>
    events("auth.library_log").map((record) => [record.level, record.code]);

  const BASE_KEYS = [
    "timestamp",
    "level",
    "event",
    "request_id",
    "mode",
    "route_template",
    "method",
    "status",
    "duration_ms",
  ];

  /** The library's symbolic status of a failed `auth.api.*` call. */
  const statusOf = (error: unknown): string => {
    const api = error as { status?: string; body?: { code?: string } };
    return api?.body?.code ?? api?.status ?? "none";
  };

  it("the auth library writes NOTHING to the console: an unknown email and a wrong password are the same one `auth.library_log`", async () => {
    const { getAuthInstance } = await import("../../src/server/auth/instance");
    const auth = getAuthInstance();
    const unknownEmail = `nobody.${RUN}@care-log.example`;
    canaries.push(unknownEmail);
    const before = libraryLog().length;
    const refused = async (email: string) =>
      auth.api
        .signInEmail({
          body: { email, password: "Wrong-Password-CANARY-456" },
          returnHeaders: true,
        })
        .then(
          () => "resolved",
          (error: unknown) => statusOf(error),
        );

    // The library's own texts differ ("Invalid password" / "User not
    // found"); what it writes through the forwarder does not.
    expect(await refused(EMAIL)).toBe("INVALID_EMAIL_OR_PASSWORD");
    expect(await refused(unknownEmail)).toBe("INVALID_EMAIL_OR_PASSWORD");
    expect(libraryLog().slice(before)).toEqual([
      ["warn", "sign_in_rejected"],
      ["warn", "sign_in_rejected"],
    ]);
    // A record is the base keys plus the code — there is no other key.
    expect(
      Object.keys(events("auth.library_log").at(-1) as object).sort(),
    ).toEqual([...BASE_KEYS, "code"].sort());
    expectNoBypass("failed sign-ins");
    expectNoCanaries("failed sign-ins");
  });

  it("a reset or verification mail the SMTP server rejects is one error-level `mail_send_failed` — the rejected address reaches neither the console nor the log", async () => {
    const { getAuthInstance } = await import("../../src/server/auth/instance");
    const auth = getAuthInstance();
    const secondEmail = `bob.jones.${RUN}@care-log.example`;
    const secondPassword = `Second-Password-${SHORT}`;
    canaries.push(secondEmail, secondPassword);
    const beforeLibrary = libraryLog().length;
    const beforeSent = events("auth.verification_sent").length;
    const beforeSignup = events("auth.signup").length;

    mailRejection = true;
    try {
      // Both resolve: the library reports the failure and carries on.
      await auth.api.requestPasswordReset({
        body: { email: EMAIL },
        returnHeaders: true,
      });
      await auth.api.signUpEmail({
        body: { email: secondEmail, password: secondPassword, name: "" },
        returnHeaders: true,
      });
    } finally {
      mailRejection = false;
    }

    expect(libraryLog().slice(beforeLibrary)).toEqual([
      ["error", "mail_send_failed"],
      ["error", "mail_send_failed"],
    ]);
    // The account exists; no `verification_sent` claims a mail that did not
    // go out.
    expect(events("auth.signup")).toHaveLength(beforeSignup + 1);
    expect(events("auth.verification_sent")).toHaveLength(beforeSent);
    // Neither the mailer's text nor any address is on a line.
    expect(log.join("\n")).not.toContain("recipients were rejected");
    expectNoBypass("rejected mail");
    expectNoCanaries("rejected mail");
  });

  it("the library's remaining paths stay data-free: an unknown reset address is `other`, a bad token and a sign-out-all write nothing", async () => {
    const { getAuthInstance } = await import("../../src/server/auth/instance");
    const auth = getAuthInstance();
    const before = libraryLog().length;

    // Deliberately silent to the client; one `other` line to the operator.
    await auth.api.requestPasswordReset({
      body: { email: `nobody.${RUN}@care-log.example` },
      returnHeaders: true,
    });
    expect(libraryLog().slice(before)).toEqual([["warn", "other"]]);

    await expect(
      auth.api.verifyEmail({ query: { token: "not-a-real-token" } }),
    ).rejects.toThrow();
    const fresh = await auth.api.signInEmail({
      body: { email: EMAIL, password: NEW_PASSWORD },
      returnHeaders: true,
    });
    const freshCookie = fresh.headers
      .getSetCookie()
      .map((cookie) => cookie.split(";")[0] ?? "")
      .join("; ");
    canaries.push(freshCookie);
    await auth.api.revokeSessions({
      headers: new Headers({ cookie: freshCookie }),
    });
    expect(libraryLog().slice(before)).toEqual([["warn", "other"]]);
    expectNoBypass("remaining library paths");
    expectNoCanaries("remaining library paths");
  });

  // NOT provable here: the library's boot-time weak-secret warning. Better
  // Auth skips its secret validation entirely under NODE_ENV=test, so a
  // Vitest worker can never reach it. Its fold to `auth.library_log` /
  // `config_warning` is pinned by tests/unit/auth-library-log.test.ts and
  // exercised in production mode by scripts/smoke/observability.mjs.

  // -- account deletion (#31 flow; the `account.deleted` counter) --------- //
  //
  // A PAYING account deleting itself — the realistic case: the live
  // subscription is cancelled at Stripe FIRST (the seam below stands in and
  // receives the subscription id, a canary), then every row goes in one
  // transaction. It is a second account, created here with care data and
  // never locked: a locked account is refused deletion (FR-11) by the server
  // function in front of the orchestrator, and it is also what the retention
  // purge selects.
  //
  // The retention purge, #31's other deletion flow, is not driven here: a
  // real batch is unscoped and would delete the accounts the parallel
  // tests/integration/account-retention.test.ts is using. It writes no
  // `account.deleted` line at all — its deletions are the count in its own
  // command record — which tests/unit/observability-emitters.test.ts pins.

  it("a paying account deleting itself is exactly one `account.deleted` line — nothing about the account is on any", async () => {
    const { deleteOwnedAccount } =
      await import("../../src/server/auth/account-delete");
    const { requireCareAccess } =
      await import("../../src/server/billing/entitlement");
    const { createChild } = await import("../../src/server/care/children");
    const { createTemplate } = await import("../../src/server/care/templates");
    const { createLog } = await import("../../src/server/care/logs");
    const { createEntry } = await import("../../src/server/care/entries");
    await awaitReadiness();

    // The account: a user row, a LIVE subscription, and care data.
    const payerId = randomUUID();
    const payerEmail = `payer.${RUN}@care-log.example`;
    const payerSubscription = `sub_payer${SHORT}`;
    await pool.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified")
       VALUES ($1, '', $2, true)`,
      [payerId, payerEmail],
    );
    await pool.query(
      `INSERT INTO "subscription"
        ("user_id", "stripe_customer_id", "stripe_subscription_id", "price_id", "status",
         "current_period_end", "cancel_at_period_end", "created_at", "updated_at")
       VALUES ($1, $2, $3, 'price_test_monthly_sgd5', 'active',
               now() + interval '10 days', false, now(), now())`,
      [payerId, `cus_payer${SHORT}`, payerSubscription],
    );
    const payerChild = unwrap(await createChild(payerId, NICKNAME)).id;
    const payerTemplate = unwrap(
      await createTemplate(payerId, TEMPLATE_NAME, config(ITEM_LABEL)),
    ).id;
    const payerLog = unwrap(
      await createLog(payerId, payerChild, "2026-01-06", payerTemplate),
    ).id;
    unwrap(
      await createEntry(payerId, payerLog, {
        itemIndex: 0,
        occurredTime: "10:30",
        value: ENTRY_VALUE,
        note: ENTRY_NOTE,
        clientKey: randomUUID(),
      }),
    );
    canaries.push(
      payerId,
      payerEmail,
      payerSubscription,
      payerChild,
      payerTemplate,
      payerLog,
    );
    // It really is a paying account: care access is granted.
    expect(await requireCareAccess(payerId)).toBeNull();

    const owned = () => ownedRowCounts(payerId, payerLog);
    const intact = {
      user: 1,
      child_profile: 1,
      sheet_template: 1,
      day_log: 1,
      subscription: 1,
      care_entry: 1,
    };
    const gone = {
      user: 0,
      session: 0,
      child_profile: 0,
      sheet_template: 0,
      day_log: 0,
      subscription: 0,
      care_entry: 0,
    };
    const before = events("account.deleted").length;
    let stripeCalls = 0;
    const attempt = (input: { sessionCreatedAt: Date; confirm: string }) =>
      deleteOwnedAccount({
        userId: payerId,
        pool,
        cancelSubscription: async (subscriptionId: string) => {
          stripeCalls += 1;
          canaries.push(subscriptionId);
        },
        ...input,
      });

    // Refused twice — a stale session, then a wrong phrase: nothing is
    // written, Stripe is not called, and every row is still there.
    expect(
      (
        await attempt({
          sessionCreatedAt: new Date(Date.now() - 3_600_000),
          confirm: "DELETE",
        })
      ).ok,
    ).toBe(false);
    expect(
      (
        await attempt({
          sessionCreatedAt: new Date(Date.now() - 60_000),
          confirm: "delete",
        })
      ).ok,
    ).toBe(false);
    expect(events("account.deleted")).toHaveLength(before);
    expect(stripeCalls).toBe(0);
    expect(await owned()).toMatchObject(intact);

    // Deleted. The subscription was cancelled first, then the rows went,
    // and the log gained one line — the bare record, the name being the
    // whole event.
    const result = await attempt({
      sessionCreatedAt: new Date(Date.now() - 60_000),
      confirm: "DELETE",
    });
    expect(
      result,
      JSON.stringify(events("account.deleted").slice(before)),
    ).toEqual({ ok: true, data: { deleted: true } });
    expect(stripeCalls).toBe(1);
    expect(await owned()).toEqual(gone);
    expect(events("account.deleted").slice(before)).toEqual([
      {
        timestamp: expect.any(String),
        level: "info",
        event: "account.deleted",
        request_id: null,
        mode: "cloud",
        route_template: null,
        method: null,
        status: null,
        duration_ms: null,
      },
    ]);
    // No console call (a line written by hand around the logger would be
    // one), no outbound request, and no canary — the address, the nickname,
    // the note and the subscription id the seam received are all canaries.
    expectNoBypass("account deletion");
    expectNoCanaries("account deletion");
  });

  it("the whole captured log is JSON records with the SPEC field set — and contains no canary at all", () => {
    expect(log.length).toBeGreaterThan(8);
    const baseKeys = [
      "timestamp",
      "level",
      "event",
      "request_id",
      "mode",
      "route_template",
      "method",
      "status",
      "duration_ms",
    ];
    for (const line of log) {
      expect(line).not.toContain("\n");
      const record = JSON.parse(line) as Record<string, unknown>;
      expect(Object.keys(record).slice(0, baseKeys.length)).toEqual(baseKeys);
      expect(record.level).toBeOneOf(["info", "warn", "error"]);
    }
    const names = new Set(parsed().map((record) => record.event));
    expect(names).toEqual(
      new Set([
        "auth.signup",
        "auth.verification_sent",
        "entitlement.denied",
        "billing.webhook_processed",
        "billing.webhook_failed",
        "export.created",
        "account.deleted",
        "auth.library_log",
        // #29's boot line, now a structured event (written when the billing
        // clock module first loads, inside this suite's capture).
        "billing_clock.wall_clock",
      ]),
    );
    expect(events("billing_clock.wall_clock")).toHaveLength(1);
    expectNoCanaries("final sweep");
    // Nothing went around the logger for the whole suite: no console call
    // by application code or by the auth library, and no outbound request.
    expectNoBypass("final sweep");
  });
});

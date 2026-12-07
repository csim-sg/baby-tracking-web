// Entitlement and payload validation at every care server-function boundary
// (issue #35; AC-02 authz/validation, AC-04 isolation, TR-12/TR-13;
// FR-27/FR-33 as composed by #29). Skipped unless TEST_DATABASE_URL points at
// a disposable PostgreSQL 16 with the migrated schema.
//
// A hermetic CLOUD launch-enabled instance (dead local Stripe endpoint, no
// network) runs each children/templates/logs/entries server function inside
// the framework request context with a valid session and a same-origin
// request:
// - a never-subscribed account (billing-only onboarding) is answered
//   PAYMENT_REQUIRED and nothing is written;
// - a locked account whose access ended is answered FORBIDDEN even for ids it
//   owns, and its stored rows are neither returned nor changed;
// - an account whose access returned has its stale retention anchor cleared;
// - for an entitled account, malformed logs/entries payloads are rejected at
//   the boundary before any write.
// The uncompiled server-function factory and the request-context runner
// mirror tests/integration/security-isolation.test.ts.
import { createHmac, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { setLogSink } from "../../src/server/observability/logger";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const describeDb = TEST_DATABASE_URL ? describe : describe.skip;

setLogSink(() => {});

const APP_ORIGIN = "https://127.0.0.1:4173";
process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.AUTH_SECRET =
  "integration-test-secret-not-a-real-secret-0123456789";
process.env.APP_URL = APP_ORIGIN;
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
delete process.env.TRUST_PROXY_HOPS;

vi.mock("@tanstack/react-start", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-start")>();
  type Handler = (ctx: { data: unknown; method: string }) => unknown;
  interface Stub {
    validator: (validator: (data: unknown) => unknown) => Stub;
    handler: (
      handler: Handler,
    ) => (input?: { data?: unknown }) => Promise<unknown>;
  }
  const createServerFn = (
    options: { method?: string; validator?: (data: unknown) => unknown } = {},
  ): Stub => ({
    validator: (validator) => createServerFn({ ...options, validator }),
    handler: (handler) => {
      const method = options.method ?? "GET";
      return async (input?: { data?: unknown }) =>
        handler({
          data: options.validator
            ? await options.validator(input?.data)
            : input?.data,
          method,
        });
    },
  });
  return { ...actual, createServerFn };
});

const children = await import("../../src/server/care/children-fns");
const templates = await import("../../src/server/care/templates-fns");
const logs = await import("../../src/server/care/logs-fns");
const entries = await import("../../src/server/care/entries-fns");
const { DEFAULT_TEMPLATE_CONFIG } =
  await import("../../src/domain/sheet-config");
await import("../../src/server/db/register-database-check");
await import("../../src/server/auth/register-checks");
await import("../../src/server/billing/register-checks");

type AsyncLocal<T> = {
  run<U>(store: T, callback: () => Promise<U>): Promise<U>;
};
type Envelope =
  { ok: true; data: unknown } | { ok: false; error: { code: string } };

function requestStorage<T>(key: string): AsyncLocal<T> {
  const storage = (
    globalThis as unknown as Record<symbol, AsyncLocal<T> | undefined>
  )[Symbol.for(key)];
  if (!storage)
    throw new Error(
      `TanStack Start request storage "${key}" is not initialised`,
    );
  return storage;
}

/**
 * Runs one server-function call inside the framework's request context.
 * `cookie: null` runs it in a context that carries no request at all.
 */
async function call(
  cookie: string | null,
  method: "GET" | "POST",
  run: () => Promise<unknown>,
): Promise<Envelope> {
  const url = `${APP_ORIGIN}/_serverFn/${randomUUID()}`;
  const request =
    cookie === null
      ? undefined
      : new Request(url, {
          method,
          headers: new Headers({
            cookie,
            origin: APP_ORIGIN,
            "content-type": "application/json",
          }),
        });
  const startStorage = requestStorage<{ startOptions: Record<string, never> }>(
    "tanstack-start:start-storage-context",
  );
  const eventStorage = requestStorage<{
    request: Request | undefined;
    requestUrl: URL;
  }>("tanstack-start:event-storage");
  return startStorage.run({ startOptions: {} }, () =>
    eventStorage.run(
      { request, requestUrl: new URL(url) },
      async () => (await run()) as Envelope,
    ),
  );
}

function code(result: Envelope): string | null {
  return result.ok ? null : result.error.code;
}

function data<T>(result: Envelope): T {
  if (!result.ok)
    throw new Error(`expected data, got ${JSON.stringify(result)}`);
  return result.data as T;
}

let pool: Pool;

async function insertAccount(
  label: string,
): Promise<{ id: string; cookie: string }> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, true, now(), now())`,
    [id, label, `${label}.${randomUUID()}@entitlement.test.example`],
  );
  const token = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
  await pool.query(
    `INSERT INTO "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId")
     VALUES ($1, now() + interval '30 days', $2, now(), now(), $3)`,
    [randomUUID(), token, id],
  );
  const signature = createHmac("sha256", process.env.AUTH_SECRET as string)
    .update(token)
    .digest("base64");
  return {
    id,
    cookie: `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${signature}`)}`,
  };
}

/** Every care row the account owns, as stored (ground truth). */
async function ownedRows(userId: string): Promise<unknown[]> {
  const { rows } = await pool.query(
    `SELECT 'child' AS kind, c.id::text, c.nickname AS v, c.updated_at FROM child_profile c WHERE c.user_id = $1
     UNION ALL SELECT 'template', t.id::text, t.name, t.updated_at FROM sheet_template t WHERE t.user_id = $1
     UNION ALL SELECT 'log', l.id::text, l.log_date::text, l.updated_at FROM day_log l WHERE l.user_id = $1
     UNION ALL SELECT 'entry', e.id::text, e.value, e.updated_at FROM care_entry e
       JOIN day_log l ON l.id = e.day_log_id WHERE l.user_id = $1
     ORDER BY 1, 2`,
    [userId],
  );
  return rows;
}

type Ids = {
  child: string;
  template: string;
  log: string;
  entry: string;
  entryUpdatedAt: string;
};

/** One call per care server function, with well-formed payloads. */
function everyCareOperation(
  ids: Ids,
): Array<[string, "GET" | "POST", () => Promise<unknown>]> {
  return [
    ["children.list", "GET", () => children.listChildrenFn()],
    [
      "children.create",
      "POST",
      () => children.createChildFn({ data: { nickname: "Robin" } }),
    ],
    [
      "children.update",
      "POST",
      () =>
        children.updateChildFn({ data: { id: ids.child, nickname: "Robin" } }),
    ],
    [
      "children.delete",
      "POST",
      () =>
        children.deleteChildFn({ data: { id: ids.child, confirm: "Robin" } }),
    ],
    ["templates.list", "GET", () => templates.listTemplatesFn()],
    [
      "templates.get",
      "GET",
      () => templates.getTemplateFn({ data: { id: ids.template } }),
    ],
    [
      "templates.create",
      "POST",
      () =>
        templates.createTemplateFn({
          data: { name: "Night", config: DEFAULT_TEMPLATE_CONFIG },
        }),
    ],
    [
      "templates.update",
      "POST",
      () =>
        templates.updateTemplateFn({
          data: {
            id: ids.template,
            name: "Night",
            config: DEFAULT_TEMPLATE_CONFIG,
          },
        }),
    ],
    [
      "templates.delete",
      "POST",
      () => templates.deleteTemplateFn({ data: { id: ids.template } }),
    ],
    [
      "logs.list",
      "GET",
      () => logs.listLogsFn({ data: { childId: ids.child } }),
    ],
    ["logs.get", "GET", () => logs.getLogFn({ data: { id: ids.log } })],
    [
      "logs.create",
      "POST",
      () =>
        logs.createLogFn({
          data: {
            childId: ids.child,
            date: "2026-12-02",
            templateId: ids.template,
          },
        }),
    ],
    [
      "logs.delete",
      "POST",
      () => logs.deleteLogFn({ data: { id: ids.log, confirm: true } }),
    ],
    [
      "entries.create",
      "POST",
      () =>
        entries.createEntryFn({
          data: {
            dayLogId: ids.log,
            itemIndex: 0,
            occurredTime: "08:30",
            value: "120ml",
            note: null,
            clientKey: randomUUID(),
          },
        }),
    ],
    [
      "entries.update",
      "POST",
      () =>
        entries.updateEntryFn({
          data: {
            id: ids.entry,
            updatedAt: ids.entryUpdatedAt,
            value: "150ml",
          },
        }),
    ],
    [
      "entries.delete",
      "POST",
      () => entries.deleteEntryFn({ data: { id: ids.entry } }),
    ],
  ];
}

describeDb("care server-function boundary (#35)", () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DATABASE_URL });
  });

  afterAll(async () => {
    const { getDatabasePool } = await import("../../src/server/db/pool");
    await pool.end();
    await getDatabasePool()
      .end()
      .catch(() => {});
  });

  describe("accounts without care entitlement are refused at every operation", () => {
    it("billing-only onboarding: every operation is PAYMENT_REQUIRED and writes nothing", async () => {
      const account = await insertAccount("onboarding");
      const unknown: Ids = {
        child: randomUUID(),
        template: randomUUID(),
        log: randomUUID(),
        entry: randomUUID(),
        entryUpdatedAt: new Date().toISOString(),
      };
      const operations = everyCareOperation(unknown);
      expect(operations).toHaveLength(16);
      for (const [name, method, run] of operations) {
        const result = await call(account.cookie, method, run);
        expect(result.ok === false && result.error.code, name).toBe(
          "PAYMENT_REQUIRED",
        );
      }
      expect(await ownedRows(account.id)).toEqual([]);
    });

    it("locked after access ended: owned ids are FORBIDDEN on every operation and the rows stay intact", async () => {
      const account = await insertAccount("locked");
      await pool.query(
        `INSERT INTO subscription (user_id, stripe_customer_id, stripe_subscription_id, price_id, status,
                                 current_period_end, access_end_at, updated_at)
       VALUES ($1, $2, $3, 'price_test_monthly_sgd5', 'canceled', now() - interval '3 days',
               now() - interval '3 days', now())`,
        [
          account.id,
          `cus_locked_${randomUUID().slice(0, 8)}`,
          `sub_locked_${randomUUID().slice(0, 8)}`,
        ],
      );
      const child = (
        await pool.query(
          `INSERT INTO child_profile (user_id, nickname) VALUES ($1, 'Robin') RETURNING id`,
          [account.id],
        )
      ).rows[0].id as string;
      const template = (
        await pool.query(
          `INSERT INTO sheet_template (user_id, name, config) VALUES ($1, 'Day', $2) RETURNING id`,
          [account.id, JSON.stringify(DEFAULT_TEMPLATE_CONFIG)],
        )
      ).rows[0].id as string;
      const log = (
        await pool.query(
          `INSERT INTO day_log (user_id, child_id, log_date, template_id, config_snapshot)
         VALUES ($1, $2, '2026-12-01', $3, $4) RETURNING id`,
          [
            account.id,
            child,
            template,
            JSON.stringify(DEFAULT_TEMPLATE_CONFIG),
          ],
        )
      ).rows[0].id as string;
      const entry = (
        await pool.query(
          `INSERT INTO care_entry (day_log_id, item_index, item_label, occurred_time, value, client_key)
         VALUES ($1, 0, 'Diaper', '07:15', 'wet', $2) RETURNING id, updated_at`,
          [log, randomUUID()],
        )
      ).rows[0] as { id: string; updated_at: Date };
      const before = await ownedRows(account.id);
      expect(before).toHaveLength(4);

      const operations = everyCareOperation({
        child,
        template,
        log,
        entry: entry.id,
        entryUpdatedAt: entry.updated_at.toISOString(),
      });
      for (const [name, method, run] of operations) {
        const result = await call(account.cookie, method, run);
        expect(result.ok === false && result.error.code, name).toBe(
          "FORBIDDEN",
        );
        expect(JSON.stringify(result), name).not.toMatch(/Robin|wet|Diaper/);
      }
      expect(await ownedRows(account.id)).toEqual(before);
    });

    it("returned access clears the stale retention anchor that #31's purge reads", async () => {
      const account = await insertAccount("returned");
      await pool.query(
        `INSERT INTO subscription (user_id, stripe_customer_id, stripe_subscription_id, price_id, status,
                                   current_period_end, access_end_at, updated_at)
         VALUES ($1, $2, $3, 'price_test_monthly_sgd5', 'active', now() + interval '20 days',
                 now() - interval '40 days', now())`,
        [
          account.id,
          `cus_back_${randomUUID().slice(0, 8)}`,
          `sub_back_${randomUUID().slice(0, 8)}`,
        ],
      );
      const result = await call(account.cookie, "GET", () =>
        children.listChildrenFn(),
      );
      expect(data<unknown[]>(result)).toEqual([]);
      const { rows } = await pool.query(
        `SELECT access_end_at FROM subscription WHERE user_id = $1`,
        [account.id],
      );
      expect(rows[0].access_end_at).toBeNull();
    });

    it("a context without a request has no session: list reads are UNAUTHENTICATED", async () => {
      for (const run of [
        () => children.listChildrenFn(),
        () => templates.listTemplatesFn(),
        () => logs.listLogsFn({ data: {} }),
      ]) {
        expect(code(await call(null, "GET", run))).toBe("UNAUTHENTICATED");
      }
    });
  });

  describe("payload validation for an entitled account", () => {
    let cookie: string;
    let child: string;
    let log: string;
    let entry: { id: string; updatedAtToken: string };

    beforeAll(async () => {
      const account = await insertAccount("entitled");
      cookie = account.cookie;
      await pool.query(
        `INSERT INTO subscription (user_id, stripe_customer_id, stripe_subscription_id, price_id, status,
                                 current_period_end, updated_at)
       VALUES ($1, $2, $3, 'price_test_monthly_sgd5', 'active', now() + interval '20 days', now())`,
        [
          account.id,
          `cus_full_${randomUUID().slice(0, 8)}`,
          `sub_full_${randomUUID().slice(0, 8)}`,
        ],
      );
      child = data<{ id: string }>(
        await call(cookie, "POST", () =>
          children.createChildFn({ data: { nickname: "Robin" } }),
        ),
      ).id;
      const template = data<{ id: string }>(
        await call(cookie, "POST", () =>
          templates.createTemplateFn({
            data: { name: "Day", config: DEFAULT_TEMPLATE_CONFIG },
          }),
        ),
      ).id;
      log = data<{ id: string }>(
        await call(cookie, "POST", () =>
          logs.createLogFn({
            data: { childId: child, date: "2026-12-01", templateId: template },
          }),
        ),
      ).id;
      entry = data<{ id: string; updatedAtToken: string }>(
        await call(cookie, "POST", () =>
          entries.createEntryFn({
            data: {
              dayLogId: log,
              itemIndex: 0,
              occurredTime: "07:15",
              value: "wet",
              note: null,
              clientKey: randomUUID(),
            },
          }),
        ),
      );
    });

    it("logs.list: unknown keys, a malformed cursor and a malformed child filter are VALIDATION; a real cursor pages", async () => {
      const { encodeHistoryCursor } =
        await import("../../src/domain/care-values");
      const list = (payload: Record<string, unknown>) =>
        call(cookie, "GET", () => logs.listLogsFn({ data: payload }));
      expect(code(await list({ sneaky: 1 }))).toBe("VALIDATION");
      expect(code(await list({ cursor: "garbage" }))).toBe("VALIDATION");
      expect(code(await list({ childId: "not-a-uuid" }))).toBe("VALIDATION");
      const cursor = encodeHistoryCursor({
        date: "2027-01-01",
        id: randomUUID(),
      });
      expect(code(await list({ cursor, childId: child }))).toBeNull();
    });

    it("logs.get: by child and date, with malformed child, malformed date and missing selector", async () => {
      const get = (payload: Record<string, unknown>) =>
        call(cookie, "GET", () => logs.getLogFn({ data: payload }));
      expect(
        data<{ id: string }>(await get({ childId: child, date: "2026-12-01" }))
          .id,
      ).toBe(log);
      expect(code(await get({ childId: "nope", date: "2026-12-01" }))).toBe(
        "NOT_FOUND",
      );
      expect(code(await get({ childId: child, date: "2026-02-30" }))).toBe(
        "VALIDATION",
      );
      expect(code(await get({ childId: child }))).toBe("VALIDATION");
    });

    it("logs.delete without an explicit confirmation is VALIDATION and deletes nothing", async () => {
      const result = await call(cookie, "POST", () =>
        logs.deleteLogFn({ data: { id: log, confirm: false } }),
      );
      expect(code(result)).toBe("VALIDATION");
      expect(
        code(
          await call(cookie, "GET", () => logs.getLogFn({ data: { id: log } })),
        ),
      ).toBeNull();
    });

    it("entries.create rejects a bad client key, item index and time before any write", async () => {
      const create = (patch: Record<string, unknown>) =>
        call(cookie, "POST", () =>
          entries.createEntryFn({
            data: {
              dayLogId: log,
              itemIndex: 1,
              occurredTime: "09:00",
              value: null,
              note: null,
              clientKey: randomUUID(),
              ...patch,
            },
          }),
        );
      expect(code(await create({ clientKey: "not-a-uuid" }))).toBe(
        "VALIDATION",
      );
      for (const itemIndex of ["0", 1.5, -1]) {
        expect(code(await create({ itemIndex })), String(itemIndex)).toBe(
          "VALIDATION",
        );
      }
      expect(code(await create({ occurredTime: "25:00" }))).toBe("VALIDATION");
      const { rows } = await pool.query(
        `SELECT count(*)::int AS n FROM care_entry WHERE day_log_id = $1`,
        [log],
      );
      expect(rows[0].n).toBe(1);
    });

    it("entries.update validates each provided field and applies a valid partial patch", async () => {
      const update = (patch: Record<string, unknown>) =>
        call(cookie, "POST", () =>
          entries.updateEntryFn({
            data: { id: entry.id, updatedAt: entry.updatedAtToken, ...patch },
          }),
        );
      expect(code(await update({ occurredTime: "7am" }))).toBe("VALIDATION");
      expect(code(await update({ value: "v".repeat(65) }))).toBe("VALIDATION");
      expect(code(await update({ note: "n".repeat(501) }))).toBe("VALIDATION");
      for (const itemIndex of ["0", 1.5, -1]) {
        expect(code(await update({ itemIndex })), String(itemIndex)).toBe(
          "VALIDATION",
        );
      }
      const updated = data<{
        occurredTime: string;
        note: string;
        itemIndex: number;
        value: string;
      }>(
        await update({
          occurredTime: "07:45",
          note: "after nap",
          itemIndex: 0,
        }),
      );
      expect(updated).toMatchObject({
        occurredTime: "07:45",
        note: "after nap",
        itemIndex: 0,
        value: "wet",
      });
    });
  });
});

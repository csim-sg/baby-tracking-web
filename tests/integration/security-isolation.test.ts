// Integration security suite (issue #34 — T17 security and error-handling
// hardening; AC-04/AC-11/AC-16; TR-12/TR-13; SPEC §Error Handling).
//
// What runs here is the REAL code behind every digital server function:
// the guards (readiness gate, same-origin, declared body bound), the
// PostgreSQL-backed rate limiter, entitlement composition, the care
// services and the error boundary — against a real PostgreSQL 16, inside
// the request context the framework provides at runtime. Skipped unless
// TEST_DATABASE_URL points at a disposable PostgreSQL 16 with the
// migrated schema.
//
// What deliberately does NOT run here: the framework's RPC plumbing. This
// runner loads server functions uncompiled (vitest.config.ts loads no
// TanStack Start plugin), so the small factory below stands in for it: it
// runs each server function's own validator the way the server executor
// does for a function validator and returns the handler's result
// untouched. The wire behavior around the handlers — HTTP statuses,
// response headers, the framework CSRF layer, the body bound BEFORE the
// framework parses, the status reconciliation of a thrown guard response
// — is proven against the production build by scripts/e2e/security.mjs.
import { createHmac, randomInt, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { setLogSink } from "../../src/server/observability/logger";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const describeDb = TEST_DATABASE_URL ? describe : describe.skip;

// A quiet logger sink BEFORE the handlers load: the billing clock writes its
// boot event at import, and nothing from a test run belongs on stdout.
setLogSink(() => {});

// A self-host instance without SMTP (verification disabled), pinned
// BEFORE the modules under test are imported.
process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.AUTH_SECRET =
  "integration-test-secret-not-a-real-secret-0123456789";
process.env.APP_URL = "http://127.0.0.1:4173";
process.env.DEPLOYMENT_MODE = "selfhost";
for (const variable of [
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_USER",
  "SMTP_PASSWORD",
  "CLOUD_APP_ENABLED",
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "STRIPE_PRICE_ID",
  "STRIPE_API_BASE",
  "TRUST_PROXY_HOPS",
]) {
  delete process.env[variable];
}

/** The uncompiled factory: real validator, real handler, result untouched. */
vi.mock("@tanstack/react-start", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@tanstack/react-start")>();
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

// The server functions and the check registrations the production handler
// graphs load (a worker without them reports every check uninitialized).
const {
  createChildFn,
  updateChildFn,
  deleteChildFn,
  listChildrenFn,
} = await import("../../src/server/care/children-fns");
const {
  createTemplateFn,
  updateTemplateFn,
  deleteTemplateFn,
  getTemplateFn,
  listTemplatesFn,
} = await import("../../src/server/care/templates-fns");
const {
  createLogFn,
  deleteLogFn,
  getLogFn,
  listLogsFn,
} = await import("../../src/server/care/logs-fns");
const {
  createEntryFn,
  updateEntryFn,
  deleteEntryFn,
} = await import("../../src/server/care/entries-fns");
const { signIn, signOutAll, getAppGate } = await import("../../src/server/auth/fns");
const {
  deleteAccountFn,
  getAccountDeleteContextFn,
} = await import("../../src/server/auth/account-delete-fns");
const { ACCOUNT_DELETE_CONFIRMATION } = await import(
  "../../src/server/auth/account-delete"
);
const { getAuthInstance } = await import("../../src/server/auth/instance");
const { MAX_BODY_BYTES } = await import("../../src/server/body-limit");
const { handleStripeWebhookRequest } = await import(
  "../../src/server/handlers/stripe-webhook"
);
await import("../../src/server/db/register-database-check");
await import("../../src/server/auth/register-checks");
await import("../../src/server/billing/register-checks");

// -- request context ------------------------------------------------------ //

const PASSWORD = "correct-horse-battery-1";
const APP_ORIGIN = "http://127.0.0.1:4173";
const WEBHOOK_SECRET = "whsec_test_local_fixture_secret";

type EnvelopeError = {
  code: string;
  message: string;
  fields?: Record<string, string>;
};
type Envelope = { ok: true; data: unknown } | { ok: false; error: EnvelopeError };

type AsyncLocal<T> = {
  run<U>(store: T, callback: () => Promise<U>): Promise<U>;
};
/** The per-request store the framework's `getRequest()` helpers read. */
type RequestEvent = {
  request: Request;
  requestUrl: URL;
  responseState?: { status?: number };
};

function requestStorage<T>(key: string): AsyncLocal<T> {
  const storage = (
    globalThis as unknown as Record<symbol, AsyncLocal<T> | undefined>
  )[Symbol.for(key)];
  if (!storage) {
    throw new Error(
      `TanStack Start request storage "${key}" is not initialised`,
    );
  }
  return storage;
}

/** What a call produced: a returned envelope, or a guard's thrown Response. */
type Outcome =
  | { kind: "returned"; value: Envelope; markedStatus?: number }
  | { kind: "thrown"; response: Response; markedStatus?: number };

/**
 * Runs one server-function call inside the framework's request context.
 * `markedStatus` is the status the call recorded through the framework's
 * `setResponseStatus` helper — the status the production runtime puts on
 * the wire for a thrown guard response.
 */
async function invoke(
  request: Request,
  run: () => Promise<unknown>,
): Promise<Outcome> {
  const startStorage = requestStorage<{
    startOptions: Record<string, never>;
  }>("tanstack-start:start-storage-context");
  const eventStorage =
    requestStorage<RequestEvent>("tanstack-start:event-storage");
  const event: RequestEvent = { request, requestUrl: new URL(request.url) };
  let outcome!: Outcome;
  await startStorage.run({ startOptions: {} }, () =>
    eventStorage.run(event, async () => {
      try {
        outcome = { kind: "returned", value: (await run()) as Envelope };
      } catch (error) {
        // Only a guard's Response may leave a handler. Anything else that
        // escapes is a boundary hole — fail the test with it.
        if (!(error instanceof Response)) throw error;
        outcome = { kind: "thrown", response: error };
      }
    }),
  );
  return { ...outcome, markedStatus: event.responseState?.status };
}

type CallOptions = {
  method?: "GET" | "POST";
  cookie?: string;
  /** `null` sends no Origin and no Referer. */
  origin?: string | null;
  /** The peer address the server sees (`context.clientAddress`). */
  ip?: string;
  headers?: Record<string, string>;
};

function requestFor(options: CallOptions = {}): Request {
  const headers = new Headers(options.headers);
  if (options.origin !== null && options.origin !== undefined) {
    headers.set("origin", options.origin);
  }
  if (options.cookie) {
    headers.set("cookie", options.cookie);
  }
  headers.set("content-type", "application/json");
  const request = new Request(`${APP_ORIGIN}/_serverFn/${randomUUID()}`, {
    method: options.method ?? "POST",
    headers,
  });
  if (options.ip !== undefined) {
    Object.assign(request, { context: { clientAddress: options.ip } });
  }
  return request;
}

// -- assertions ----------------------------------------------------------- //

const INTERNAL_TEXT =
  /Failed query|params|DrizzleQueryError|"query"|select |insert into|update "|delete from|ECONN|PG\w+|22P02|Seroval|\$TSR|at \S+ \(.*\//;

/** No database statement, bound parameter, driver code or stack in `text`. */
function expectNoInternalLeak(text: string): void {
  expect(text, text).not.toMatch(INTERNAL_TEXT);
}

function returnedError(outcome: Outcome): EnvelopeError {
  if (outcome.kind !== "thrown") {
    expect(outcome.value.ok, JSON.stringify(outcome)).toBe(false);
    if (!outcome.value.ok) {
      expectNoInternalLeak(JSON.stringify(outcome.value));
      return outcome.value.error;
    }
  }
  throw new Error(
    `expected a returned envelope, got ${JSON.stringify(outcome.kind === "thrown" ? `HTTP ${outcome.response.status}` : outcome)}`,
  );
}

function expectCode(outcome: Outcome, code: string): EnvelopeError {
  const error = returnedError(outcome);
  expect(error.code, JSON.stringify(outcome)).toBe(code);
  return error;
}

async function expectData<T>(
  request: Request,
  run: () => Promise<unknown>,
): Promise<T> {
  const outcome = await invoke(request, run);
  if (outcome.kind !== "returned" || !outcome.value.ok) {
    throw new Error(`expected ok data, got ${JSON.stringify(outcome)}`);
  }
  return outcome.value.data as T;
}

/** A guard's thrown envelope: SPEC status, recorded status, no-store + TR-14. */
async function expectGuard(outcome: Outcome, status: number, code: string) {
  if (outcome.kind !== "thrown") {
    throw new Error(
      `expected a thrown ${status} guard, got ${JSON.stringify(outcome)}`,
    );
  }
  const { response, markedStatus } = outcome;
  expect(response.status).toBe(status);
  expect(markedStatus).toBe(status);
  expect(response.headers.get("content-type")).toBe("application/json");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("referrer-policy")).toBe(
    "strict-origin-when-cross-origin",
  );
  expect(response.headers.get("x-frame-options")).toBe("DENY");
  const body = (await response.json()) as Envelope;
  expect(body.ok).toBe(false);
  if (body.ok) throw new Error("unreachable");
  expect(body.error.code).toBe(code);
  expectNoInternalLeak(JSON.stringify(body));
  return body.error;
}

/** The webhook's JSON contract: no-store plus the TR-14 set on every answer. */
async function expectWebhookJson(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("content-type")).toBe("application/json");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("referrer-policy")).toBe(
    "strict-origin-when-cross-origin",
  );
  expect(response.headers.get("x-frame-options")).toBe("DENY");
  return (await response.json()) as Record<string, unknown>;
}

// -- database ground truth ------------------------------------------------ //

let pool: Pool;

type Id = { id: string };

/** A fresh, unrelated address (rate-limit buckets are per address). */
function randomIp(): string {
  return `10.${randomInt(1, 255)}.${randomInt(0, 255)}.${randomInt(1, 255)}`;
}

type Account = { id: string; email: string; cookie: string; ip: string };
type Seeded = {
  account: Account;
  child: Id;
  /** The child's exact nickname (the delete confirmation). */
  childNickname: string;
  template: Id & { config: { items: unknown[] } };
  log: Id;
  entry: Id & { updatedAtToken: string };
};

async function signUpAccount(label: string): Promise<Account> {
  const email = `${label}-${randomUUID()}@security.test.example`;
  const outcome = await getAuthInstance().api.signUpEmail({
    body: { email, password: PASSWORD, name: "" },
    returnHeaders: true,
  });
  const cookie = outcome.headers
    .getSetCookie()
    .map((value) => value.split(";")[0] ?? "")
    .join("; ");
  const { rows } = await pool.query<{ id: string }>(
    `SELECT "id" FROM "user" WHERE "email" = $1`,
    [email],
  );
  return { id: rows[0]!.id, email, cookie, ip: randomIp() };
}

/** The account's request: authenticated, same-origin, from its own address. */
const as = (account: Account, options: CallOptions = {}): Request =>
  requestFor({
    cookie: account.cookie,
    ip: account.ip,
    origin: APP_ORIGIN,
    ...options,
  });

const anonymous = (options: CallOptions = {}): Request =>
  requestFor({ ip: randomIp(), origin: APP_ORIGIN, ...options });

function entryPayload(
  dayLogId: string,
  itemIndex: number,
  occurredTime: string,
  value: string | null = null,
  note: string | null = null,
) {
  return {
    dayLogId,
    itemIndex,
    occurredTime,
    value,
    note,
    clientKey: randomUUID(),
  };
}

/** A real account with a child, a template, a log and one entry — all
 * created through the real handlers. */
async function seed(label: string): Promise<Seeded> {
  const account = await signUpAccount(label);
  const childNickname = `${label} kid`;
  const child = await expectData<Id>(as(account), () =>
    createChildFn({ data: { nickname: childNickname } }),
  );
  const template = await expectData<Seeded["template"]>(as(account), () =>
    createTemplateFn({ data: { name: `${label} sheet` } }),
  );
  const log = await expectData<Id>(as(account), () =>
    createLogFn({
      data: {
        childId: child.id,
        date: "2026-03-01",
        templateId: template.id,
      },
    }),
  );
  const entry = await expectData<Seeded["entry"]>(as(account), () =>
    createEntryFn({ data: entryPayload(log.id, 0, "08:00", "120") }),
  );
  return { account, child, childNickname, template, log, entry };
}

/** Every owner-scoped row of an account (entries through their log). */
async function ownedState(userId: string): Promise<Record<string, unknown[]>> {
  const state: Record<string, unknown[]> = {};
  for (const table of ["child_profile", "sheet_template", "day_log"]) {
    const result = await pool.query(
      `SELECT to_jsonb(t) AS "row" FROM "${table}" t WHERE "user_id" = $1 ORDER BY "id"`,
      [userId],
    );
    state[table] = result.rows;
  }
  const entries = await pool.query(
    `SELECT to_jsonb(e) AS "row" FROM "care_entry" e
     JOIN "day_log" l ON l."id" = e."day_log_id"
     WHERE l."user_id" = $1 ORDER BY e."id"`,
    [userId],
  );
  state.care_entry = entries.rows;
  return state;
}

async function rowCount(
  table: string,
  where: string,
  params: unknown[],
): Promise<number> {
  const result = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS "n" FROM "${table}" WHERE ${where}`,
    params,
  );
  return result.rows[0]!.n;
}

async function withEnv<T>(
  overrides: Record<string, string>,
  run: () => Promise<T>,
): Promise<T> {
  const before = new Map(
    Object.keys(overrides).map((key) => [key, process.env[key]] as const),
  );
  Object.assign(process.env, overrides);
  try {
    return await run();
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

/** A launch-enabled cloud configuration (no live Stripe or SMTP needed). */
const CLOUD_ORIGIN = "https://127.0.0.1:4173";
const CLOUD_ENV = {
  APP_URL: CLOUD_ORIGIN,
  DEPLOYMENT_MODE: "cloud",
  CLOUD_APP_ENABLED: "true",
  SMTP_HOST: "127.0.0.1",
  SMTP_PORT: "1025",
  SMTP_USER: "integration",
  SMTP_PASSWORD: "integration",
  STRIPE_SECRET_KEY: "sk_test_not_a_real_key",
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  STRIPE_PRICE_ID: "price_test_monthly_sgd5",
  STRIPE_API_BASE: "http://127.0.0.1:9",
};

/**
 * Everything `console`, the process streams AND the structured logger emit
 * while active. The logger is the one legitimate writer (issue #33), so its
 * sink is captured directly; the spies stay to catch a rogue direct write.
 */
function captureOutput(): { text: () => string; stop: () => void } {
  const chunks: string[] = [];
  const record = (parts: unknown[]) =>
    chunks.push(parts.map((part) => String(part)).join(" "));
  const spies = (["log", "info", "warn", "error", "debug"] as const).map(
    (level) =>
      vi.spyOn(console, level).mockImplementation((...parts: unknown[]) => {
        record(parts);
      }),
  );
  const write = ((chunk: unknown) => {
    record([chunk]);
    return true;
  }) as typeof process.stdout.write;
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(write);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(write);
  setLogSink((line) => {
    record([line]);
  });
  return {
    text: () => chunks.join("\n"),
    stop: () => {
      for (const spy of [...spies, stdout, stderr]) spy.mockRestore();
      // Back to the quiet sink: nothing from a test run reaches stdout.
      setLogSink(() => {});
    },
  };
}

/**
 * Injects a `BEFORE INSERT ON "child_profile"` failure scoped to ONE
 * account (the WHEN clause keeps concurrent suites' inserts unaffected).
 * `sqlstate` is the PostgreSQL SQLSTATE of the raised error.
 */
async function injectInsertFailure(
  userId: string,
  token: string,
  sqlstate: string,
): Promise<() => Promise<void>> {
  if (!/^[A-Za-z0-9_-]+$/.test(userId) || !/^[A-Z0-9]{5}$/.test(sqlstate)) {
    throw new Error("unsafe test identifier");
  }
  const name = `tests_sec_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  await pool.query(
    `CREATE OR REPLACE FUNCTION ${name}_raise() RETURNS trigger LANGUAGE plpgsql AS $fn$
       BEGIN RAISE EXCEPTION 'leak-probe ${token} for "child_profile"' USING ERRCODE = '${sqlstate}'; END; $fn$;`,
  );
  await pool.query(
    `CREATE TRIGGER ${name} BEFORE INSERT ON "child_profile" FOR EACH ROW
       WHEN (NEW."user_id" = '${userId}') EXECUTE FUNCTION ${name}_raise();`,
  );
  return async () => {
    await pool.query(`DROP TRIGGER IF EXISTS ${name} ON "child_profile"`);
    await pool.query(`DROP FUNCTION IF EXISTS ${name}_raise()`);
  };
}

function signWebhook(payload: string, secret: string): string {
  const timestamp = Math.floor(Date.now() / 1000);
  const digest = createHmac("sha256", secret)
    .update(`${timestamp}.${payload}`)
    .digest("hex");
  return `t=${timestamp},v1=${digest}`;
}

/** A `customer.subscription.created` delivery as Stripe sends it. */
function subscriptionEvent(eventId: string, customer: string, priceId: string) {
  return JSON.stringify({
    id: eventId,
    type: "customer.subscription.created",
    data: {
      object: {
        id: `sub_${eventId}`,
        customer,
        status: "active",
        cancel_at_period_end: false,
        items: {
          data: [
            {
              current_period_end: Math.floor(Date.now() / 1000) + 30 * 86_400,
              price: { id: priceId },
            },
          ],
        },
      },
    },
  });
}

// -- the suite ------------------------------------------------------------ //

/** One care server function. `attack` is the payload a non-owner sends to
 * reach the owner's resources (reads without input have none). */
interface Operation {
  name: string;
  method: "GET" | "POST";
  /** `payload` is the server function's `data`. */
  run: (payload: unknown) => Promise<unknown>;
  attack?: () => unknown;
}

function operations(owner: Seeded): Operation[] {
  return [
    { name: "children.list", method: "GET", run: () => listChildrenFn() },
    {
      name: "children.create",
      method: "POST",
      run: (data) => createChildFn({ data }),
      attack: () => ({ nickname: "Stolen kid" }),
    },
    {
      name: "children.update",
      method: "POST",
      run: (data) => updateChildFn({ data }),
      attack: () => ({ id: owner.child.id, nickname: "Stolen kid" }),
    },
    {
      name: "children.delete",
      method: "POST",
      run: (data) => deleteChildFn({ data }),
      attack: () => ({ id: owner.child.id, confirm: owner.childNickname }),
    },
    { name: "templates.list", method: "GET", run: () => listTemplatesFn() },
    {
      name: "templates.get",
      method: "GET",
      run: (data) => getTemplateFn({ data }),
      attack: () => ({ id: owner.template.id }),
    },
    {
      name: "templates.create",
      method: "POST",
      run: (data) => createTemplateFn({ data }),
      attack: () => ({ name: "Stolen sheet" }),
    },
    {
      name: "templates.update",
      method: "POST",
      run: (data) => updateTemplateFn({ data }),
      attack: () => ({ id: owner.template.id, name: "Stolen sheet" }),
    },
    {
      name: "templates.delete",
      method: "POST",
      run: (data) => deleteTemplateFn({ data }),
      attack: () => ({ id: owner.template.id }),
    },
    {
      name: "logs.list",
      method: "GET",
      // Always a record on the wire (the history page sends its filters).
      run: (data) => listLogsFn({ data }),
    },
    {
      name: "logs.get",
      method: "GET",
      run: (data) => getLogFn({ data }),
      attack: () => ({ id: owner.log.id }),
    },
    {
      name: "logs.create",
      method: "POST",
      run: (data) => createLogFn({ data }),
      attack: () => ({
        childId: owner.child.id,
        date: "2026-03-03",
        templateId: owner.template.id,
      }),
    },
    {
      name: "logs.delete",
      method: "POST",
      run: (data) => deleteLogFn({ data }),
      attack: () => ({ id: owner.log.id, confirm: true }),
    },
    {
      name: "entries.create",
      method: "POST",
      run: (data) => createEntryFn({ data }),
      attack: () => entryPayload(owner.log.id, 0, "09:00", "injected"),
    },
    {
      name: "entries.update",
      method: "POST",
      run: (data) => updateEntryFn({ data }),
      // Bob presents Alice's entry id AND its current version token.
      attack: () => ({
        id: owner.entry.id,
        updatedAt: owner.entry.updatedAtToken,
        value: "tampered",
      }),
    },
    {
      name: "entries.delete",
      method: "POST",
      run: (data) => deleteEntryFn({ data }),
      attack: () => ({ id: owner.entry.id }),
    },
  ];
}

type Mutation = Operation & { attack: () => unknown };
const mutationsOf = (owner: Seeded): Mutation[] =>
  operations(owner).filter(
    (operation): operation is Mutation => operation.attack !== undefined,
  );

describeDb("security hardening (#34) — through the real server-function handlers", () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DATABASE_URL });
  });

  afterAll(async () => {
    const { getDatabasePool } = await import("../../src/server/db/pool");
    await pool.end();
    await getDatabasePool().end().catch(() => {});
  });

  /** Per-group fixtures, created once on first use through the handlers. */
  const fixtures = new Map<string, Promise<Seeded>>();
  const seeded = (label: string): Promise<Seeded> => {
    let fixture = fixtures.get(label);
    if (!fixture) {
      fixture = seed(label);
      fixtures.set(label, fixture);
    }
    return fixture;
  };

  describe("the session boundary (Error Handling: not signed in / expired session)", () => {
    it("without a session every operation answers UNAUTHENTICATED", async () => {
      const owner = await seeded("anon");
      const before = await ownedState(owner.account.id);
      for (const operation of operations(owner)) {
        const outcome = await invoke(
          anonymous({ method: operation.method }),
          () => operation.run(operation.attack?.() ?? {}),
        );
        expectCode(outcome, "UNAUTHENTICATED");
      }
      expect(await ownedState(owner.account.id)).toEqual(before);
    });

    it("a signed-out session (its row revoked) can no longer act", async () => {
      const account = await signUpAccount("signedout");
      await expectData(as(account), () => signOutAll());
      expectCode(
        await invoke(as(account), () => listChildrenFn()),
        "UNAUTHENTICATED",
      );
      expectCode(
        await invoke(as(account), () =>
          createChildFn({ data: { nickname: "Nope" } }),
        ),
        "UNAUTHENTICATED",
      );
      expect(
        await rowCount("child_profile", '"user_id" = $1', [account.id]),
      ).toBe(0);
    });

    it("an expired session row is unauthenticated on reads and writes alike", async () => {
      const account = await signUpAccount("expired");
      await pool.query(
        `UPDATE "session" SET "expiresAt" = now() - interval '1 second' WHERE "userId" = $1`,
        [account.id],
      );
      expectCode(
        await invoke(as(account), () => listChildrenFn()),
        "UNAUTHENTICATED",
      );
      expectCode(
        await invoke(as(account), () =>
          createChildFn({ data: { nickname: "Nope" } }),
        ),
        "UNAUTHENTICATED",
      );
      expect(
        await rowCount("child_profile", '"user_id" = $1', [account.id]),
      ).toBe(0);
    });
  });

  describe("same-origin at the handler (defense in depth behind the RPC boundary)", () => {
    it("a foreign Origin is refused with the typed 403 guard before anything runs — session or not", async () => {
      const owner = await seeded("origin");
      // Reads carry no handler-level origin check (a GET cannot mutate);
      // on the wire the RPC boundary refuses a cross-origin GET before any
      // handler runs (scripts/e2e/security.mjs).
      for (const operation of mutationsOf(owner).filter((item) => item.method === "POST")) {
        // Authenticated, holding the real resource ids.
        const authenticated = await invoke(
          as(owner.account, { origin: "https://evil.example" }),
          () => operation.run(operation.attack()),
        );
        expect(
          (await expectGuard(authenticated, 403, "FORBIDDEN")).message,
          operation.name,
        ).toBe("Request origin is not allowed.");
        // Unauthenticated: the origin check runs before the session is read.
        await expectGuard(
          await invoke(
            anonymous({ origin: "https://evil.example" }),
            () => operation.run(operation.attack()),
          ),
          403,
          "FORBIDDEN",
        );
      }
      // Nothing the attacks named was created, renamed or removed.
      const children = await expectData<Array<{ nickname: string }>>(
        as(owner.account),
        () => listChildrenFn(),
      );
      expect(children.map((child) => child.nickname)).toEqual(["origin kid"]);
      expect(await rowCount("day_log", '"user_id" = $1', [owner.account.id])).toBe(1);
      expect(
        await rowCount("care_entry", '"day_log_id" = $1', [owner.log.id]),
      ).toBe(1);
    });

    it("a missing Origin and Referer is never trusted (403); the Referer origin is accepted", async () => {
      const owner = await seeded("referer");
      await expectGuard(
        await invoke(as(owner.account, { origin: null }), () =>
          createChildFn({ data: { nickname: "No origin" } }),
        ),
        403,
        "FORBIDDEN",
      );
      const viaReferer = await expectData<Id>(
        as(owner.account, {
          origin: null,
          headers: { referer: `${APP_ORIGIN}/app/settings` },
        }),
        () => createChildFn({ data: { nickname: "Referer kid" } }),
      );
      expect(viaReferer.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(
        await rowCount("child_profile", '"user_id" = $1', [owner.account.id]),
      ).toBe(2);
    });

    it("a foreign Referer is refused", async () => {
      const owner = await seeded("foreignreferer");
      await expectGuard(
        await invoke(
          as(owner.account, {
            origin: null,
            headers: { referer: "https://evil.example/app" },
          }),
          () =>
            deleteChildFn({
              data: { id: owner.child.id, confirm: owner.childNickname },
            }),
        ),
        403,
        "FORBIDDEN",
      );
      expect(
        await rowCount("child_profile", '"user_id" = $1', [owner.account.id]),
      ).toBe(1);
    });

    it("defense in depth: a directly invoked handler rejects a declared body over 64 KB with 422", async () => {
      const owner = await seeded("declared");
      const before = await ownedState(owner.account.id);
      const error = await expectGuard(
        await invoke(
          as(owner.account, {
            headers: { "content-length": String(MAX_BODY_BYTES + 1) },
          }),
          () => createChildFn({ data: { nickname: "Oversized" } }),
        ),
        422,
        "VALIDATION",
      );
      expect(error.message).toBe("Request body too large.");
      expect(await ownedState(owner.account.id)).toEqual(before);
    });
  });

  describe("payload acceptance at the API boundary (Error Handling: invalid input; TR-12)", () => {
    it("a non-record payload answers VALIDATION from every mutating operation — never a thrown framework error", async () => {
      const owner = await seeded("payload");
      const before = await ownedState(owner.account.id);
      for (const operation of mutationsOf(owner)) {
        for (const payload of [null, undefined, [], "payload", 42, true]) {
          const error = expectCode(
            await invoke(as(owner.account), () => operation.run(payload)),
            "VALIDATION",
          );
          expect(
            error.fields?.payload,
            `${operation.name}: ${String(payload)}`,
          ).toBe("The request payload must be an object.");
        }
      }
      for (const read of [getTemplateFn, getLogFn]) {
        expectCode(
          await invoke(as(owner.account), () => read({ data: null })),
          "VALIDATION",
        );
        expectCode(
          await invoke(as(owner.account), () => read({ data: [] })),
          "VALIDATION",
        );
      }
      expect(await ownedState(owner.account.id)).toEqual(before);
    });

    it("unknown fields are rejected before any property is read — including forged identity and price fields", async () => {
      const owner = await seeded("forgedfields");
      const before = await ownedState(owner.account.id);
      const forgedFields = [
        "userId",
        "ownerId",
        "user_id",
        "price",
        "priceId",
        "amount",
        "currency",
        "customer",
        "customerId",
        "role",
        "emailVerified",
      ];
      for (const operation of mutationsOf(owner)) {
        for (const field of forgedFields) {
          const error = expectCode(
            await invoke(as(owner.account), () =>
              operation.run({
                ...(operation.attack() as object),
                [field]: "forged",
              }),
            ),
            "VALIDATION",
          );
          expect(
            Object.keys(error.fields ?? {}),
            `${operation.name}: ${field}`,
          ).toEqual([field]);
        }
      }
      // A price never reaches a sign-in payload either (AC-11: the client
      // supplies no amount, price or customer).
      const smuggled = expectCode(
        await invoke(anonymous(), () =>
          signIn({
            data: {
              email: "nobody@example.test",
              password: PASSWORD,
              price: "price_free",
            },
          }),
        ),
        "VALIDATION",
      );
      expect(Object.keys(smuggled.fields ?? {})).toEqual(["price"]);
      expect(await ownedState(owner.account.id)).toEqual(before);
    });

    it("note, value, name and item bounds reject before any write", async () => {
      const owner = await seeded("bounds");
      const over = (length: number) => "x".repeat(length);
      // At the bounds themselves (value 64, note 500) the write succeeds.
      const atBound = await expectData<Id>(as(owner.account), () =>
        createEntryFn({
          data: entryPayload(owner.log.id, 0, "08:00", over(64), over(500)),
        }),
      );
      const before = await ownedState(owner.account.id);

      expectCode(
        await invoke(as(owner.account), () =>
          createEntryFn({
            data: entryPayload(owner.log.id, 0, "08:00", over(65)),
          }),
        ),
        "VALIDATION",
      );
      expectCode(
        await invoke(as(owner.account), () =>
          createEntryFn({
            data: entryPayload(owner.log.id, 0, "08:00", "1", over(501)),
          }),
        ),
        "VALIDATION",
      );
      // An item index outside the log's sheet.
      expectCode(
        await invoke(as(owner.account), () =>
          createEntryFn({
            data: entryPayload(
              owner.log.id,
              owner.template.config.items.length,
              "08:00",
              "1",
            ),
          }),
        ),
        "VALIDATION",
      );
      // A 41-character nickname.
      expectCode(
        await invoke(as(owner.account), () =>
          createChildFn({ data: { nickname: over(41) } }),
        ),
        "VALIDATION",
      );
      // A template with 17 items, a 41-character label or an unknown key.
      const items = owner.template.config.items as Array<
        Record<string, unknown>
      >;
      const configOf = (patch: Record<string, unknown>) => ({
        ...owner.template.config,
        ...patch,
      });
      for (const config of [
        configOf({ items: [...items, ...items].slice(0, 17) }),
        configOf({ items: [{ ...items[0], label: over(41) }] }),
        configOf({ padding: over(20_000) }),
      ]) {
        expectCode(
          await invoke(as(owner.account), () =>
            createTemplateFn({ data: { name: "Bounds sheet", config } }),
          ),
          "VALIDATION",
        );
      }
      expect(atBound.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(await ownedState(owner.account.id)).toEqual(before);
    });

    it("an impossible calendar date is input validation; the 11th child is the LIMIT envelope", async () => {
      const account = await signUpAccount("limits");
      const child = await expectData<Id>(as(account), () =>
        createChildFn({ data: { nickname: "limits kid" } }),
      );
      const template = await expectData<Id>(as(account), () =>
        createTemplateFn({ data: { name: "limits sheet" } }),
      );
      expectCode(
        await invoke(as(account), () =>
          createLogFn({ data: { childId: child.id, date: "2026-02-30", templateId: template.id } }),
        ),
        "VALIDATION",
      );
      expect(await rowCount("day_log", '"user_id" = $1', [account.id])).toBe(0);
      for (let index = 1; index < 10; index += 1) {
        await expectData(as(account), () =>
          createChildFn({ data: { nickname: `limits kid ${index}` } }),
        );
      }
      expectCode(
        await invoke(as(account), () =>
          createChildFn({ data: { nickname: "limits kid 11" } }),
        ),
        "LIMIT",
      );
      expect(await rowCount("child_profile", '"user_id" = $1', [account.id])).toBe(
        10,
      );
    });
  });

  describe("two-account isolation (AC-04/TR-13; Error Handling: foreign resource ID)", () => {
    it("no operation of another account can read, change or delete the owner's data", async () => {
      const alice = await seeded("alice");
      const bob = await seeded("bob");
      const aliceBefore = await ownedState(alice.account.id);
      const bobBefore = await ownedState(bob.account.id);
      // Every operation that names one of Alice's resources (a child or
      // template create cannot — a create is scoped to its caller; see
      // below).
      // (the child and template creates cannot — a create is scoped to
      // its caller; see below)
      const resourceOperations = mutationsOf(alice).filter(
        (operation) =>
          operation.name !== "children.create" && operation.name !== "templates.create",
      );
      expect(resourceOperations.map((operation) => operation.name)).toEqual([
        "children.update",
        "children.delete",
        "templates.get",
        "templates.update",
        "templates.delete",
        "logs.get",
        "logs.create",
        "logs.delete",
        "entries.create",
        "entries.update",
        "entries.delete",
      ]);
      for (const operation of resourceOperations) {
        // Bob presents the SAME ids and confirmations Alice would.
        const error = expectCode(
          await invoke(as(bob.account), () => operation.run(operation.attack())),
          "NOT_FOUND",
        );
        expect(error, operation.name).toEqual({ code: "NOT_FOUND", message: "Not found" });
      }
      // Bob's attempts left both accounts byte-identical.
      expect(await ownedState(alice.account.id)).toEqual(aliceBefore);
      expect(await ownedState(bob.account.id)).toEqual(bobBefore);
    });

    it("a create is always scoped to the CALLER's account — never to an id in the payload", async () => {
      const alice = await seeded("alice");
      const mallory = await signUpAccount("mallory");
      const aliceBefore = await ownedState(alice.account.id);
      // Mallory creating a log FOR ALICE'S CHILD is not-found (above); a
      // create that names only Mallory's own rows lands in Mallory's rows.
      const child = await expectData<Id>(as(mallory), () =>
        createChildFn({ data: { nickname: "Mallory kid" } }),
      );
      const template = await expectData<Id>(as(mallory), () =>
        createTemplateFn({ data: { name: "Mallory sheet" } }),
      );
      const log = await expectData<Id>(as(mallory), () =>
        createLogFn({ data: { childId: child.id, date: "2026-03-01", templateId: template.id } }),
      );
      const owned = await pool.query(
        `SELECT "user_id" FROM "child_profile" WHERE "id" = $1
         UNION ALL SELECT "user_id" FROM "sheet_template" WHERE "id" = $2
         UNION ALL SELECT "user_id" FROM "day_log" WHERE "id" = $3`,
        [child.id, template.id, log.id],
      );
      expect(owned.rows).toEqual([
        { user_id: mallory.id },
        { user_id: mallory.id },
        { user_id: mallory.id },
      ]);
      expect(await ownedState(alice.account.id)).toEqual(aliceBefore);
    });

    it("foreign, absent and malformed ids are the SAME not-found answer (no existence disclosure)", async () => {
      const alice = await seeded("alice");
      const bob = await seeded("bob");
      const absent = randomUUID();
      const NOT_FOUND = '{"code":"NOT_FOUND","message":"Not found"}';
      const OCC_TOKEN = "2026-03-01T08:00:00.000000Z";
      const targets: Array<{ name: string; run: (id: string) => Promise<unknown> }> = [
        {
          name: "children.update",
          run: (id) => updateChildFn({ data: { id, nickname: "x" } }),
        },
        {
          name: "children.delete",
          run: (id) => deleteChildFn({ data: { id, confirm: "x" } }),
        },
        { name: "templates.get", run: (id) => getTemplateFn({ data: { id } }) },
        {
          name: "templates.update",
          run: (id) => updateTemplateFn({ data: { id, name: "x" } }),
        },
        {
          name: "templates.delete",
          run: (id) => deleteTemplateFn({ data: { id } }),
        },
        { name: "logs.get", run: (id) => getLogFn({ data: { id } }) },
        {
          name: "logs.delete",
          run: (id) => deleteLogFn({ data: { id, confirm: true } }),
        },
        {
          name: "entries.update",
          // A well-formed version token: the entry lookup (owner-scoped)
          // then decides, exactly as it would for the real owner.
          run: (id) =>
            updateEntryFn({ data: { id, updatedAt: OCC_TOKEN, value: "x" } }),
        },
        { name: "entries.delete", run: (id) => deleteEntryFn({ data: { id } }) },
      ];
      for (const target of targets) {
        const answer = async (id: string) =>
          JSON.stringify(
            returnedError(await invoke(as(bob.account), () => target.run(id))),
          );
        // An id that exists for another owner …
        expect(await answer(alice.child.id), target.name).toBe(NOT_FOUND);
        // … one that exists nowhere …
        expect(await answer(absent), target.name).toBe(NOT_FOUND);
        // … and a malformed one are indistinguishable.
        expect(await answer("not-a-uuid"), target.name).toBe(NOT_FOUND);
      }
    });

    it("SQL-injection-shaped ids never reach the database as SQL", async () => {
      const alice = await seeded("alice");
      const bob = await seeded("bob");
      const aliceBefore = await ownedState(alice.account.id);
      const injections = [
        "' OR '1'='1",
        "'; DROP TABLE child_profile; --",
        "x') OR 1=1 --",
        "00000000-0000-0000-0000-000000000000' OR '1'='1",
        "1; SELECT pg_sleep(5)",
        "../../../etc/passwd",
        // The #25 carry-forward: 36 hex characters, no separators — the
        // shape the previous children guard admitted.
        "0123456789abcdef0123456789abcdef01",
      ];
      const targets: Array<(id: string) => Promise<unknown>> = [
        (id) => updateChildFn({ data: { id, nickname: "x" } }),
        (id) => deleteChildFn({ data: { id, confirm: "x" } }),
        (id) => getTemplateFn({ data: { id } }),
        (id) => getLogFn({ data: { id } }),
        (id) => updateEntryFn({ data: { id, value: "x" } }),
        (id) => deleteEntryFn({ data: { id } }),
        (id) => createEntryFn({ data: entryPayload(id, 0, "09:00", "x") }),
        (id) => listLogsFn({ data: { childId: id } }),
      ];
      for (const id of injections) {
        for (const target of targets) {
          const outcome = await invoke(as(bob.account), () => target(id));
          expect(["NOT_FOUND", "VALIDATION"], JSON.stringify(outcome)).toContain(
            returnedError(outcome).code,
          );
        }
      }
      // The filter form: a well-formed foreign child is an empty page.
      const filtered = await expectData<{ items: unknown[] }>(
        as(bob.account),
        () => listLogsFn({ data: { childId: alice.child.id } }),
      );
      expect(filtered.items).toEqual([]);
      expect(await ownedState(alice.account.id)).toEqual(aliceBefore);
    });

    it("a log lookup by child and date, and every list, stays inside the caller's account", async () => {
      const alice = await seeded("alice");
      const bob = await seeded("bob");
      expectCode(
        await invoke(as(bob.account), () =>
          getLogFn({ data: { childId: alice.child.id, date: "2026-03-01" } }),
        ),
        "NOT_FOUND",
      );
      const children = await expectData<Array<{ nickname: string }>>(
        as(bob.account),
        () => listChildrenFn(),
      );
      expect(children.map((child) => child.nickname)).toEqual(["bob kid"]);
      const templates = await expectData<Array<{ name: string }>>(
        as(bob.account),
        () => listTemplatesFn(),
      );
      expect(templates.map((template) => template.name)).toEqual(["bob sheet"]);
      const logs = await expectData<{ items: Array<{ id: string }>; nextCursor: unknown }>(
        as(bob.account),
        () => listLogsFn({ data: {} }),
      );
      expect(logs.items.map((log) => log.id)).toEqual([bob.log.id]);
      expect(logs.nextCursor).toBeNull();
    });
  });

  describe("duplicate and stale writes (Error Handling: duplicate log, duplicate entry retry, stale entry edit)", () => {
    it("a second log for the same child and day is CONFLICT with the existing id — never an overwrite", async () => {
      const owner = await seeded("dupes");
      const before = await ownedState(owner.account.id);
      const error = expectCode(
        await invoke(as(owner.account), () =>
          createLogFn({
            data: {
              childId: owner.child.id,
              date: "2026-03-01",
              templateId: owner.template.id,
            },
          }),
        ),
        "CONFLICT",
      );
      expect(error.fields?.existingLogId).toBe(owner.log.id);
      expect(await ownedState(owner.account.id)).toEqual(before);
    });

    it("an entry retry with the same client key and content returns the existing entry; different content is CONFLICT", async () => {
      const owner = await seeded("dupes");
      const clientKey = randomUUID();
      const content = { dayLogId: owner.log.id, itemIndex: 1, occurredTime: "09:00", value: "90", note: null, clientKey };
      const first = await expectData<Id>(as(owner.account), () =>
        createEntryFn({ data: content }),
      );
      const retry = await expectData<Id>(as(owner.account), () =>
        createEntryFn({ data: content }),
      );
      expect(retry.id).toBe(first.id);
      expectCode(
        await invoke(as(owner.account), () =>
          createEntryFn({ data: { ...content, value: "95" } }),
        ),
        "CONFLICT",
      );
      expect(
        await rowCount(
          "care_entry",
          '"day_log_id" = $1 AND "client_key" = $2',
          [owner.log.id, clientKey],
        ),
      ).toBe(1);
    });

    it("an edit built on a stale version is CONFLICT; a malformed version is input validation", async () => {
      const owner = await seeded("dupes");
      // Edit once: the version token moves.
      const edited = await expectData<Seeded["entry"]>(as(owner.account), () =>
        updateEntryFn({
          data: { id: owner.entry.id, updatedAt: owner.entry.updatedAtToken, value: "125" },
        }),
      );
      expect(edited.updatedAtToken).not.toBe(owner.entry.updatedAtToken);
      // Present the OLD token: refused.
      expectCode(
        await invoke(as(owner.account), () =>
          updateEntryFn({
            data: { id: owner.entry.id, updatedAt: owner.entry.updatedAtToken, value: "999" },
          }),
        ),
        "CONFLICT",
      );
      // A malformed or missing token never reaches the timestamp cast.
      for (const updatedAt of ["garbage", "", undefined]) {
        expectCode(
          await invoke(as(owner.account), () =>
            updateEntryFn({ data: { id: owner.entry.id, updatedAt, value: "999" } }),
          ),
          "VALIDATION",
        );
      }
      // The stored entry is exactly the first edit.
      const log = await expectData<{ entries: Array<{ value: string | null }> }>(
        as(owner.account),
        () => getLogFn({ data: { id: owner.log.id } }),
      );
      expect(log.entries[0]?.value).toBe("125");
    });
  });

  describe("the error boundary (AC-16: never report success, never leak the failure)", () => {
    it("a failing write becomes the typed INTERNAL envelope — no statement, parameter or driver text reaches the client or the log", async () => {
      const account = await signUpAccount("dbfailure");
      const token = randomUUID();
      const drop = await injectInsertFailure(account.id, token, "P0001");
      const output = captureOutput();
      let outcome: Outcome | undefined;
      try {
        outcome = await invoke(as(account), () =>
          createChildFn({ data: { nickname: "Probe kid" } }),
        );
      } finally {
        output.stop();
        await drop();
      }
      const error = expectCode(outcome!, "INTERNAL");
      expect(error.message).toBe("Something went wrong. Try again.");
      const wire = JSON.stringify(outcome);
      for (const leak of [token, "leak-probe", "child_profile", "Probe kid", account.email]) {
        expect(wire).not.toContain(leak);
      }
      // Nothing about the failure was written to the console or the streams
      // — except the ONE sanitized line the SPEC's save-failure row asks for
      // ("log a sanitized error"), through issue #33's catalog.
      const logged = output.text();
      for (const leak of [token, "leak-probe", "Probe kid", account.email]) {
        expect(logged).not.toContain(leak);
      }
      expectNoInternalLeak(logged);
      const lines = logged.split("\n").filter((line) => line !== "");
      expect(lines).toHaveLength(1);
      // `route_template` / `method` are `null` HERE: the request scope that
      // fills them is opened by the request-log middleware on the real
      // server, which this in-process harness does not run — the built-server
      // evidence (scripts/e2e/security.mjs) is where the correlation is read
      // back by request id.
      expect(JSON.parse(lines[0]!) as Record<string, unknown>).toMatchObject({
        level: "error",
        event: "server_function.failed",
        code: "INTERNAL",
      });
      expect(
        await rowCount("child_profile", '"user_id" = $1', [account.id]),
      ).toBe(0);
      // Usable again once the dependency recovers — no partial row in the way.
      await expectData<Id>(as(account), () =>
        createChildFn({ data: { nickname: "Probe kid" } }),
      );
    });

    it("an outage-class database failure becomes DEPENDENCY_UNAVAILABLE (503 class)", async () => {
      const account = await signUpAccount("dboutage");
      const token = randomUUID();
      // 08006: connection failure — the SQLSTATE class the boundary maps
      // to DEPENDENCY_UNAVAILABLE.
      const drop = await injectInsertFailure(account.id, token, "08006");
      const output = captureOutput();
      let outcome: Outcome | undefined;
      try {
        outcome = await invoke(as(account), () =>
          createChildFn({ data: { nickname: "Probe kid" } }),
        );
      } finally {
        output.stop();
        await drop();
      }
      const error = expectCode(outcome!, "DEPENDENCY_UNAVAILABLE");
      expect(error.message).toBe(
        "That service is temporarily unavailable. Try again shortly.",
      );
      expect(JSON.stringify(outcome)).not.toContain(token);
      const logged = output.text();
      expect(logged).not.toContain(token);
      expectNoInternalLeak(logged);
      // The sanitized line names the same class the client received.
      expect(JSON.parse(logged.trim()) as Record<string, unknown>).toMatchObject({
        event: "server_function.failed",
        code: "DEPENDENCY_UNAVAILABLE",
      });
      expect(
        await rowCount("child_profile", '"user_id" = $1', [account.id]),
      ).toBe(0);
    });
  });

  describe("reconciled with #31 — the atomic child delete and account deletion behind the same gates", () => {
    it("children.delete takes the shared payload gate, then #31's atomic nickname confirmation", async () => {
      const owner = await seeded("atomicdelete");
      const before = await ownedState(owner.account.id);
      const call = (payload: unknown) =>
        invoke(as(owner.account), () => deleteChildFn({ data: payload }));
      // The gate: a non-record payload and an unknown key are VALIDATION,
      // with the same field detail every other operation gives.
      expect(expectCode(await call(null), "VALIDATION").fields).toEqual({
        payload: "The request payload must be an object.",
      });
      expect(
        Object.keys(expectCode(await call({ id: owner.child.id, confirm: "x", ownerId: "x" }), "VALIDATION").fields ?? {}),
      ).toEqual(["ownerId"]);
      // #31's transaction: a wrong confirmation names the field and leaves
      // the profile, its log and its entry exactly as they were.
      const mismatch = expectCode(
        await call({ id: owner.child.id, confirm: "not the nickname" }),
        "VALIDATION",
      );
      expect(Object.keys(mismatch.fields ?? {})).toEqual(["confirm"]);
      expect(await ownedState(owner.account.id)).toEqual(before);
      // A malformed id never reaches the confirmation lookup.
      expectCode(await call({ id: "0123456789abcdef0123456789abcdef01", confirm: owner.childNickname }), "NOT_FOUND");
      // The exact nickname deletes the profile and cascades its log and entry.
      const deleted = await expectData<{ deleted: true }>(
        as(owner.account),
        () => deleteChildFn({ data: { id: owner.child.id, confirm: owner.childNickname } }),
      );
      expect(deleted).toEqual({ deleted: true });
      const after = await ownedState(owner.account.id);
      expect(after.child_profile).toEqual([]);
      expect(after.day_log).toEqual([]);
      expect(after.care_entry).toEqual([]);
      // The template is untouched.
      expect(after.sheet_template).toEqual([before.sheet_template[0]]);
    });

    it("the account-deletion context and the gate view answer through the boundary, fail closed", async () => {
      // Both are GET views returning a plain value, not an envelope.
      const raw = async (
        request: Request,
        run: () => Promise<unknown>,
      ): Promise<Record<string, unknown>> => {
        const outcome = await invoke(request, run);
        if (outcome.kind !== "returned") {
          throw new Error(`expected a value, got ${JSON.stringify(outcome.kind)}`);
        }
        return outcome.value as Record<string, unknown>;
      };
      const account = await signUpAccount("ctx");
      expect(await raw(as(account, { method: "GET" }), () => getAccountDeleteContextFn())).toEqual({
        recentlyAuthenticated: true,
        isSelfHost: true,
        hasNonTerminalSubscription: false,
      });
      // No session: the deletion section is simply not rendered.
      expect(
        await raw(anonymous({ method: "GET" }), () => getAccountDeleteContextFn()),
      ).toBeNull();
      // The gate view resolves the session boundary.
      expect(await raw(as(account, { method: "GET" }), () => getAppGate())).toMatchObject({
        kind: "ok",
        session: { user: { id: account.id, email: account.email } },
        verificationRequired: false,
      });
      const anonymousGate = await raw(
        anonymous({ method: "GET" }),
        () => getAppGate(),
      );
      expect(anonymousGate.kind).toBe("unauthenticated");
    });

    it("a deletion whose transaction fails is a typed INTERNAL — the account, its session and its data stay intact", async () => {
      const account = await signUpAccount("delfailure");
      await expectData(as(account), () =>
        createChildFn({ data: { nickname: "Kept kid" } }),
      );
      const token = randomUUID();
      // The failure is scoped to THIS account's rows (WHEN clause).
      const name = `tests_sec_del_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      await pool.query(
        `CREATE FUNCTION ${name}_raise() RETURNS trigger LANGUAGE plpgsql AS $fn$
           BEGIN RAISE EXCEPTION 'leak-probe ${token} during "child_profile"' USING ERRCODE = 'P0001'; END; $fn$;`,
      );
      await pool.query(
        `CREATE TRIGGER ${name} BEFORE DELETE ON "child_profile" FOR EACH ROW
           WHEN (OLD."user_id" = '${account.id}') EXECUTE FUNCTION ${name}_raise();`,
      );
      const output = captureOutput();
      let outcome: Outcome | undefined;
      try {
        outcome = await invoke(as(account), () =>
          deleteAccountFn({
            data: { confirm: ACCOUNT_DELETE_CONFIRMATION, password: PASSWORD },
          }),
        );
      } finally {
        output.stop();
        await pool.query(`DROP TRIGGER IF EXISTS ${name} ON "child_profile"`);
        await pool.query(`DROP FUNCTION IF EXISTS ${name}_raise()`);
      }
      // #31's own fail-closed answer for a failed deletion transaction: a
      // typed INTERNAL in its words — handled there, so the boundary (and
      // its failure line) is never reached.
      const error = expectCode(outcome!, "INTERNAL");
      expect(error.message).toBe("Could not delete your account. Try again.");
      for (const text of [JSON.stringify(outcome), output.text()]) {
        for (const leak of [token, "leak-probe", "child_profile", account.email]) {
          expect(text).not.toContain(leak);
        }
      }
      expect(output.text()).toBe("");
      // Rolled back completely: the user, the session and the data are all still there.
      expect(await rowCount("user", '"id" = $1', [account.id])).toBe(1);
      expect(await rowCount("session", '"userId" = $1', [account.id])).toBe(1);
      expect(await rowCount("child_profile", '"user_id" = $1', [account.id])).toBe(1);
      // Retryable once the dependency recovers: the same request then deletes.
      const retried = await expectData<{ deleted: true }>(as(account), () =>
        deleteAccountFn({
          data: { confirm: ACCOUNT_DELETE_CONFIRMATION, password: PASSWORD },
        }),
      );
      expect(retried).toEqual({ deleted: true });
      expect(await rowCount("user", '"id" = $1', [account.id])).toBe(0);
    });
  });

  describe("rate limits through the real guard and limiter (Error Handling: rate limit exceeded)", () => {
    it("entry writes: the per-account budget admits 30 and refuses the 31st with the 429 guard — no 31st row", async () => {
      const owner = await seed("burst");
      // The seed's own entry write spent unit 1 of the 30-per-10-minutes
      // budget; 29 more fit.
      for (let index = 0; index < 29; index += 1) {
        await expectData(as(owner.account), () =>
          createEntryFn({
            data: entryPayload(owner.log.id, 0, "08:00", String(index)),
          }),
        );
      }
      const refused = await invoke(as(owner.account), () =>
        createEntryFn({ data: entryPayload(owner.log.id, 0, "23:00", "31") }),
      );
      const error = await expectGuard(refused, 429, "RATE_LIMITED");
      expect(error.message).toBe("Too many entry write attempts. Try again later.");
      if (refused.kind !== "thrown") throw new Error("unreachable");
      const retryAfter = Number(refused.response.headers.get("retry-after"));
      expect(retryAfter).toBeGreaterThanOrEqual(1);
      expect(retryAfter).toBeLessThanOrEqual(600);
      // Exactly the 30 admitted writes: the refused 31st left no row.
      expect(await rowCount("care_entry", '"day_log_id" = $1', [owner.log.id])).toBe(
        30,
      );
    });

    it("sign-in: the ninth attempt for one email is refused with 429 — even with the correct password, and no session is minted", async () => {
      const account = await signUpAccount("guessing");
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const error = expectCode(
          await invoke(as(account), () =>
            signIn({
              data: { email: account.email, password: "definitely-wrong-pass" },
            }),
          ),
          "UNAUTHENTICATED",
        );
        expect(error.message).toBe("Invalid email or password.");
      }
      await expectGuard(
        await invoke(as(account), () =>
          signIn({ data: { email: account.email, password: PASSWORD } }),
        ),
        429,
        "RATE_LIMITED",
      );
      // Still only the session sign-up minted.
      expect(await rowCount("session", '"userId" = $1', [account.id])).toBe(1);
    });

    /** `returned <code>` or `thrown <status>` — the attempt's outcome. */
    const shape = (outcome: Outcome): string =>
      outcome.kind === "thrown"
        ? `thrown ${outcome.response.status}`
        : `returned ${outcome.value.ok ? "ok" : outcome.value.error.code}`;

    /** One sign-in attempt for a fresh email from `request`. */
    const attemptFrom = (request: Request, salt: string) =>
      invoke(request, () =>
        signIn({
          data: {
            email: `xff-${salt}-${randomUUID()}@security.test.example`,
            password: PASSWORD,
          },
        }),
      );

    it("the per-IP budget keys on the peer address: a spoofed X-Forwarded-For mints no fresh bucket", async () => {
      const peer = randomIp();
      const from = (spoofed: string) =>
        requestFor({
          ip: peer,
          origin: APP_ORIGIN,
          headers: { "x-forwarded-for": `${spoofed}, 198.51.100.9` },
        });
      // 20 attempts, each claiming a different client address.
      for (let index = 0; index < 20; index += 1) {
        const outcome = await attemptFrom(from(`203.0.113.${index + 1}`), "spoof");
        expect(shape(outcome), `attempt ${index + 1}`).toBe("returned UNAUTHENTICATED");
      }
      // The 21st from the same peer is over the per-IP budget (20 / 10 min).
      await expectGuard(
        await attemptFrom(from("203.0.113.200"), "spoof"),
        429,
        "RATE_LIMITED",
      );
    });

    it("with TRUST_PROXY_HOPS=1 the proxy-appended address is the client — the spoofed left entry still mints no bucket", async () => {
      const proxy = randomIp();
      const client = randomIp();
      const neighbour = randomIp();
      const fromProxy = (forwarded: string) =>
        requestFor({
          ip: proxy,
          origin: APP_ORIGIN,
          headers: { "x-forwarded-for": forwarded },
        });
      await withEnv({ TRUST_PROXY_HOPS: "1" }, async () => {
        for (let index = 0; index < 20; index += 1) {
          const outcome = await attemptFrom(
            fromProxy(`203.0.113.${index + 1}, ${client}`),
            "trusted",
          );
          expect(shape(outcome), `attempt ${index + 1}`).toBe("returned UNAUTHENTICATED");
        }
        // Same proxy, same real client → the shared budget is exhausted …
        await expectGuard(
          await attemptFrom(fromProxy(`203.0.113.250, ${client}`), "trusted"),
          429,
          "RATE_LIMITED",
        );
        // … while another client behind the same proxy has its own budget.
        const other = await attemptFrom(fromProxy(neighbour), "trusted");
        expect(other.kind).toBe("returned");
      });
    });

    it("sign-in failures for an unknown email never disclose whether the account exists", async () => {
      const account = await signUpAccount("nondisclosure");
      const unknown = expectCode(
        await invoke(anonymous(), () =>
          signIn({
            data: {
              email: `ghost-${randomUUID()}@security.test.example`,
              password: PASSWORD,
            },
          }),
        ),
        "UNAUTHENTICATED",
      );
      const existing = expectCode(
        await invoke(anonymous(), () =>
          signIn({
            data: { email: account.email, password: "definitely-wrong-pass" },
          }),
        ),
        "UNAUTHENTICATED",
      );
      expect(unknown).toEqual(existing);
    });
  });

  describe("entitlement at the handler (Error Handling: paywall, locked/non-paying)", () => {
    it("cloud: an account without a subscription gets PAYMENT_REQUIRED on reads and writes — nothing is written", async () => {
      const account = await signUpAccount("billingonly");
      await withEnv(CLOUD_ENV, async () => {
        const readTargets = [() => listChildrenFn(), () => listTemplatesFn(), () => listLogsFn()];
        for (const target of readTargets) {
          const error = expectCode(
            await invoke(as(account, { origin: CLOUD_ORIGIN }), target),
            "PAYMENT_REQUIRED",
          );
          expect(error.message).toBe("A subscription is required to use the care log.");
        }
        expectCode(
          await invoke(as(account, { origin: CLOUD_ORIGIN }), () =>
            createChildFn({ data: { nickname: "Unpaid kid" } }),
          ),
          "PAYMENT_REQUIRED",
        );
        expect(
          await rowCount("child_profile", '"user_id" = $1', [account.id]),
        ).toBe(0);
      });
      // Self-host composes full access without reading Stripe: the SAME
      // account proceeds.
      const created = await expectData<Id>(as(account), () =>
        createChildFn({ data: { nickname: "Self-host kid" } }),
      );
      expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("cloud: a locked account is refused with FORBIDDEN, its sessions are revoked and the access end is recorded", async () => {
      const account = await signUpAccount("locked");
      await pool.query(
        `INSERT INTO "subscription"
           ("user_id", "stripe_customer_id", "stripe_subscription_id", "price_id", "status",
            "current_period_end", "cancel_at_period_end", "created_at", "updated_at")
         VALUES ($1, $2, $3, 'price_test_monthly_sgd5', 'canceled',
                 now() - interval '2 days', true, now(), now())`,
        [
          account.id,
          `cus_sec_${randomUUID()}`,
          `sub_sec_${randomUUID()}`,
        ],
      );
      await withEnv(CLOUD_ENV, async () => {
        const error = expectCode(
          await invoke(as(account, { origin: CLOUD_ORIGIN }), () => listChildrenFn()),
          "FORBIDDEN",
        );
        expect(error.message).toBe(
          "This account no longer has subscription access.",
        );
        // The locked transition: every session revoked, access end recorded.
        expect(await rowCount("session", '"userId" = $1', [account.id])).toBe(0);
        const mirror = await pool.query(
          `SELECT "access_end_at" FROM "subscription" WHERE "user_id" = $1`,
          [account.id],
        );
        expect(mirror.rows[0]!.access_end_at).not.toBeNull();
        // No logged-in settings exception: the revoked cookie answers
        // UNAUTHENTICATED from here on — reads and writes alike.
        expectCode(
          await invoke(as(account, { origin: CLOUD_ORIGIN }), () => listChildrenFn()),
          "UNAUTHENTICATED",
        );
        expectCode(
          await invoke(as(account, { origin: CLOUD_ORIGIN }), () =>
            createChildFn({ data: { nickname: "Locked kid" } }),
          ),
          "UNAUTHENTICATED",
        );
        expect(
          await rowCount("child_profile", '"user_id" = $1', [account.id]),
        ).toBe(0);
      });
    });
  });

  describe("webhook tamper defenses (AC-16/AC-11: forged webhook, forged price)", () => {
    it("a forged signature, a tampered body under a valid signature, or no signature is a 400 — and nothing is recorded", async () => {
      await withEnv(CLOUD_ENV, async () => {
        const eventId = `evt_${randomUUID()}`;
        const payload = subscriptionEvent(eventId, "cus_sec_unknown", "price_forged_free");
        const deliver = (signature: string | null, body: string) =>
          handleStripeWebhookRequest({
            method: "POST",
            headers: new Headers(
              signature === null ? {} : { "stripe-signature": signature },
            ),
            rawBody: body,
          });
        const forged = await deliver(signWebhook(payload, "whsec_wrong_secret"), payload);
        expect(await expectWebhookJson(forged, 400)).toEqual({
          error: "invalid_signature",
        });
        const tampered = await deliver(
          signWebhook(payload, WEBHOOK_SECRET),
          payload.replace("price_forged_free", "price_admin_free"),
        );
        expect(await expectWebhookJson(tampered, 400)).toEqual({
          error: "invalid_signature",
        });
        const unsigned = await deliver(null, payload);
        expect(await expectWebhookJson(unsigned, 400)).toEqual({
          error: "invalid_signature",
        });
        // Stale timestamp outside the tolerance is the same permanent 400.
        const stale = `t=${Math.floor(Date.now() / 1000) - 86_400},v1=${"0".repeat(64)}`;
        expect((await deliver(stale, payload)).status).toBe(400);
        expect(await rowCount("stripe_event", '"id" = $1', [eventId])).toBe(0);
      });
    });

    it("a signature-valid subscription for an unknown customer — carrying a forged price — grants nothing; a replay changes nothing", async () => {
      const account = await signUpAccount("forgedprice");
      await withEnv(CLOUD_ENV, async () => {
        const eventId = `evt_${randomUUID()}`;
        const payload = subscriptionEvent(eventId, "cus_sec_unknown", "price_forged_free");
        const deliver = () =>
          handleStripeWebhookRequest({
            method: "POST",
            headers: new Headers({
              "stripe-signature": signWebhook(payload, WEBHOOK_SECRET),
            }),
            rawBody: payload,
          });
        expect(await expectWebhookJson(await deliver(), 200)).toEqual({
          received: true,
        });
        const event = await pool.query(
          `SELECT "type", "outcome" FROM "stripe_event" WHERE "id" = $1`,
          [eventId],
        );
        expect(event.rows[0]).toEqual({
          type: "customer.subscription.created",
          outcome: "unknown_customer",
        });
        // No mirror row exists for the subscription the event named …
        expect(
          await rowCount("subscription", '"stripe_subscription_id" = $1', [
            `sub_${eventId}`,
          ]),
        ).toBe(0);
        // … so no account gained access: still the paywall answer.
        expectCode(
          await invoke(as(account, { origin: CLOUD_ORIGIN }), () => listChildrenFn()),
          "PAYMENT_REQUIRED",
        );
        // A replay is acknowledged and applied exactly once.
        expect(await expectWebhookJson(await deliver(), 200)).toEqual({
          received: true,
          duplicate: true,
        });
        expect(await rowCount("stripe_event", '"id" = $1', [eventId])).toBe(1);
      });
    });

    it("stripe_event stores id, type and outcome only — no payload, customer, price or address", async () => {
      await withEnv(CLOUD_ENV, async () => {
        const eventId = `evt_${randomUUID()}`;
        const customer = "cus_sec_redaction-probe";
        const payload = subscriptionEvent(eventId, customer, "price_forged_free");
        const signature = signWebhook(payload, WEBHOOK_SECRET);
        await handleStripeWebhookRequest({
          method: "POST",
          headers: new Headers({ "stripe-signature": signature }),
          rawBody: payload,
        });
        const row = await pool.query(
          `SELECT * FROM "stripe_event" WHERE "id" = $1`,
          [eventId],
        );
        expect(row.rowCount).toBe(1);
        expect(Object.keys(row.rows[0]!).sort()).toEqual([
          "id",
          "outcome",
          "processed_at",
          "received_at",
          "type",
        ]);
        const stored = JSON.stringify(row.rows[0]);
        for (const secret of [
          customer,
          "price_forged_free",
          `sub_${eventId}`,
          "current_period_end",
          signature.split(",")[1]!.slice(3),
        ]) {
          expect(stored).not.toContain(secret);
        }
      });
    });

    it("an over-cap raw body is 413 and nothing is recorded", async () => {
      await withEnv(CLOUD_ENV, async () => {
        const oversize = "x".repeat(1024 * 1024 + 1);
        const responses = [
          await handleStripeWebhookRequest({
            method: "POST",
            headers: new Headers(),
            rawBody: oversize,
          }),
          await handleStripeWebhookRequest({
            method: "POST",
            headers: new Headers({ "content-length": String(1024 * 1024 + 1) }),
            rawBody: "",
          }),
        ];
        for (const response of responses) {
          expect(await expectWebhookJson(response, 413)).toEqual({
            error: "payload_too_large",
          });
        }
      });
    });

    it("self-host never serves the webhook (404), whatever the signature", async () => {
      const payload = subscriptionEvent(`evt_${randomUUID()}`, "cus_x", "price_x");
      const response = await handleStripeWebhookRequest({
        method: "POST",
        headers: new Headers({
          "stripe-signature": signWebhook(payload, WEBHOOK_SECRET),
        }),
        rawBody: payload,
      });
      expect(await expectWebhookJson(response, 404)).toEqual({
        error: "not_found",
        detail: "billing is not served in this mode",
      });
      expect((await handleStripeWebhookRequest({ method: "GET", headers: new Headers(), rawBody: "" })).status).toBe(405);
    });
  });
});

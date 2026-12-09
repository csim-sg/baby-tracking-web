// Request-scoped events on the built server (issue #33; AC-16; FR-05/FR-07/
// FR-38; SPEC §Observability "Logs"). The DB-less smoke (observability.mjs)
// proves the log's SHAPE from the outside; this one proves the events that
// are written INSIDE a request, at their real emission sites, with a real
// browser on the real pages. Two of those sites are server functions no
// Vitest worker can reach (they need the TanStack request runtime):
// `auth.signin_failed` and `auth.reset_completed`.
//
//   npm run build
//   TEST_DATABASE_URL=postgres://…(a disposable PostgreSQL 16, migrated) \
//     node scripts/smoke/observability-events.mjs --scenario selfhost
//   TEST_DATABASE_URL=… node scripts/smoke/observability-events.mjs \
//     --scenario selfhost-smtp --smtp-host 127.0.0.1 --smtp-port 1025 \
//     --mailpit-http-url http://127.0.0.1:8025 [--smtp-user U --smtp-password P]
//
// It spawns the built server itself (self-host, a fresh random secret on a
// free port) and asserts on the server's own stdout. Every step is
// correlated: the browser reads the `x-request-id` of the server-function
// response, and the lines of that request are read back from stdout.
//
//   selfhost       sign-up; a wrong password and an unknown address (the
//                  same two lines — the log cannot say which); a successful
//                  sign-in (no failure line); the rate limiter (one
//                  `rate_limited` line, and no library line, since the
//                  library is never reached); a refused and a completed
//                  account deletion (#31 flow), the rows gone.
//   selfhost-smtp  Needs an SMTP sink with a Mailpit-compatible HTTP API,
//                  which is only READ (messages are searched by this run's
//                  own addresses; nothing is deleted). The application counts
//                  SMTP as configured only when host, port, user AND password
//                  are all set (mailer.ts), so all four are required. Sign-up
//                  with its verification mail; a sign-in refused for an
//                  unverified address; the password reset, completed
//                  (`auth.reset_completed`); a sign-in with the new password.
//
// What must never appear on stdout or stderr: an email address, a password,
// a verification/reset token, the database URL's credentials, the auth
// secret, the SMTP password. Exit code 0 on PASS, 1 on any FAIL.
//
// The sign-in limiter is per IP as well as per address (20 attempts per 10
// minutes; RATE_LIMIT_POLICIES), and its counters live in the database — so
// the browser runs spend that budget. The smoke reads what is left before it
// starts and refuses, with the wait, when an earlier run from 127.0.0.1
// against the same database has spent it. Reading the policy from the source
// module needs a Node that strips types (23.6+, or 22 with
// --experimental-strip-types).
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { parseArgs } from "node:util";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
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

/** `smtp: true` needs --smtp-host, --smtp-port and --mailpit-http-url. */
const SCENARIOS = {
  selfhost: { smtp: false },
  "selfhost-smtp": { smtp: true },
};

const { values } = parseArgs({
  options: {
    scenario: { type: "string" },
    "database-url": { type: "string" },
    "smtp-host": { type: "string" },
    "smtp-port": { type: "string" },
    "smtp-user": { type: "string" },
    "smtp-password": { type: "string" },
    "mailpit-http-url": { type: "string" },
  },
  strict: true,
});

const scenario = values.scenario;
const USAGE = `usage: node scripts/smoke/observability-events.mjs --scenario <${Object.keys(SCENARIOS).join("|")}> [--database-url postgres://…] [--smtp-host H --smtp-port P --smtp-user U --smtp-password P --mailpit-http-url http://H:8025]`;
if (!scenario || !SCENARIOS[scenario]) {
  console.error(USAGE);
  process.exit(2);
}
const DATABASE_URL =
  values["database-url"] ??
  process.env.TEST_DATABASE_URL ??
  process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error(
    "a disposable PostgreSQL 16 URL is required: --database-url or TEST_DATABASE_URL (the schema must already be migrated; the server never migrates)",
  );
  process.exit(2);
}
const smtp = SCENARIOS[scenario].smtp;
const MAILPIT = (values["mailpit-http-url"] ?? "").replace(/\/$/, "");
if (
  smtp &&
  !(
    values["smtp-host"] &&
    values["smtp-port"] &&
    values["smtp-user"] &&
    values["smtp-password"] &&
    MAILPIT
  )
) {
  console.error(
    `--scenario ${scenario} needs --smtp-host, --smtp-port, --smtp-user, --smtp-password and --mailpit-http-url (the application counts SMTP as configured only when all four SMTP variables are set)`,
  );
  process.exit(2);
}

/** Values typed into the pages; none may be logged. */
const RUN = randomUUID();
const EMAIL = `obs-events.${RUN}@care-log.example`;
const UNKNOWN = `nobody.${RUN}@care-log.example`;
const PASSWORD = `Correct-Horse-${RUN}`;
const WRONG = `Wrong-Password-${RUN}`;
const NEW_PASSWORD = `Staple-Harmonic-${RUN}`;

/** `[name, value]` pairs: the name is printed, the value never is. */
const canaries = [
  ["The account address", EMAIL],
  ["An address with no account", UNKNOWN],
  ["The password", PASSWORD],
  ["The wrong password", WRONG],
  ["The new password", NEW_PASSWORD],
];
const addCanary = (name, value) => canaries.push([name, value]);

let passes = 0;
let failures = 0;

function check(label, ok, detail) {
  if (ok) {
    passes += 1;
    console.log(`  PASS  ${label}`);
  } else {
    failures += 1;
    console.error(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// -- the server and its stdout --------------------------------------------- //

const stdout = [];
const stderr = [];
const AUTH_SECRET = randomBytes(48).toString("base64");
addCanary("The auth secret", AUTH_SECRET);
if (values["smtp-password"]) {
  addCanary("The SMTP password", values["smtp-password"]);
}
const DB_URL = new URL(DATABASE_URL);
for (const [name, part] of [
  ["The database password", decodeURIComponent(DB_URL.password)],
  ["The database user", decodeURIComponent(DB_URL.username)],
  ["The database name", DB_URL.pathname.replace(/^\//, "")],
  ["The database host", DB_URL.host],
]) {
  if (part) {
    addCanary(name, part);
  }
}

/** Starts the built server and resolves once its digital surface is ready. */
async function startServer(port) {
  const child = spawn(process.execPath, [".output/server/index.mjs"], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      NODE_ENV: "production",
      HOST: "127.0.0.1",
      PORT: String(port),
      DEPLOYMENT_MODE: "selfhost",
      DATABASE_URL,
      AUTH_SECRET,
      APP_URL: `http://127.0.0.1:${port}`,
      ...(smtp
        ? {
            SMTP_HOST: values["smtp-host"],
            SMTP_PORT: values["smtp-port"],
            SMTP_USER: values["smtp-user"],
            SMTP_PASSWORD: values["smtp-password"],
          }
        : {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => stdout.push(chunk));
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  const exited = new Promise((resolve) => child.once("exit", resolve));

  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error(`server exited early with code ${child.exitCode}`);
    }
    try {
      const response = await fetch(`${base}/readyz`);
      if (response.status === 200) {
        return {
          base,
          stop: async () => {
            child.kill("SIGTERM");
            const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
            await exited;
            clearTimeout(timer);
          },
        };
      }
    } catch {
      // not listening yet
    }
    await sleep(100);
  }
  child.kill("SIGKILL");
  throw new Error("the digital surface never became ready");
}

function textOf(chunks) {
  return Buffer.concat(chunks).toString("utf8");
}

/** Every JSON record written so far; non-JSON lines are returned too. */
function classify(text) {
  const records = [];
  const foreign = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\u001B\[[0-9;]*[A-Za-z]/g, "").trim();
    if (line === "") {
      continue;
    }
    if (line.startsWith("{")) {
      try {
        records.push(JSON.parse(line));
        continue;
      } catch {
        // a broken JSON line is a foreign line: fall through
      }
    }
    const frameworkLine =
      line.startsWith("➜") ||
      line.includes("Listening on") ||
      line.includes("Stopping server gracefully") ||
      line.includes("Server closed") ||
      line.startsWith("Press Ctrl+C");
    if (!frameworkLine) {
      foreign.push(line);
    }
  }
  return { records, foreign };
}

/** The keys every record carries whatever the event: level and event aside. */
const CORRELATION_KEYS = BASE_KEYS.filter(
  (key) => key !== "level" && key !== "event",
);

/** `{level, event, …fields}` — the record without its correlation keys. */
function shape(record) {
  return Object.fromEntries(
    Object.entries(record).filter(([key]) => !CORRELATION_KEYS.includes(key)),
  );
}

/**
 * The lines of one request, once its terminal `http.request` line has been
 * written: `[request line, …events in the order they were written]`. A
 * request whose events trail its response (a mail handed to SMTP after the
 * answer) is read again after `settleMs`.
 */
async function linesOf(requestId, settleMs = 0) {
  const mine = () =>
    classify(textOf(stdout)).records.filter(
      (record) => record.request_id === requestId,
    );
  const deadline = Date.now() + 10_000;
  for (;;) {
    const lines = mine();
    if (lines.some((record) => record.event === "http.request")) {
      break;
    }
    if (Date.now() >= deadline) {
      return lines;
    }
    await sleep(50);
  }
  await sleep(settleMs);
  const lines = mine();
  return [
    ...lines.filter((record) => record.event === "http.request"),
    ...lines.filter((record) => record.event !== "http.request"),
  ];
}

const eventsOf = (lines) => lines.filter((r) => r.event !== "http.request");

/**
 * Asserts what one browser action wrote: exactly one request line for
 * `method template` answered `status`, and exactly the `expected` events.
 * Resolves the events as written.
 */
async function expectRequest(
  label,
  requestId,
  expected,
  { status = 200, settleMs = 0 } = {},
) {
  check(
    `${label}: the response names a request id`,
    UUID.test(requestId ?? ""),
    String(requestId),
  );
  if (!UUID.test(requestId ?? "")) {
    return [];
  }
  const lines = await linesOf(requestId, settleMs);
  const request = lines[0];
  check(
    `${label}: one request line — POST /_serverFn/$id answered ${status}`,
    request?.event === "http.request" &&
      request.method === "POST" &&
      request.route_template === "/_serverFn/$id" &&
      request.status === status,
    JSON.stringify(
      request
        ? [request.method, request.route_template, request.status]
        : lines.map(shape),
    ),
  );
  const events = eventsOf(lines).map(shape);
  check(
    `${label}: its events are exactly ${JSON.stringify(expected)}`,
    JSON.stringify(events) === JSON.stringify(expected),
    JSON.stringify(events),
  );
  return eventsOf(lines);
}

// -- the browser ----------------------------------------------------------- //

async function launch() {
  const { chromium } = await import("playwright-core");
  const executablePath = process.env.PARITY_CHROME_EXECUTABLE || undefined;
  const browser = await chromium.launch({
    channel: executablePath ? undefined : "chrome",
    executablePath,
  });
  const newPage = async () => {
    const context = await browser.newContext();
    return context.newPage();
  };
  return { browser, newPage };
}

/**
 * Runs `trigger` and resolves the request id of the server-function POST it
 * causes (read from the response's `x-request-id`), with the HTTP status.
 */
async function submit(page, trigger) {
  const waited = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname.startsWith("/_serverFn/"),
    { timeout: 30_000 },
  );
  await trigger();
  const response = await waited;
  return {
    requestId: response.headers()["x-request-id"] ?? null,
    status: response.status(),
  };
}

/** One sign-in attempt on the real page; resolves its request id. */
async function signInAttempt(page, email, password) {
  await page.goto(`${base}/sign-in`, { waitUntil: "load" });
  await page.fill("#email", email);
  await page.fill("#password", password);
  return submit(page, () => page.click("button[type=submit]"));
}

/**
 * Waits until a `p[role=status]` notice matching `pattern` is shown. On a
 * timeout the error names the page and quotes what it did show, so a
 * wrong expectation is told apart from a failure of the flow.
 */
async function notice(page, pattern) {
  try {
    await page.waitForFunction(
      (source) =>
        Array.from(document.querySelectorAll("p[role=status]")).some((node) =>
          new RegExp(source, "i").test(node.textContent ?? ""),
        ),
      pattern.source,
      { timeout: 30_000 },
    );
  } catch (error) {
    const shown = await page
      .$$eval("p[role=status]", (nodes) =>
        nodes.map((node) => node.textContent ?? ""),
      )
      .catch(() => []);
    throw new Error(
      `${new URL(page.url()).pathname} showed no notice matching /${pattern.source}/i within 30s${
        shown.length
          ? ` — it showed: ${JSON.stringify(shown)}`
          : " — it showed no notice"
      } (${error.message.split("\n")[0]})`,
    );
  }
}

/** The newest mail the sink holds for `address` whose text matches `path`. */
async function mailWithLink(address, path) {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const list = await (
      await fetch(
        `${MAILPIT}/api/v1/search?query=${encodeURIComponent(address)}`,
      )
    ).json();
    for (const message of list.messages ?? []) {
      const detail = await (
        await fetch(`${MAILPIT}/api/v1/message/${message.ID}`)
      ).json();
      const text = detail.Text ?? "";
      const match = new RegExp(`${path}\\?token=([^\\s"'<>&]+)`).exec(text);
      if (match) {
        return {
          token: decodeURIComponent(match[1]),
          subject: detail.Subject ?? "",
        };
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`no mail with a ${path} link reached the sink`);
    }
    await sleep(250);
  }
}

// -- the scenarios --------------------------------------------------------- //

let base = "";

/** Sign-in attempts each scenario spends from the per-IP budget, at most. */
const SIGN_IN_ATTEMPTS = { selfhost: 12, "selfhost-smtp": 4 };

/**
 * Refuses up front when the per-IP sign-in budget is spent. The counters
 * survive in the database, so this is an earlier run's doing, not a defect:
 * the message says how long the window has left.
 */
async function requireLimiterBudget(pool) {
  const { RATE_LIMIT_POLICIES, rateLimitKey } =
    await import("../../src/server/auth/rate-limit.ts");
  const policy = RATE_LIMIT_POLICIES["sign-in"].ip;
  const needed = SIGN_IN_ATTEMPTS[scenario];
  const { rows } = await pool.query(
    'SELECT "window_start", count FROM rate_limit WHERE key = $1',
    [rateLimitKey("sign-in:ip", "127.0.0.1")],
  );
  const row = rows[0];
  if (!row) {
    return;
  }
  const endsAt =
    new Date(row.window_start).getTime() + policy.windowSeconds * 1000;
  const left = policy.limit - row.count;
  if (endsAt > Date.now() && left < needed) {
    const seconds = Math.ceil((endsAt - Date.now()) / 1000);
    throw new Error(
      `the sign-in limiter has ${left} of its ${policy.limit} attempts per ${policy.windowSeconds / 60} minutes left for 127.0.0.1 on this database, and --scenario ${scenario} spends up to ${needed}: the window ends in ${seconds}s — wait for it, or run against a database that has not just hosted a browser run`,
    );
  }
}

async function scenarioSelfhost({ newPage, pool }) {
  const keys = (record) => Object.keys(record).sort();

  // 1. Sign-up creates the account: one `auth.signup`, inside the request.
  const pageAccount = await newPage();
  await pageAccount.goto(`${base}/sign-up`, { waitUntil: "load" });
  await pageAccount.fill("#email", EMAIL);
  await pageAccount.fill("#password", PASSWORD);
  const signedUp = await submit(pageAccount, () =>
    pageAccount.click("button[type=submit]"),
  );
  await notice(pageAccount, /account is ready/);
  const signup = await expectRequest("sign-up", signedUp.requestId, [
    { level: "info", event: "auth.signup" },
  ]);
  check(
    "sign-up: the record is the base keys — no address, no user reference",
    signup.length === 1 &&
      JSON.stringify(keys(signup[0])) === JSON.stringify([...BASE_KEYS].sort()),
    JSON.stringify(signup.map(keys)),
  );

  // 2. A wrong password, then an address that has no account.
  const pageFailures = await newPage();
  const wrong = await signInAttempt(pageFailures, EMAIL, WRONG);
  const unknown = await signInAttempt(pageFailures, UNKNOWN, WRONG);
  const wrongLines = await linesOf(wrong.requestId);
  const unknownLines = await linesOf(unknown.requestId);
  // The library writes as it rejects, so its line comes first; the reason
  // code is the application's, written in the handler's catch.
  const expected = [
    { level: "warn", event: "auth.library_log", code: "sign_in_rejected" },
    {
      level: "warn",
      event: "auth.signin_failed",
      reason: "invalid_credentials",
    },
  ];
  check(
    "a wrong password is exactly a `signin_failed` line and the library's `sign_in_rejected`",
    JSON.stringify(eventsOf(wrongLines).map(shape)) ===
      JSON.stringify(expected),
    JSON.stringify(eventsOf(wrongLines).map(shape)),
  );
  check(
    "an unknown address writes the SAME two lines — the log cannot say which",
    JSON.stringify(eventsOf(unknownLines).map(shape)) ===
      JSON.stringify(expected),
    JSON.stringify(eventsOf(unknownLines).map(shape)),
  );
  check(
    "each refusal is its own request: a request line and the two events, sharing its id",
    [
      [wrong, wrongLines],
      [unknown, unknownLines],
    ].every(
      ([attempt, lines]) =>
        UUID.test(attempt.requestId ?? "") &&
        lines.length === 3 &&
        lines[0].event === "http.request" &&
        lines.every((record) => record.request_id === attempt.requestId),
    ),
    JSON.stringify({
      wrong: wrongLines.map((record) => record.event),
      unknown: unknownLines.map((record) => record.event),
    }),
  );

  // 3. The right password: a session, and no failure line.
  const pageSignedIn = await newPage();
  const signedIn = await signInAttempt(pageSignedIn, EMAIL, PASSWORD);
  await pageSignedIn.waitForURL(`${base}/app`, { timeout: 30_000 });
  await expectRequest("sign-in", signedIn.requestId, []);

  // 4. The rate limiter. Every attempt on the address counts, so the loop
  //    stops at the first refusal; a bounded number of tries in all.
  const pageLimited = await newPage();
  const reasons = [];
  let limited = null;
  for (let attempt = 0; attempt < 10 && limited === null; attempt += 1) {
    const result = await signInAttempt(pageLimited, EMAIL, WRONG);
    const lines = await linesOf(result.requestId);
    reasons.push(
      eventsOf(lines).find((record) => record.event === "auth.signin_failed")
        ?.reason ?? "(no line)",
    );
    if (reasons.at(-1) === "rate_limited") {
      limited = { ...result, status: result.status, lines };
    }
  }
  check(
    `the limiter answers after ${reasons.length} more attempts — every earlier one is \`invalid_credentials\``,
    limited !== null &&
      reasons.slice(0, -1).every((reason) => reason === "invalid_credentials"),
    JSON.stringify(reasons),
  );
  check(
    "the refused attempt is exactly one `rate_limited` line — the library is never reached, so it writes none",
    limited !== null &&
      JSON.stringify(eventsOf(limited.lines).map(shape)) ===
        JSON.stringify([
          {
            level: "warn",
            event: "auth.signin_failed",
            reason: "rate_limited",
          },
        ]),
    JSON.stringify(limited ? eventsOf(limited.lines).map(shape) : reasons),
  );
  if (limited) {
    // The limiter's 429 travels inside a server function — and since #34
    // the guard marks it, so it IS the wire status (before #34 the
    // framework reconciled a thrown Response to HTTP 200). The request line
    // carries the same 429: the SPEC's "rate limit exceeded → 429" reaches
    // the caller and the log alike.
    check(
      "the rate-limited attempt is HTTP 429 on the wire and has its own request line (answered 429)",
      limited.status === 429 &&
        limited.lines[0]?.event === "http.request" &&
        limited.lines[0].request_id === limited.requestId &&
        limited.lines[0].status === 429,
      JSON.stringify({
        wire: limited.status,
        line: shape(limited.lines[0] ?? {}),
      }),
    );
  }

  // 5. Account deletion (#31), from the signed-in page: its session is
  //    minutes old, so the confirmation phrase alone is enough.
  const userId = (
    await pool.query('SELECT "id" FROM "user" WHERE "email" = $1', [EMAIL])
  ).rows[0]?.id;
  addCanary("The user id", String(userId));
  const owned = async () =>
    Object.fromEntries(
      await Promise.all(
        [
          ["user", "id"],
          ["session", "userId"],
        ].map(async ([table, column]) => [
          table,
          (
            await pool.query(
              `SELECT count(*)::int AS n FROM "${table}" WHERE "${column}" = $1`,
              [userId],
            )
          ).rows[0].n,
        ]),
      ),
    );
  // Sign-up without verification signs the browser in, and the step above
  // signed in again: at least one live session, and exactly one account.
  const accountIntact = (owned) => owned.user === 1 && owned.session >= 1;
  check(
    "the account and a session exist before the deletion",
    accountIntact(await owned()),
    JSON.stringify(await owned()),
  );

  await pageSignedIn.goto(`${base}/app/settings`, { waitUntil: "load" });
  const deleteButton = "form:has(#delete-account-confirm) button[type=submit]";
  const deletedSoFar = () =>
    classify(textOf(stdout)).records.filter(
      (record) => record.event === "account.deleted",
    ).length;

  // Refused: the wrong phrase deletes nothing and writes no line.
  await pageSignedIn.fill("#delete-account-confirm", "delete");
  const refused = await submit(pageSignedIn, () =>
    pageSignedIn.click(deleteButton),
  );
  await notice(pageSignedIn, /confirm account deletion/i);
  await expectRequest("a refused deletion", refused.requestId, []);
  const intact = await owned();
  check(
    "a refused deletion writes no `account.deleted` line and deletes nothing",
    deletedSoFar() === 0 && accountIntact(intact),
    JSON.stringify(intact),
  );

  // Completed.
  await pageSignedIn.fill("#delete-account-confirm", "DELETE");
  const deleted = await submit(pageSignedIn, () =>
    pageSignedIn.click(deleteButton),
  );
  const deletion = await expectRequest("account deletion", deleted.requestId, [
    { level: "info", event: "account.deleted" },
  ]);
  check(
    "account deletion: the record is the base keys — the name is the whole event",
    deletion.length === 1 &&
      JSON.stringify(keys(deletion[0])) ===
        JSON.stringify([...BASE_KEYS].sort()) &&
      deletion[0].mode === "selfhost",
    JSON.stringify(deletion.map(keys)),
  );
  await pageSignedIn.waitForURL(`${base}/`, { timeout: 30_000 });
  check(
    "the account and its sessions are gone from the database",
    JSON.stringify(await owned()) === JSON.stringify({ user: 0, session: 0 }),
    JSON.stringify(await owned()),
  );
}

async function scenarioSelfhostSmtp({ newPage, pool }) {
  // 1. Sign-up, with the verification mail: two events in the request.
  const pageSignUp = await newPage();
  await pageSignUp.goto(`${base}/sign-up`, { waitUntil: "load" });
  await pageSignUp.fill("#email", EMAIL);
  await pageSignUp.fill("#password", PASSWORD);
  const signedUp = await submit(pageSignUp, () =>
    pageSignUp.click("button[type=submit]"),
  );
  await notice(pageSignUp, /Check your inbox/i);
  await expectRequest(
    "sign-up with verification",
    signedUp.requestId,
    [
      { level: "info", event: "auth.signup" },
      { level: "info", event: "auth.verification_sent" },
    ],
    // The mail may leave after the answer; the event follows it.
    { settleMs: 1500 },
  );
  const verification = await mailWithLink(EMAIL, "/verify-email");
  addCanary("The verification token", verification.token);

  // 2. The right password, before the address is verified.
  const pageUnverified = await newPage();
  const unverified = await signInAttempt(pageUnverified, EMAIL, PASSWORD);
  await notice(pageUnverified, /verify your email/i);
  await expectRequest("sign-in before verification", unverified.requestId, [
    {
      level: "warn",
      event: "auth.signin_failed",
      reason: "email_not_verified",
    },
  ]);

  // 3. The link verifies the address (and signs this browser in).
  const pageVerified = await newPage();
  await pageVerified.goto(
    `${base}/verify-email?token=${encodeURIComponent(verification.token)}`,
    {
      waitUntil: "load",
    },
  );
  await notice(pageVerified, /email is verified/i);

  // 4. The reset: the link arrives, and completing it is one event.
  const pageReset = await newPage();
  await pageReset.goto(`${base}/forgot-password`, { waitUntil: "load" });
  await pageReset.fill("#email", EMAIL);
  const requested = await submit(pageReset, () =>
    pageReset.click("button[type=submit]"),
  );
  await notice(pageReset, /If an account exists/i);
  await expectRequest("a reset request", requested.requestId, []);
  const reset = await mailWithLink(EMAIL, "/reset-password");
  addCanary("The reset token", reset.token);

  await pageReset.goto(
    `${base}/reset-password?token=${encodeURIComponent(reset.token)}`,
    {
      waitUntil: "load",
    },
  );
  await pageReset.fill("#new-password", NEW_PASSWORD);
  const completed = await submit(pageReset, () =>
    pageReset.click("button[type=submit]"),
  );
  await notice(pageReset, /Password updated/i);
  await expectRequest("the completed reset", completed.requestId, [
    { level: "info", event: "auth.reset_completed" },
  ]);

  // 5. The new password signs in; the old one does not.
  const pageNew = await newPage();
  const signedIn = await signInAttempt(pageNew, EMAIL, NEW_PASSWORD);
  await pageNew.waitForURL(`${base}/app`, { timeout: 30_000 });
  await expectRequest("sign-in with the new password", signedIn.requestId, []);

  const verified = (
    await pool.query('SELECT "emailVerified" FROM "user" WHERE "email" = $1', [
      EMAIL,
    ])
  ).rows[0]?.emailVerified;
  check(
    "the account is still there, its address verified — the reset changed the credential, nothing else",
    verified === true,
    String(verified),
  );
}

async function run() {
  console.log(`smoke observability-events/${scenario}`);
  const { Pool } = await import("pg");
  const pool = new Pool({ connectionString: DATABASE_URL, max: 1 });
  let server;
  let browser;
  try {
    // Before anything is started: a spent budget is an earlier run's doing,
    // and refusing here leaves no server behind.
    await requireLimiterBudget(pool);
    server = await startServer(await freePort());
    base = server.base;
    const launched = await launch();
    browser = launched.browser;
    const steps = smtp ? scenarioSelfhostSmtp : scenarioSelfhost;
    await steps({ newPage: launched.newPage, pool });
  } finally {
    await browser?.close().catch(() => {});
    await pool.end().catch(() => {});
    await server?.stop();
  }

  // -- the whole of the server's output -------------------------------- //
  const out = textOf(stdout);
  const err = textOf(stderr);
  const { records, foreign } = classify(out);
  check(
    "no unexpected non-JSON line on stdout",
    foreign.length === 0,
    foreign.slice(0, 3).join(" | "),
  );
  check(
    "every record starts with the SPEC field set in order, is a known level, and is self-host",
    records.length > 0 &&
      records.every(
        (record) =>
          JSON.stringify(Object.keys(record).slice(0, BASE_KEYS.length)) ===
            JSON.stringify(BASE_KEYS) &&
          ["info", "warn", "error"].includes(record.level) &&
          record.mode === "selfhost" &&
          (record.request_id === null || UUID.test(record.request_id)),
      ),
    JSON.stringify(records.find((record) => record.mode !== "selfhost")),
  );
  check(
    "exactly one app.started boot line",
    records.filter((record) => record.event === "app.started").length === 1,
  );
  // The framework's shutdown banner goes to stderr; nothing else may.
  const errClassified = classify(err);
  check(
    "stderr carries only the framework's shutdown banner — no record, no other line",
    errClassified.records.length === 0 && errClassified.foreign.length === 0,
    errClassified.foreign.slice(0, 3).join(" | "),
  );
  check(
    "no auth-library console text on stdout or stderr",
    !/\[Better Auth\]|\[better-auth\]/i.test(`${out}\n${err}`),
  );
  const haystack = `${out}\n${err}`;
  for (const [name, value] of canaries) {
    check(`${name} is on no output line`, !haystack.includes(value));
  }

  console.log("\n  the request-scoped lines, as the server wrote them:");
  for (const record of records) {
    if (record.event === "http.request" || record.event === "app.started") {
      continue;
    }
    console.log(`    ${JSON.stringify(record)}`);
  }
}

run()
  .catch((error) => {
    failures += 1;
    console.error(`  FAIL  smoke could not run — ${error.message}`);
  })
  .finally(() => {
    console.log(
      `\nsmoke observability-events/${scenario}: ${passes} passed, ${failures} failed`,
    );
    if (failures > 0) {
      console.error(`RESULT: FAIL (${scenario})`);
      process.exit(1);
    }
    console.log(`RESULT: PASS (${scenario})`);
  });

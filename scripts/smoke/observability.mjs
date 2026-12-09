// Structured-log smoke (issue #33; AC-16; FR-38; SPEC §Observability). Run
// against the PRODUCTION build. Unlike the sibling smoke scripts this one
// SPAWNS the built server itself, because what it verifies is the server's
// own stdout:
//
//   npm run build
//   node scripts/smoke/observability.mjs --scenario selfhost
//   node scripts/smoke/observability.mjs --scenario selfhost-weak-secret
//   node scripts/smoke/observability.mjs --scenario mode-missing
//   node scripts/smoke/observability.mjs --scenario cloud-launch-disabled
//
// Per scenario it asserts, on the captured stdout:
//
// - every application line is ONE structured JSON record with the SPEC
//   field set in a fixed order (timestamp, level, event, request_id, mode,
//   route_template, method, status, duration_ms, …). The only tolerated
//   non-JSON lines are the framework banner (nitro listen/shutdown);
// - exactly one `app.started` boot line with the scenario's mode label, and
//   that label on every record;
// - `x-request-id` is echoed on every response and equals the `request_id`
//   of exactly one `http.request` line whose status is the REAL response
//   status (gate 503s/404s included);
//   a canonical inbound UUID is honoured (lower-cased); anything else is
//   replaced and never logged;
// - the route TEMPLATE is logged, never the path: canaries planted in a
//   path segment, a query string and request headers appear on no line;
// - `readiness.changed` is written once per outcome, not once per poll;
// - the auth library writes nothing to the console itself: its boot-time
//   weak-secret warning — reachable only OUTSIDE NODE_ENV=test, which is
//   why it is proven here and not in Vitest — arrives as a structured
//   `auth.library_log` line (scenario selfhost-weak-secret);
// - no GTM/analytics marker in any HTML in self-host / mode-missing, and
//   the cloud root still carries it (AC-01/AC-12: the flag is unchanged);
// - the built server bundle contains no telemetry vendor endpoint.
//
// No database, SMTP or Stripe is needed: the scenarios are the unready
// launch states, which exercise the gate middleware in front of the
// renderer. Exit code 0 on PASS, 1 on any FAIL.
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { parseArgs } from "node:util";

const GTM_ID = "GTM-NP4XPXZS";
const GTM_MARKER = "googletagmanager.com";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Values planted in requests; none may appear on a log line. */
const CANARIES = [
  "CANARYTOKEN",
  "alice.smith",
  "example.com",
  "2019-07-15",
  "BabyAda",
  "3f2a1b0c-0000-4000-8000-000000000001",
  "hunter2-secret",
];

const SCENARIOS = {
  selfhost: {
    env: { DEPLOYMENT_MODE: "selfhost" },
    mode: "selfhost",
    readyz: 503,
    digital: 503,
    webhook: 404,
    gtmOnRoot: false,
  },
  // A secret the library warns about (short and low-entropy). The first
  // readiness evaluation initialises the auth instance, so the warning is
  // due at boot — as a structured line, and with the value nowhere.
  "selfhost-weak-secret": {
    env: { DEPLOYMENT_MODE: "selfhost", AUTH_SECRET: "weak-secret-CANARY" },
    mode: "selfhost",
    readyz: 503,
    digital: 503,
    webhook: 404,
    gtmOnRoot: false,
    libraryLog: { level: "warn", code: "config_warning" },
    canaries: ["weak-secret-CANARY"],
  },
  "mode-missing": {
    env: {},
    mode: "unknown",
    readyz: 503,
    digital: 503,
    webhook: 404,
    gtmOnRoot: false,
  },
  "cloud-launch-disabled": {
    env: { DEPLOYMENT_MODE: "cloud" },
    mode: "cloud",
    readyz: 200,
    digital: 404,
    webhook: 404,
    gtmOnRoot: false,
  },
};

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

const LEVEL_FOR_STATUS = (status) =>
  status >= 500 ? "error" : status >= 400 ? "warn" : "info";

const { values } = parseArgs({
  options: { scenario: { type: "string" } },
  strict: true,
});

const scenario = values.scenario;
if (!scenario || !SCENARIOS[scenario]) {
  console.error(
    `usage: node scripts/smoke/observability.mjs --scenario <${Object.keys(SCENARIOS).join("|")}>`,
  );
  process.exit(2);
}
const expected = SCENARIOS[scenario];

let failures = 0;
let passes = 0;

function check(label, ok, detail) {
  if (ok) {
    passes += 1;
    console.log(`  PASS  ${label}`);
  } else {
    failures += 1;
    console.error(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts the built server and returns its captured output streams. */
async function startServer(port) {
  const stdout = [];
  const stderr = [];
  const child = spawn(process.execPath, [".output/server/index.mjs"], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      NODE_ENV: "production",
      HOST: "127.0.0.1",
      PORT: String(port),
      ...expected.env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => stdout.push(chunk));
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  const exited = new Promise((resolve) => child.once("exit", resolve));

  const base = `http://127.0.0.1:${port}`;
  // Requests this probe itself makes while waiting (each is logged too).
  let probes = 0;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error(`server exited early with code ${child.exitCode}`);
    }
    try {
      const response = await fetch(`${base}/healthz`);
      probes += 1;
      if (response.status === 200) {
        return {
          base,
          probes,
          stop: () => stopServer(child, exited),
          stdout,
          stderr,
        };
      }
    } catch {
      // not listening yet
    }
    await sleep(100);
  }
  child.kill("SIGKILL");
  throw new Error("server did not become healthy in time");
}

async function stopServer(child, exited) {
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
  await exited;
  clearTimeout(timer);
}

async function fetchRoute(base, path, init = {}) {
  const response = await fetch(new URL(path, base), {
    redirect: "manual",
    ...init,
  });
  const body = await response.text();
  return { response, body };
}

const ROUTE_ID = "0f8a9b3c-5d2e-4f60-9a71-2b3c4d5e6f70";

/** The requests to exercise: path, expected template and expected status. */
function requests() {
  const d = expected.digital;
  return [
    { path: "/", template: "/", status: 200 },
    { path: "/healthz", template: "/healthz", status: 200 },
    { path: "/readyz", template: "/readyz", status: expected.readyz },
    {
      path: "/readyz",
      template: "/readyz",
      status: expected.readyz,
      again: true,
    },
    { path: "/app", template: "/app", status: d },
    {
      path: "/app/logs/2019-07-15/print",
      template: "/app/logs/$date/print",
      status: d,
    },
    {
      path: "/app/templates/3f2a1b0c-0000-4000-8000-000000000001",
      template: "/app/templates/$id",
      status: d,
    },
    {
      path: "/app/settings/export",
      template: "/app/settings/export",
      status: d,
    },
    {
      path: "/reset-password?token=CANARYTOKEN",
      template: "/reset-password",
      status: d,
    },
    {
      path: "/sign-in/alice.smith%40example.com",
      template: "other",
      status: d,
    },
    { path: "/BabyAda-2019-07-15", template: "other", status: 200 },
    {
      path: "/api/stripe/webhook",
      template: "/api/stripe/webhook",
      status: expected.webhook,
      method: "POST",
      headers: { "stripe-signature": "t=1,v1=hunter2-secret" },
    },
    {
      path: "/api/auth/alice.smith%40example.com",
      template: "/api/auth/*",
      status: d,
    },
    {
      path: "/",
      template: "/",
      status: 200,
      headers: { "x-request-id": ROUTE_ID.toUpperCase() },
      inboundId: ROUTE_ID,
    },
    {
      path: "/",
      template: "/",
      status: 200,
      headers: {
        "x-request-id": "alice.smith@example.com",
        "user-agent": "BabyAda/2019-07-15",
        cookie: "better-auth.session_token=CANARYTOKEN",
        referer: "https://example.com/app/logs/2019-07-15",
      },
    },
  ];
}

function classifyLines(stdoutText) {
  const records = [];
  const foreign = [];
  for (const raw of stdoutText.split("\n")) {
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
    const knownFrameworkLine =
      line.startsWith("➜") ||
      line.includes("Listening on") ||
      line.includes("Stopping server gracefully") ||
      line.includes("Server closed") ||
      line.startsWith("Press Ctrl+C");
    if (!knownFrameworkLine) {
      foreign.push(line);
    }
  }
  return { records, foreign };
}

function run() {
  console.log(`smoke observability/${scenario}`);

  return freePort()
    .then((port) => startServer(port))
    .then(async (server) => {
      const observed = [];
      for (const request of requests()) {
        const { response, body } = await fetchRoute(server.base, request.path, {
          method: request.method ?? "GET",
          headers: request.headers ?? {},
          body: request.method === "POST" ? "{}" : undefined,
        });
        observed.push({
          request,
          status: response.status,
          body,
          requestId: response.headers.get("x-request-id"),
        });
      }
      // Let the last terminal request line land before the streams are read.
      await sleep(150);
      return { ...server, observed };
    })
    .then(async (server) => {
      // The server is stopped first so its shutdown banner is captured too.
      await server.stop();
      const stdoutText = Buffer.concat(server.stdout).toString("utf8");
      const stderrText = Buffer.concat(server.stderr).toString("utf8");

      // -- line shape ---------------------------------------------------- //
      const { records, foreign } = classifyLines(stdoutText);
      check(
        "no unexpected non-JSON line on stdout",
        foreign.length === 0,
        foreign.slice(0, 3).join(" | "),
      );
      check(
        "every record starts with the SPEC field set in order",
        records.length > 0 &&
          records.every(
            (record) =>
              JSON.stringify(Object.keys(record).slice(0, BASE_KEYS.length)) ===
                JSON.stringify(BASE_KEYS) &&
              ["info", "warn", "error"].includes(record.level) &&
              (record.request_id === null || UUID.test(record.request_id)) &&
              Number.isInteger(record.status) ===
                (record.event === "http.request"),
          ),
      );
      const boot = records.filter((record) => record.event === "app.started");
      check(
        `exactly one app.started boot line with mode ${expected.mode}`,
        boot.length === 1 && boot[0].mode === expected.mode,
        JSON.stringify(boot.map((record) => [record.event, record.mode])),
      );
      check(
        `every record carries the mode label ${expected.mode}`,
        records.every((record) => record.mode === expected.mode),
      );

      // -- per-request correlation --------------------------------------- //
      const requestsLines = records.filter(
        (record) => record.event === "http.request",
      );
      check(
        "one http.request line per request (exercised + startup probes)",
        requestsLines.length === server.observed.length + server.probes,
        `${requestsLines.length} lines for ${server.observed.length} requests + ${server.probes} probe(s)`,
      );
      for (const item of server.observed) {
        const label = `${item.request.method ?? "GET"} ${item.request.path}`;
        check(
          `${label}: real status is the expected ${item.request.status}`,
          item.status === item.request.status,
          `got ${item.status}`,
        );
        const matching = requestsLines.filter(
          (record) => record.request_id === item.requestId,
        );
        check(
          `${label}: x-request-id echoed and names exactly one request line`,
          item.requestId !== null && matching.length === 1,
          `${matching.length} lines for ${item.requestId}`,
        );
        if (matching.length !== 1) {
          continue;
        }
        const line = matching[0];
        check(
          `${label}: logged status/method/template/level match the response`,
          line.status === item.status &&
            line.method === (item.request.method ?? "GET") &&
            line.route_template === item.request.template &&
            line.level === LEVEL_FOR_STATUS(item.status) &&
            Number.isInteger(line.duration_ms) &&
            line.duration_ms >= 0,
          JSON.stringify({
            status: line.status,
            method: line.method,
            route_template: line.route_template,
            level: line.level,
            duration_ms: line.duration_ms,
          }),
        );
      }
      const honoured = server.observed.find((item) => item.request.inboundId);
      check(
        "a canonical inbound request id is honoured (lower-cased)",
        honoured?.requestId === ROUTE_ID,
        String(honoured?.requestId),
      );
      const replaced = server.observed.filter(
        (item) =>
          item.request.headers?.["x-request-id"] && !item.request.inboundId,
      );
      check(
        "a non-UUID inbound request id is replaced by a fresh UUID",
        replaced.every(
          (item) =>
            UUID.test(item.requestId ?? "") &&
            item.requestId !== item.request.headers["x-request-id"],
        ),
        JSON.stringify(replaced.map((item) => item.requestId)),
      );

      // -- readiness transitions ----------------------------------------- //
      const transitions = records.filter(
        (record) => record.event === "readiness.changed",
      );
      check(
        "readiness.changed is written once per outcome, not once per poll",
        transitions.length === 1 &&
          transitions[0].ready === (expected.readyz === 200),
        JSON.stringify(transitions),
      );

      // -- canaries -------------------------------------------------------- //
      const haystack = `${stdoutText}\n${stderrText}`;
      for (const canary of [...CANARIES, ...(expected.canaries ?? [])]) {
        check(
          `no canary ${JSON.stringify(canary)} on any output line`,
          !haystack.includes(canary),
        );
      }

      // -- the auth library's own log calls -------------------------------- //
      // Better Auth's default logger writes "[Better Auth]: …" lines with
      // raw error objects to the console. The runtime instance routes it
      // into the structured logger instead, so the prefix must never appear
      // on either stream, and a call must be one bare record.
      const libraryLines = records.filter(
        (record) => record.event === "auth.library_log",
      );
      if (expected.libraryLog) {
        check(
          `a weak secret is 1–2 structured ${expected.libraryLog.code} lines — never library console text`,
          libraryLines.length >= 1 &&
            libraryLines.length <= 2 &&
            libraryLines.every(
              (record) =>
                record.level === expected.libraryLog.level &&
                record.code === expected.libraryLog.code &&
                Object.keys(record).length === BASE_KEYS.length + 1,
            ),
          JSON.stringify(
            libraryLines.map((record) => [
              record.level,
              record.code,
              Object.keys(record),
            ]),
          ),
        );
      } else {
        check(
          "no auth.library_log line is due in this scenario",
          libraryLines.length === 0,
          JSON.stringify(libraryLines),
        );
      }
      check(
        "no auth-library console text on stdout or stderr",
        !/\[Better Auth\]|\[better-auth\]/i.test(haystack),
      );

      // -- GTM boundary ---------------------------------------------------- //
      const rootBody =
        server.observed.find((item) => item.request.path === "/")?.body ?? "";
      const hasGtm = rootBody.includes(GTM_MARKER) && rootBody.includes(GTM_ID);
      check(
        expected.gtmOnRoot
          ? "cloud / still carries GTM (the route-aware flag is unchanged)"
          : `${scenario} / carries no GTM`,
        hasGtm === expected.gtmOnRoot,
      );
      if (!expected.gtmOnRoot) {
        const htmlBodies = server.observed.filter((item) =>
          item.body.includes("<html"),
        );
        check(
          "no GTM/analytics marker in any served HTML",
          htmlBodies.every(
            (item) =>
              !item.body.includes(GTM_MARKER) &&
              !item.body.includes(GTM_ID) &&
              !item.body.includes("gtag("),
          ),
          `${htmlBodies.length} HTML bodies checked`,
        );
      }

      // -- built bundle carries no telemetry endpoint ---------------------- //
      const bundleFiles = [];
      (function walk(dir) {
        for (const entry of readdirSync(dir)) {
          const full = join(dir, entry);
          if (statSync(full).isDirectory()) {
            walk(full);
          } else if (full.endsWith(".mjs")) {
            bundleFiles.push(full);
          }
        }
      })(join(process.cwd(), ".output", "server"));
      const telemetryEndpoint =
        /ingest\.sentry\.io|sentry\.io\/api|otlp|posthog\.com|api\.mixpanel\.com|api\.amplitude\.com|hotjar\.com|clarity\.ms|dc\.services\.visualstudio\.com|in\.applicationinsights\.azure\.com/i;
      const carriers = bundleFiles.filter((file) =>
        telemetryEndpoint.test(readFileSync(file, "utf8")),
      );
      check(
        "the built server bundle contains no telemetry vendor endpoint",
        carriers.length === 0,
        carriers.join(", "),
      );
    })
    .catch((error) => {
      failures += 1;
      console.error(`  FAIL  smoke could not run — ${error.message}`);
    });
}

run().then(() => {
  console.log(
    `smoke observability/${scenario}: ${passes} passed, ${failures} failed`,
  );
  if (failures > 0) {
    console.error(`RESULT: FAIL (${scenario})`);
    process.exit(1);
  }
  console.log(`RESULT: PASS (${scenario})`);
});

// Security and error-handling evidence on the PRODUCTION build (issue #34;
// AC-16; TR-12; TR-14; SPEC §Error Handling, §Security "Threats and
// controls", §Logs; ADR-002 §1 controls 1–2). The unit and integration
// suites prove each decision in process; this harness proves the WIRE: what
// a caller actually receives, and what the server actually writes to its
// output, on the paths a caller can reach without an account.
//
//   npm run build
//   TEST_DATABASE_URL=postgres://…(a disposable PostgreSQL 16, migrated) \
//     node scripts/e2e/security.mjs [--screenshot-dir DIR]
//
// It spawns the built server itself — twice: the default client-address
// topology, and two trusted proxy hops — because it asserts on the server's
// own stdout and stderr, which an externally started server does not expose.
// The database must be disposable and is this run's own: the harness deletes
// the rate-limiter rows of the addresses and accounts it exercises, and
// renames one table for the duration of one section.
//
//   headers    the TR-14 set on every response class sampled, and no CSP
//              anywhere (#34 adds none: a recorded follow-up).
//   boundary   same-origin and the body bound at the RPC boundary, decided
//              before the framework parses a byte; and a client that stops
//              sending mid-body is answered, not reported as an error.
//   document   an RPC document that is not a JSON object: typed 422, and
//              nothing on stderr (the framework's parser does not catch its
//              own failures).
//   residual   a JSON object that is not a valid framework serialization:
//              the framework's generic 500, pinned with a canary proven
//              absent from the wire and from the log.
//   limiter    HTTP 429 with `retry-after`, and a spoofed `X-Forwarded-For`
//              not refreshing the per-IP bucket (no proxy, and two hops).
//   failure    an exception inside a server function: the typed envelope,
//              one sanitized line, nothing persisted, and no database error
//              text anywhere.
//   browser    a real sign-up and sign-in (the browser's own documents pass
//              the boundary), the open-redirect vectors, and no GTM or
//              Sentry in what a self-host server serves and loads.
//   output     both servers' output as a whole.
//
// What must never appear on stdout or stderr: an address, a password, a
// session cookie, the auth secret, the database URL's credentials, a
// caller-chosen marker, the forged-document canary, a child's nickname, or
// database error text.
// Exit code 0 on PASS, 1 on any FAIL. Needs Chrome (playwright-core), and a
// Node that strips types (23.6+, or 22 with --experimental-strip-types) to
// read the limiter policy from the source module.
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import http from "node:http";
import { createServer, connect } from "node:net";
import { join } from "node:path";
import { parseArgs } from "node:util";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const { values } = parseArgs({
  options: {
    "database-url": { type: "string" },
    "screenshot-dir": { type: "string", default: "/tmp/t34" },
  },
  strict: true,
});

const DATABASE_URL = values["database-url"] ?? process.env.TEST_DATABASE_URL;
if (!DATABASE_URL) {
  console.error(
    "a disposable PostgreSQL 16 URL is required: --database-url or TEST_DATABASE_URL (the schema must already be migrated; the server never migrates)",
  );
  process.exit(2);
}
const screenshotDir = values["screenshot-dir"];
mkdirSync(screenshotDir, { recursive: true });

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

function section(title) {
  console.log(`\n=== ${title} ===`);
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

// -- canaries ---------------------------------------------------------------- //
//
// `[name, value]` pairs. The name is printed at the end; the value must be
// on no output line either server writes.

const RUN = randomUUID();
const canaries = [];
const addCanary = (name, value) => {
  if (value) {
    canaries.push([name, value]);
  }
};

const ACCOUNT = `security.${RUN}@care-log.example`;
const PASSWORD = `Correct-Horse-${RUN}`;
const PROBE_ACCOUNT = `security-db.${RUN}@care-log.example`;
const PROBE_PASSWORD = `Harmonic-Staple-${RUN}`;
const WRONG_PASSWORD = `Wrong-Password-${RUN}`;
addCanary("The account address", ACCOUNT);
addCanary("The account password", PASSWORD);
addCanary("The database-probe account address", PROBE_ACCOUNT);
addCanary("The database-probe account password", PROBE_PASSWORD);
addCanary("The wrong password", WRONG_PASSWORD);

/** A caller-chosen marker placed where request data must never travel. */
const MARK = `LOG-INJECT-${RUN}`;
/** Placed inside forged documents, and written as a child's nickname. */
const CANARY = `CANARY-${RUN}`;
addCanary("The log-injection marker", MARK);
addCanary("The forged-document canary", CANARY);
/** Child nicknames the database-failure section writes (a nickname is at most 40 characters). */
const NICK_FIRST = `Ada-${RUN.slice(0, 8)}`;
const NICK_SECOND = `Bo-${RUN.slice(0, 8)}`;
addCanary("The first child's nickname", NICK_FIRST);
addCanary("The second child's nickname", NICK_SECOND);

// The database URL's own parts. A part too short to be distinctive (a
// three-letter role name turns up inside `app.started`) is not a canary.
const DB_URL = new URL(DATABASE_URL);
for (const [name, part] of [
  ["The database password", decodeURIComponent(DB_URL.password)],
  ["The database user", decodeURIComponent(DB_URL.username)],
  ["The database name", DB_URL.pathname.replace(/^\//, "")],
  ["The database host", DB_URL.host],
]) {
  if (part.length >= 8) {
    addCanary(name, part);
  }
}

// -- servers ----------------------------------------------------------------- //

/**
 * The built server on `port`. `extra` adds or overrides environment (the
 * client-address topology). Stdout and stderr are captured, never printed.
 */
async function startServer({ port, name, extra = {} }) {
  const AUTH_SECRET = randomBytes(48).toString("base64");
  addCanary(`The auth secret of ${name}`, AUTH_SECRET);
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
      DEPLOYMENT_MODE: "selfhost",
      DATABASE_URL,
      AUTH_SECRET,
      APP_URL: `http://127.0.0.1:${port}`,
      ...extra,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => stdout.push(chunk));
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  const exited = new Promise((resolve) => child.once("exit", resolve));

  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error(`${name} exited early with code ${child.exitCode}`);
    }
    try {
      const response = await fetch(`${base}/readyz`);
      if (response.status === 200) {
        return {
          name,
          base,
          port,
          stdout,
          stderr,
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
  throw new Error(`${name} never became ready`);
}

const textOf = (chunks) => Buffer.concat(chunks).toString("utf8");

const isFrameworkBanner = (line) =>
  line.startsWith("➜") ||
  line.includes("Listening on") ||
  line.includes("Stopping server gracefully") ||
  line.includes("Server closed") ||
  line.startsWith("Press Ctrl+C");

/** Every JSON record in `text`; non-JSON, non-banner lines come back too. */
function classify(text) {
  const records = [];
  const foreign = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\u001B\[[0-9;]*[A-Za-z]/g, "").trim();
    if (line === "" || isFrameworkBanner(line)) {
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
    foreign.push(line);
  }
  return { records, foreign };
}

/**
 * The blocks of raw text on stderr, as a reader sees them: a block starts at
 * a line that is not indented and is not a framework banner, and continues
 * over the indented lines that follow it (a stack, and its `cause` chain)
 * and over the closing brace that ends such a chain.
 */
function stderrBlocks(text) {
  const blocks = [];
  let current = null;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\u001B\[[0-9;]*[A-Za-z]/g, "").replace(/\s+$/, "");
    if (line === "") {
      continue;
    }
    if (/^\s/.test(line) || (current !== null && /^[})\]]+$/.test(line))) {
      current?.push(line);
      continue;
    }
    if (isFrameworkBanner(line.trim())) {
      current = null;
      continue;
    }
    current = [line];
    blocks.push(current);
  }
  return blocks;
}

/** The lines of one request, once its terminal `http.request` line exists. */
async function linesOf(server, requestId) {
  const mine = () =>
    classify(textOf(server.stdout)).records.filter(
      (record) => record.request_id === requestId,
    );
  const deadline = Date.now() + 10_000;
  for (;;) {
    const written = mine();
    if (written.some((record) => record.event === "http.request")) {
      const rest = written.filter((record) => record.event !== "http.request");
      return [
        ...written.filter((record) => record.event === "http.request"),
        ...rest,
      ];
    }
    if (Date.now() >= deadline) {
      return written;
    }
    await sleep(50);
  }
}

const eventsOf = (lines) => lines.filter((line) => line.event !== "http.request");

// -- the RPC mount ----------------------------------------------------------- //

/** The server functions this harness calls, by id, read from the build. */
const IDS = {};
for (const file of readdirSync(".output/server/_ssr").filter((name) =>
  name.endsWith(".mjs"),
)) {
  const source = readFileSync(join(".output/server/_ssr", file), "utf8");
  for (const match of source.matchAll(
    /createServerRpc\(\{\s*id:\s*"([0-9a-f]+)",\s*name:\s*"(\w+)"/g,
  )) {
    IDS[match[2]] = match[1];
  }
}

// The framework's own serializer, used exactly as its browser client uses
// it (a transitive dependency of the framework: if it ever stops resolving,
// this harness stops here instead of guessing the wire format).
const require = createRequire(join(process.cwd(), "package.json"));
const { toJSON, fromCrossJSON } = require("seroval");

/** The request document the browser client sends for `data`. */
const encode = (data) => JSON.stringify(toJSON({ data }, { plugins: [] }));

/** `{result} | {error}` of a server-function response document. */
function decode(text) {
  try {
    return fromCrossJSON(JSON.parse(text), { plugins: [] });
  } catch {
    return null;
  }
}

/**
 * What the browser client sends on every server-function call, minus the
 * two a caller can vary: `origin` and `sec-fetch-site` are set per request.
 */
const RPC_HEADERS = {
  "content-type": "application/json",
  "x-tsr-serverfn": "true",
  accept: "application/json",
};

/** A same-origin server-function call over `fetch`, as the browser makes it. */
async function rpc(server, fn, { method = "POST", data, headers = {} } = {}) {
  const response = await fetch(
    new URL(`/_serverFn/${IDS[fn]}`, server.base),
    {
      method,
      redirect: "manual",
      headers: {
        ...RPC_HEADERS,
        origin: server.base,
        "sec-fetch-site": "same-origin",
        ...headers,
      },
      ...(method === "GET" ? {} : { body: encode(data) }),
    },
  );
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers),
    requestId: response.headers.get("x-request-id") ?? null,
    setCookie: response.headers.get("set-cookie"),
    text: await response.text(),
  };
}

/**
 * One request on ONE fresh connection (no keep-alive): a request that
 * violates framing must not desynchronise the next one through a reused
 * socket. `chunked` sends `body` in 8 KB chunks with no length.
 */
function send(
  port,
  { method = "POST", path, headers = {}, body = "", chunked = false, timeoutMs = 15_000 },
) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(value);
      }
    };
    const request = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        agent: false,
        headers: {
          ...headers,
          ...(chunked
            ? { "transfer-encoding": "chunked" }
            : method === "GET"
              ? {}
              : { "content-length": String(Buffer.byteLength(body)) }),
        },
      },
      (response) => {
        const parts = [];
        response.on("data", (part) => parts.push(part));
        response.on("end", () =>
          finish({
            status: response.statusCode,
            headers: response.headers,
            text: Buffer.concat(parts).toString("utf8"),
          }),
        );
        response.on("error", () =>
          finish({ status: "response-error", headers: {}, text: "" }),
        );
      },
    );
    const timer = setTimeout(
      () => request.destroy(new Error("timeout")),
      timeoutMs,
    );
    request.on("error", (error) =>
      finish({ status: `client-error ${error.message}`, headers: {}, text: "" }),
    );
    if (chunked) {
      for (let offset = 0; offset < body.length; offset += 8192) {
        request.write(body.slice(offset, offset + 8192));
      }
      request.end();
    } else {
      request.end(body);
    }
  });
}

/** Decodes a chunked body; null until the terminating chunk has arrived. */
function decodeChunked(buffer) {
  const parts = [];
  let offset = 0;
  for (;;) {
    const lineEnd = buffer.indexOf("\r\n", offset);
    if (lineEnd === -1) {
      return null;
    }
    const size = Number.parseInt(
      buffer.subarray(offset, lineEnd).toString("latin1"),
      16,
    );
    if (!Number.isFinite(size)) {
      return "";
    }
    if (size === 0) {
      return Buffer.concat(parts).toString("utf8");
    }
    if (buffer.length < lineEnd + 2 + size) {
      return null;
    }
    parts.push(buffer.subarray(lineEnd + 2, lineEnd + 2 + size));
    offset = lineEnd + 2 + size + 2;
  }
}

/**
 * A raw socket, for the framings `http.request` cannot produce: a declared
 * length whose body is never sent (`finish: false`), and a body the client
 * stops sending (`abortAfter` bytes, then the socket is destroyed).
 * Resolves with the first response once its body has arrived, or when the
 * connection ends.
 */
function socket(
  port,
  { method = "POST", path, headers = {}, body = "", finish = true, abortAfter = null, timeoutMs = 5000 },
) {
  return new Promise((resolve) => {
    const connection = connect({ host: "127.0.0.1", port });
    let received = Buffer.alloc(0);
    let settled = false;
    const done = (value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      connection.destroy();
      resolve(value);
    };
    const timer = setTimeout(
      () => done({ status: "no response", headers: {}, text: "" }),
      timeoutMs,
    );
    connection.on("error", () =>
      done({ status: "no response", headers: {}, text: "" }),
    );
    connection.on("end", () =>
      done({ status: "closed", headers: {}, text: received.toString("utf8") }),
    );
    connection.on("data", (chunk) => {
      received = Buffer.concat([received, chunk]);
      const end = received.indexOf("\r\n\r\n");
      if (end === -1) {
        return;
      }
      const [statusLine, ...headerLines] = received
        .subarray(0, end)
        .toString("latin1")
        .split("\r\n");
      const responseHeaders = Object.fromEntries(
        headerLines.map((line) => {
          const colon = line.indexOf(":");
          return [
            line.slice(0, colon).trim().toLowerCase(),
            line.slice(colon + 1).trim(),
          ];
        }),
      );
      const status = Number(statusLine.split(" ")[1]);
      const rest = received.subarray(end + 4);
      let text;
      if (/chunked/i.test(responseHeaders["transfer-encoding"] ?? "")) {
        text = decodeChunked(rest);
        if (text === null) {
          return;
        }
      } else {
        const length = Number(responseHeaders["content-length"] ?? 0);
        if (received.length < end + 4 + length) {
          return;
        }
        text = rest.subarray(0, length).toString("utf8");
      }
      done({ status, headers: responseHeaders, text });
    });
    connection.on("connect", () => {
      const head =
        `${method} ${path} HTTP/1.1\r\n` +
        Object.entries({
          host: `127.0.0.1:${port}`,
          "connection": "close",
          ...headers,
        })
          .map(([name, value]) => `${name}: ${value}\r\n`)
          .join("") +
        "\r\n";
      if (abortAfter !== null) {
        connection.write(head + body.slice(0, abortAfter));
        setTimeout(() => {
          connection.destroy();
          done({ status: "aborted by client", headers: {}, text: "" });
        }, 150);
        return;
      }
      connection.write(head + body);
      if (finish) {
        connection.end();
      }
    });
  });
}

// -- assertions -------------------------------------------------------------- //

/** The TR-14 set, exactly, and no CSP. */
function tr14(headers) {
  return (
    headers["x-content-type-options"] === "nosniff" &&
    headers["referrer-policy"] === "strict-origin-when-cross-origin" &&
    headers["x-frame-options"] === "DENY" &&
    !("content-security-policy" in headers)
  );
}

const tr14Detail = (headers) =>
  `nosniff=${headers["x-content-type-options"] ?? null} referrer-policy=${headers["referrer-policy"] ?? null} frames=${headers["x-frame-options"] ?? null} csp=${headers["content-security-policy"] ?? null}`;

/**
 * A typed envelope from the boundary: the status, the code, the message, and
 * the standard headers. Resolves the parsed body.
 */
function expectEnvelope(label, response, status, code, message) {
  let body = null;
  try {
    body = JSON.parse(response.text);
  } catch {
    // not JSON: reported below
  }
  check(
    label,
    response.status === status &&
      body?.ok === false &&
      body?.error?.code === code &&
      body?.error?.message === message &&
      Object.keys(body?.error ?? {}).join() === "code,message" &&
      tr14(response.headers) &&
      response.headers["cache-control"] === "no-store" &&
      response.headers["content-type"] === "application/json",
    `status ${response.status}; body ${response.text.slice(0, 150)}; ${tr14Detail(response.headers)}; cache-control=${response.headers["cache-control"] ?? null}`,
  );
  return body;
}

const TOO_LARGE = "Request body too large.";
const NOT_JSON = "Request payload must be a JSON object.";
const NOT_ALLOWED = "Request origin is not allowed.";

const limitKey = (scope, identifier) =>
  createHash("sha256").update(`${scope}:${identifier}`).digest("hex");

/** Deletes the limiter rows of exactly this run's own addresses and accounts. */
async function resetLimits(pool, keys) {
  await pool.query("DELETE FROM rate_limit WHERE key = ANY($1)", [keys]);
}

/**
 * Clears the sign-up and sign-in budgets of this address and of `account`,
 * both spent by earlier sections and by earlier runs of this harness
 * against the same database. Scoped to those keys and nothing else.
 */
async function resetAuthBudgets(pool, account) {
  await resetLimits(
    pool,
    ["sign-up", "sign-in"].flatMap((action) => [
      limitKey(`${action}:ip`, "127.0.0.1"),
      limitKey(`${action}:id`, account),
    ]),
  );
}

// -- forged documents -------------------------------------------------------- //

/** A seroval string node and object node, hand-built. */
const node = {
  string: (value) => ({ t: 1, s: value }),
  object: (index, keys, values) => ({ t: 10, i: index, p: { k: keys, v: values }, o: 0 }),
};
const documentOf = (root) => JSON.stringify({ t: root, f: 127, m: [] });

/** A valid document `{ data: { nickname } }` sized to exactly `bytes`. */
function sizedDocument(bytes) {
  const withOne = documentOf(
    node.object(0, ["data"], [node.object(1, ["nickname"], [node.string("x")])]),
  );
  const padding = bytes - withOne.length;
  if (padding < 0) {
    throw new Error(`cannot build a document of ${bytes} bytes`);
  }
  return documentOf(
    node.object(0, ["data"], [
      node.object(1, ["nickname"], [node.string("x".repeat(padding + 1))]),
    ]),
  );
}

// -- the sections ------------------------------------------------------------ //

async function headersSection(server) {
  const sheet = await (await fetch(new URL("/", server.base))).text();
  const stylesheet =
    sheet.match(/<link[^>]*rel="stylesheet"[^>]*href="([^"]+)"/)?.[1] ?? null;
  const script = sheet.match(/<script[^>]*src="([^"]+)"/)?.[1] ?? null;
  check(
    "the free sheet references one stylesheet and one script (sampled below)",
    Boolean(stylesheet && script),
    `${stylesheet} ${script}`,
  )

  // `[label, path, isAsset]`: a static asset is served outside the request
  // log (issue #33: it carries no request id); everything else carries one.
  const samples = [
    ["the free sheet", "/", false],
    ["a stylesheet asset", stylesheet, true],
    ["a script asset", script, true],
    ["an auth page", "/sign-in", false],
    ["the sign-up page", "/sign-up", false],
    ["the app redirect", "/app", false],
    ["the export redirect", "/app/settings/export", false],
    ["the always-gated auth API", "/api/auth/get-session", false],
    ["the webhook (never served in self-host)", "/api/stripe/webhook", false],
    ["an unknown digital subpath", "/app/nowhere", false],
    ["liveness", "/healthz", false],
    ["readiness", "/readyz", false],
  ];
  for (const [label, path, isAsset] of samples) {
    if (!path) {
      continue;
    }
    const response = await fetch(new URL(path, server.base), {
      redirect: "manual",
    });
    await response.arrayBuffer();
    const headers = Object.fromEntries(response.headers);
    check(
      `${label}: TR-14, no CSP${isAsset ? "" : ", a request id"} (${response.status})`,
      tr14(headers) && (isAsset || UUID.test(headers["x-request-id"] ?? "")),
      `${tr14Detail(headers)} request-id=${headers["x-request-id"] ?? null}`,
    );
  }
  // The one stricter rule: a marketing document keeps the page's address to
  // itself, is never stored, and is still frame-denied and nosniff.
  const withdraw = await fetch(new URL("/marketing/withdraw", server.base), {
    redirect: "manual",
  });
  await withdraw.arrayBuffer();
  const withdrawHeaders = Object.fromEntries(withdraw.headers);
  check(
    "the marketing withdraw page: `no-referrer`, `no-store`, nosniff, frame-denied, no CSP",
    withdrawHeaders["referrer-policy"] === "no-referrer" &&
      withdrawHeaders["cache-control"] === "no-store" &&
      withdrawHeaders["x-content-type-options"] === "nosniff" &&
      withdrawHeaders["x-frame-options"] === "DENY" &&
      !("content-security-policy" in withdrawHeaders),
    `${tr14Detail(withdrawHeaders)} cache-control=${withdrawHeaders["cache-control"] ?? null}`,
  );
  // A boundary rejection is a response class of its own.
  const refused = await send(server.port, {
    path: `/_serverFn/${IDS.createChildFn}`,
    headers: { ...RPC_HEADERS, origin: "https://evil.example" },
    body: "{}",
  });
  expectEnvelope("a boundary rejection (foreign origin): 403 FORBIDDEN", refused, 403, "FORBIDDEN", NOT_ALLOWED);
  // The boundary is the RPC mount only: the same body elsewhere is not its
  // business (the free route keeps its own behaviour).
  const elsewhere = await send(server.port, {
    path: "/",
    headers: { origin: "https://evil.example", "content-type": "application/json" },
    body: "not json at all",
  });
  check(
    "a foreign-origin non-JSON POST to `/` is NOT answered by the boundary",
    elsewhere.status !== 422 && !elsewhere.text.includes(NOT_JSON) && !elsewhere.text.includes(NOT_ALLOWED),
    `status ${elsewhere.status}`,
  );
}

async function boundarySection(server) {
  const path = `/_serverFn/${IDS.createChildFn}`;
  const CAP = 64 * 1024;
  const atCap = sizedDocument(CAP);
  const overCap = sizedDocument(CAP + 1);
  check(
    "(probe sizes are exact: 65536 and 65537 bytes)",
    Buffer.byteLength(atCap) === CAP && Buffer.byteLength(overCap) === CAP + 1,
  );

  // -- same-origin, decided before any byte of the body is read ----------- //
  const refusals = [
    ["no origin at all", {}],
    ["a foreign origin", { origin: "https://evil.example" }],
    ["a look-alike origin", { origin: `${server.base}.evil.example` }],
    ["a scheme downgrade", { origin: server.base.replace("http:", "https:") }],
    ["an opaque origin", { origin: "null" }],
    ["a foreign referer and no origin", { referer: "https://evil.example/app" }],
    ["`Sec-Fetch-Site: cross-site`", { origin: server.base, "sec-fetch-site": "cross-site" }],
    ["`Sec-Fetch-Site: same-site`", { origin: server.base, "sec-fetch-site": "same-site" }],
    ["`Sec-Fetch-Site: none`", { origin: server.base, "sec-fetch-site": "none" }],
    ["`Sec-Fetch-Site: SAME-ORIGIN` (compared exactly)", { origin: server.base, "sec-fetch-site": "SAME-ORIGIN" }],
  ];
  for (const [label, extra] of refusals) {
    const response = await send(server.port, {
      path,
      headers: { ...RPC_HEADERS, ...extra },
      body: atCap,
    });
    const body = expectEnvelope(
      `POST with ${label}: 403 FORBIDDEN`,
      response,
      403,
      "FORBIDDEN",
      NOT_ALLOWED,
    );
    check(
      `POST with ${label}: the rejection names no origin`,
      body !== null && !/evil\.example|127\.0\.0\.1|null"/.test(response.text),
      response.text.slice(0, 150),
    );
  }
  // A declared over-cap body that is never sent: the refusal can only arrive
  // if the body was never waited for.
  const neverSent = await socket(server.port, {
    path,
    headers: { ...RPC_HEADERS, origin: "https://evil.example", "content-length": String(CAP + 1) },
    finish: false,
  });
  expectEnvelope(
    "a foreign origin with a body that never arrives: 403, read without the body",
    neverSent,
    403,
    "FORBIDDEN",
    NOT_ALLOWED,
  );

  // -- what passes the boundary reaches the handler ----------------------- //
  // Every browser sends `Origin` on a same-origin POST; the boundary and
  // the handler guard behind it require the same two things.
  for (const [label, extra] of [
    ["the APP_URL origin", { origin: server.base }],
    ["the APP_URL origin and `Sec-Fetch-Site: same-origin`", { origin: server.base, "sec-fetch-site": "same-origin" }],
    ["the Referer origin and no Origin", { referer: `${server.base}/sign-in?return=%2Fapp` }],
  ]) {
    const response = await send(server.port, {
      path,
      headers: { ...RPC_HEADERS, ...extra },
      body: encode({ nickname: CANARY }),
    });
    const result = decode(response.text)?.result;
    check(
      `POST with ${label}: passes the boundary and reaches the handler (UNAUTHENTICATED, no data echoed)`,
      response.status === 200 &&
        result?.ok === false &&
        result.error.code === "UNAUTHENTICATED" &&
        !response.text.includes(CANARY),
      `status ${response.status}; ${response.text.slice(0, 150)}`,
    );
  }
  // The two layers agree: a same-origin `Sec-Fetch-Site` does not excuse a
  // missing or foreign Origin. Both layers answer the same typed 403, so
  // the response alone cannot tell which one refused — whether the body was
  // read first can: the 403 below arrives while a body within the cap is
  // still withheld. Were the boundary to admit the request, the server
  // would sit waiting for that body instead of answering.
  for (const [label, extra] of [
    ["`Sec-Fetch-Site: same-origin` and no Origin", { "sec-fetch-site": "same-origin" }],
    ["`Sec-Fetch-Site: same-origin` under a foreign Origin", { "sec-fetch-site": "same-origin", origin: "https://evil.example" }],
  ]) {
    const withheld = await socket(server.port, {
      path,
      headers: { ...RPC_HEADERS, "content-length": "1000", ...extra },
      finish: false,
    });
    expectEnvelope(
      `POST with ${label}: 403 from the boundary, while its body is still withheld`,
      withheld,
      403,
      "FORBIDDEN",
      NOT_ALLOWED,
    );
  }
  for (const [label, extra, refused] of [
    ["a foreign origin", { origin: "https://evil.example" }, true],
    ["`Sec-Fetch-Site: cross-site`", { "sec-fetch-site": "cross-site" }, true],
    ["no origin", {}, true],
    ["the APP_URL origin", { origin: server.base }, false],
    ["the APP_URL origin and `Sec-Fetch-Site: same-origin`", { origin: server.base, "sec-fetch-site": "same-origin" }, false],
  ]) {
    const response = await send(server.port, {
      method: "GET",
      path: `/_serverFn/${IDS.getAppGate}`,
      headers: { "x-tsr-serverfn": "true", accept: "application/json", ...extra },
    });
    if (refused) {
      expectEnvelope(`GET with ${label}: 403 (a cross-site read cannot ride the session)`, response, 403, "FORBIDDEN", NOT_ALLOWED);
    } else {
      check(
        `GET with ${label}: passes the boundary (200)`,
        response.status === 200 && UUID.test(response.headers["x-request-id"] ?? ""),
        `status ${response.status}`,
      );
    }
  }

  // -- the body bound at read time ----------------------------------------- //
  const sameOrigin = { ...RPC_HEADERS, origin: server.base };
  expectEnvelope("a declared 64 KB+1 body: 422, too large", await send(server.port, { path, headers: sameOrigin, body: overCap }), 422, "VALIDATION", TOO_LARGE);

  const unread = await socket(server.port, {
    path,
    headers: { ...sameOrigin, "content-length": String(CAP + 1) },
    finish: false,
  });
  expectEnvelope("a declared 64 KB+1 body that never arrives: 422, read without a byte", unread, 422, "VALIDATION", TOO_LARGE);

  expectEnvelope(
    "a chunked 72 KB body (no Content-Length): 422, too large",
    await send(server.port, {
      path,
      headers: sameOrigin,
      body: documentOf(node.object(0, ["data"], [node.string("a".repeat(72 * 1024))])),
      chunked: true,
    }),
    422,
    "VALIDATION",
    TOO_LARGE,
  );

  // -- a client that stops sending mid-body -------------------------------- //
  // Not an attack: a user closing a tab, a phone losing signal. Before
  // #34 the stream's rejection escaped to the framework, which wrote a raw
  // 36-line `Error: aborted` to stderr and recorded a 500 for it.
  const stderrBefore = textOf(server.stderr).length;
  const serverErrors = () =>
    classify(textOf(server.stdout)).records.filter(
      (record) => record.event === "http.request" && record.status >= 500,
    ).length;
  const errorsBefore = serverErrors();
  const firstChunk = `${(8 * 1024).toString(16)}\r\n${"a".repeat(8 * 1024)}\r\n`;
  for (const [label, framing, body, abortAfter] of [
    ["a chunked body abandoned after its first 8 KB", { "transfer-encoding": "chunked" }, firstChunk, firstChunk.length],
    ["a declared 4000-byte body abandoned after 1000 bytes", { "content-length": "4000" }, "a".repeat(4000), 1000],
  ]) {
    const outcome = await socket(server.port, {
      path,
      headers: {
        "content-type": "application/json",
        "x-tsr-serverfn": "true",
        origin: server.base,
        ...framing,
      },
      body,
      abortAfter,
    });
    check(`(probe) ${label}: the client went away`, outcome.status === "aborted by client", String(outcome.status));
  }
  await sleep(500);
  check(
    "a client that stops sending leaves nothing on stderr",
    textOf(server.stderr).length === stderrBefore,
    `${textOf(server.stderr).length - stderrBefore} bytes`,
  );
  check(
    "a client that stops sending records no 5xx",
    serverErrors() === errorsBefore,
    `${serverErrors() - errorsBefore} new`,
  );

  const exact = await send(server.port, { path, headers: sameOrigin, body: atCap });
  check(
    "a 64 KB document: passes the bound and reaches the handler",
    exact.status === 200 && decode(exact.text)?.result?.error?.code === "UNAUTHENTICATED",
    `status ${exact.status}; ${exact.text.slice(0, 120)}`,
  );
}

/** Documents that are refused as "not a JSON object". */
async function documentSection(server) {
  const path = `/_serverFn/${IDS.createChildFn}`;
  const before = textOf(server.stderr).length;
  const echoed = [];

  const bodies = [
    ["not JSON", `${MARK} 0123456789 zzzzzzzzzzzzzzzzz`, "application/json"],
    ["truncated JSON", `{"data":{"nickname":"${MARK}"`, "application/json"],
    ["empty and declared JSON", "", "application/json"],
    ["`null`", "null", "application/json"],
    ["a number", "5", "application/json"],
    ["a string", `"${MARK}"`, "application/json"],
    ["a boolean", "true", "application/json"],
    ["an array", "[]", "application/json"],
    ["an array of objects", `[{"nickname":"${MARK}"}]`, "application/json"],
    ["a malformed multipart body", `--x\nContent-Disposition: form-data; name="data"\n\n${MARK}\n`, "multipart/form-data; boundary=x"],
    ["a form body", `nickname=${MARK}`, "application/x-www-form-urlencoded"],
    ["well-formed JSON under `text/plain`", `{"data":{"nickname":"${MARK}"}}`, "text/plain"],
    ["well-formed JSON with no content type", `{"data":{"nickname":"${MARK}"}}`, null],
  ];
  for (const [label, body, contentType] of bodies) {
    const response = await send(server.port, {
      path,
      headers: {
        "x-tsr-serverfn": "true",
        origin: server.base,
        ...(contentType ? { "content-type": contentType } : {}),
      },
      body,
    });
    echoed.push(response.text);
    expectEnvelope(`a body that is ${label}: 422`, response, 422, "VALIDATION", NOT_JSON);
  }
  for (const [label, payload] of [
    ["malformed", `{${MARK}`],
    ["`null`", "null"],
    ["a number", "5"],
    ["an array", "[]"],
    ["a string", `"${MARK}"`],
  ]) {
    const response = await send(server.port, {
      method: "GET",
      path: `/_serverFn/${IDS.getAppGate}?payload=${encodeURIComponent(payload)}`,
      headers: { "x-tsr-serverfn": "true", origin: server.base },
    });
    echoed.push(response.text);
    expectEnvelope(`a GET payload that is ${label}: 422`, response, 422, "VALIDATION", NOT_JSON);
  }
  check(
    "no refused document is echoed back",
    echoed.every((text) => !text.includes(MARK)),
    echoed.find((text) => text.includes(MARK))?.slice(0, 120),
  );
  const accepted = await send(server.port, {
    method: "GET",
    path: `/_serverFn/${IDS.getAppGate}?payload=${encodeURIComponent(encode({}))}`,
    headers: { ...RPC_HEADERS, origin: server.base },
  });
  check(
    "a GET payload that is a JSON object: passes the boundary",
    accepted.status !== 422,
    `status ${accepted.status}`,
  );
  await sleep(200);
  check(
    "refusing them wrote nothing to stderr",
    textOf(server.stderr).length === before,
    `${textOf(server.stderr).length - before} bytes`,
  );
}

/**
 * Documents that ARE JSON objects but not valid framework serializations.
 * Resolves the number of stack blocks the framework wrote to stderr, which
 * the whole-output check expects to be all it ever wrote.
 */
async function residualSection(server) {
  const before = textOf(server.stderr).length;
  const path = `/_serverFn/${IDS.createChildFn}`;
  const sameOrigin = { ...RPC_HEADERS, origin: server.base };

  const forged = [
    ["an unknown type tag", documentOf({ t: 999 })],
    ["a non-numeric tag", documentOf({ t: CANARY })],
    ["a forged error node carrying the canary", documentOf(node.object(0, ["data"], [{ t: 25, i: 1, s: { message: node.string(CANARY) }, c: CANARY }]))],
    ["a plain JSON object carrying the canary", JSON.stringify({ data: { nickname: CANARY } })],
    ["an empty object", "{}"],
  ];
  const responses = [];
  for (const [label, body] of forged) {
    const response = await send(server.port, { path, headers: sameOrigin, body });
    responses.push(response.text);
    check(
      `a JSON object that is ${label}: the framework's generic 500, no request data on the wire`,
      response.status === 500 && response.text.includes("Seroval Error") && !response.text.includes(CANARY) && tr14(response.headers),
      `status ${response.status}; ${response.text.slice(0, 120)}; ${tr14Detail(response.headers)}`
    );
  }
  const getByPayload = await send(server.port, {
    method: "GET",
    path: `/_serverFn/${IDS.getAppGate}?payload=%7B%7D`,
    headers: sameOrigin,
  });
  responses.push(getByPayload.text);
  check(
    "the same through a GET payload: the framework's generic 500",
    getByPayload.status === 500 && getByPayload.text.includes("Seroval Error"),
    `status ${getByPayload.status}`,
  );
  check(
    "the forged canary is on none of the responses",
    responses.every((text) => !text.includes(CANARY)),
  );

  // Structurally valid documents are handed to the handler.
  for (const [label, body, expected] of [
    ["a string at the top", documentOf(node.string(CANARY)), "UNAUTHENTICATED"],
    ["an object with an unknown key", documentOf(node.object(0, ["data"], [node.object(1, ["nickname", CANARY], [node.string("x"), node.string(CANARY)])])), "UNAUTHENTICATED"],
  ]) {
    const response = await send(server.port, { path, headers: sameOrigin, body });
    check(
      `a valid document that is ${label}: reaches the handler (${expected})`,
      response.status === 200 && decode(response.text)?.result?.error?.code === expected,
      `status ${response.status}`,
    );
  }

  await sleep(300);
  const written = stderrBlocks(textOf(server.stderr).slice(before.length));
  check(
    `the residual is exactly the recorded one: ${forged.length + 1} refusals, and nothing on stderr but the framework's deserializer stacks`,
    written.length === forged.length + 1 && written.every((block) => block[0].startsWith("SerovalDeserializationError: ")),
    `${written.length} blocks: ${written.map((block) => block[0].slice(0, 60)).join(" | ")}`,
  );
  check(
    "the stack traces carry no request data",
    textOf(server.stderr).slice(before.length).includes(CANARY) === false,
  );
  const health = await fetch(new URL("/healthz", server.base));
  check("the server is still serving after all of it", health.status === 200);
  return forged.length + 1;
}

async function limiterSection(pool, { primary, proxied }) {
  const { RATE_LIMIT_POLICIES } = await import("../../src/server/auth/rate-limit.ts");
  const ipPolicy = RATE_LIMIT_POLICIES["sign-in"].ip;
  const PEER = "127.0.0.1";

  /** One sign-in attempt for an address that has no account. */
  const attempt = (server, index, forwardedFor) =>
    send(server.port, {
      path: `/_serverFn/${IDS.signIn}`,
      headers: {
        ...RPC_HEADERS,
        origin: server.base,
        ...(forwardedFor ? { "x-forwarded-for": forwardedFor } : {}),
      },
      body: encode({
        email: `nobody-${index}.${RUN}@care-log.example`,
        password: WRONG_PASSWORD,
      }),
    });

  /** Spends one per-IP budget; resolves the responses, the over-limit one last. */
  const spend = async (server, forwardedForFor) => {
    const responses = [];
    for (let index = 1; index <= ipPolicy.limit + 1; index += 1) {
      responses.push(await attempt(server, index, forwardedForFor?.(index)));
    }
    return responses;
  };

  /** The over-limit response is the 429 the SPEC's row requires. */
  const expectLimit = (label, responses) => {
    const within = responses.slice(0, ipPolicy.limit);
    const last = responses[ipPolicy.limit];
    const retryAfter = Number(last.headers["retry-after"]);
    check(
      `${label}: attempts 1–${ipPolicy.limit} are answered 200`,
      within.every((response) => response.status === 200),
      within.map((response) => response.status).join(),
    );
    check(
      `${label}: attempt ${ipPolicy.limit + 1} is HTTP 429 with a retry hint`,
      last.status === 429 &&
        Number.isInteger(retryAfter) &&
        retryAfter >= 1 &&
        retryAfter <= ipPolicy.windowSeconds &&
        JSON.parse(last.text).error?.code === "RATE_LIMITED" &&
        tr14(last.headers) &&
        last.headers["cache-control"] === "no-store",
      `status ${last.status}; retry-after=${last.headers["retry-after"] ?? null}; ${last.text.slice(0, 130)}`,
    );
    return last;
  };

  // -- no proxy configured: the socket address is the client --------------- //
  await resetLimits(pool, [limitKey("sign-in:ip", PEER)]);
  let counter = 0;
  const limited = expectLimit(
    "no proxy, a fresh spoofed `X-Forwarded-For` on every attempt",
    await spend(primary, () => `203.0.113.${(counter += 1)}`),
  );
  const lines = await linesOf(primary, limited.headers["x-request-id"]);
  check(
    "no proxy: the 429 is one request — its request line (429) and `auth.signin_failed` (rate_limited)",
    lines.length === 2 &&
      lines[0]?.event === "http.request" &&
      lines[0]?.status === 429 &&
      lines[1]?.event === "auth.signin_failed" &&
      lines[1]?.reason === "rate_limited",
    JSON.stringify(lines),
  );
  const again = await attempt(primary, 500, "203.0.113.250");
  check(
    "no proxy: yet another spoofed header does not refresh the bucket (still 429)",
    again.status === 429,
    `status ${again.status}`,
  );

  // -- two trusted hops: the second entry from the right is the client ----- //
  const PROXY_CLIENT = "198.51.100.7";
  await resetLimits(pool, [limitKey("sign-in:ip", PEER), limitKey("sign-in:ip", PROXY_CLIENT)]);
  await expectLimit("two hops, no header at all", await spend(proxied, null));
  const short = await attempt(proxied, 501, "198.51.100.9");
  check(
    "two hops: a header with fewer entries than hops falls back to the socket address (already spent)",
    short.status === 429,
    `status ${short.status}`,
  );
  counter = 0;
  expectLimit(
    "two hops, the client-chosen leftmost entry changed on every attempt",
    await spend(proxied, () => `203.0.113.${(counter += 100)}, ${PROXY_CLIENT}, 10.0.0.6`),
  );
  const fresh = await attempt(proxied, 777, `203.0.113.9, 198.51.100.8, 10.0.0.6`);
  check(
    "two hops: an address the proxies have not spent is answered 200 (the right entry is the bucket)",
    fresh.status === 200,
    `status ${fresh.status}`,
  );
}

async function failureSection(pool, server) {
  const path = `/_serverFn/${IDS.createChildFn}`;
  const headers = () => ({ ...RPC_HEADERS, origin: server.base });

  // An account and a session, created the way the browser creates them. The
  // sign-in budget of this address was spent by the limiter section; the
  // sign-up budget, by earlier runs against the same database.
  await resetAuthBudgets(pool, PROBE_ACCOUNT);
  const signedUp = await rpc(server, "signUp", {
    data: { email: PROBE_ACCOUNT, password: PROBE_PASSWORD },
  });
  check(
    "an account is created through the boundary (200, ok)",
    signedUp.status === 200 && decode(signedUp.text)?.result?.ok === true,
    `status ${signedUp.status}; ${signedUp.text.slice(0, 120)}`,
  );
  const signedIn = await rpc(server, "signIn", {
    data: { email: PROBE_ACCOUNT, password: PROBE_PASSWORD },
  });
  const cookie = (signedIn.setCookie ?? "").split(";")[0];
  addCanary("The session cookie", cookie.split("=")[1] ?? "");
  check(
    "a session is minted (200, ok, a session cookie)",
    signedIn.status === 200 && decode(signedIn.text)?.result?.ok === true && /=.+/.test(cookie),
    `status ${signedIn.status}; ${signedIn.text.slice(0, 120)}`,
  );

  const FIRST = NICK_FIRST;
  const SECOND = NICK_SECOND;
  const create = (nickname) =>
    send(server.port, {
      path,
      headers: { ...headers(), cookie },
      body: encode({ nickname }),
    });
  const list = () =>
    send(server.port, {
      method: "GET",
      path: `/_serverFn/${IDS.listChildrenFn}`,
      headers: { ...headers(), cookie },
    });
  const baseline = await create(FIRST);
  check(
    "with the database intact: the write succeeds (ok)",
    baseline.status === 200 && decode(baseline.text)?.result?.ok === true,
    `status ${baseline.status}; ${baseline.text.slice(0, 140)}`,
  );

  // The failure: from here on, every insert into the child table raises a
  // database error that carries request data (the nickname being written).
  // The schema stays intact on purpose — taking the table away instead is
  // caught one layer earlier, by the readiness check, which refuses the
  // request fail-closed with a 503 before the handler is reached.
  await pool.query(`
    CREATE OR REPLACE FUNCTION security_harness_fail_insert() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'relation "child_profile" does not exist (SQLSTATE 42P01) value=%', NEW.nickname
          USING ERRCODE = '42P01';
      END;
    $$ LANGUAGE plpgsql`);
  await pool.query(
    "CREATE TRIGGER security_harness_fail_insert BEFORE INSERT ON child_profile FOR EACH ROW EXECUTE FUNCTION security_harness_fail_insert()",
  );
  let failed;
  let during;
  try {
    failed = await create(SECOND);
    during = await list();
  } finally {
    await pool.query(
      "DROP TRIGGER IF EXISTS security_harness_fail_insert ON child_profile",
    );
    await pool.query("DROP FUNCTION IF EXISTS security_harness_fail_insert()");
  }

  const failedResult = decode(failed.text)?.result;
  check(
    "the failing write answers the typed INTERNAL envelope — HTTP 200 carrying the envelope, a generic message",
    failed.status === 200 &&
      failedResult?.ok === false &&
      failedResult.error.code === "INTERNAL" &&
      failedResult.error.message === "Something went wrong. Try again." &&
      Object.keys(failedResult.error).join() === "code,message",
    `status ${failed.status}; ${failed.text.slice(0, 170)}`,
  );
  // What the framework does with an exception it is given instead: it
  // serializes it into this same HTTP 200 response, and a failed query's
  // message is `Failed query: <statement> params: <bound values>`.
  check(
    "the failure puts no statement, no parameter value and no SQLSTATE on the wire",
    !failed.text.includes(SECOND) &&
      !failed.text.includes("Failed query") &&
      !failed.text.includes("child_profile") &&
      !failed.text.includes("42P01") &&
      !failed.text.includes("params:"),
    failed.text.slice(0, 170),
  );
  const lines = await linesOf(server, failed.headers["x-request-id"]);
  const events = eventsOf(lines);
  check(
    "the failing write leaves exactly one sanitized line — server_function.failed INTERNAL — under its request id",
    lines.length === 2 &&
      lines[0]?.event === "http.request" &&
      lines[0]?.status === 200 &&
      events.length === 1 &&
      events[0]?.event === "server_function.failed" &&
      events[0]?.code === "INTERNAL" &&
      Object.keys(events[0]).filter((key) => !BASE_KEYS.includes(key)).join() ===
        "code",
    JSON.stringify(events),
  );
  check(
    "the failed write persisted nothing: the list still holds only the first child",
    during.status === 200 &&
      decode(during.text)?.result?.ok === true &&
      during.text.split(NICK_FIRST).length === 2 &&
      !during.text.includes(NICK_SECOND),
    `status ${during.status}; ${during.text.slice(0, 140)}`,
  );

  const recovered = await create(SECOND);
  const after = await list();
  check(
    "with the database back: the write succeeds, and the list holds both",
    recovered.status === 200 &&
      decode(recovered.text)?.result?.ok === true &&
      decode(after.text)?.result?.ok === true &&
      after.text.split(NICK_FIRST).length === 2 &&
      after.text.split(NICK_SECOND).length === 2,
    `status ${recovered.status}; ${after.text.slice(0, 140)}`,
  );
}

// -- the browser ------------------------------------------------------------- //

/** Sentry code, anywhere in served content. */
const SENTRY = /sentry\.io|@sentry\/|Sentry\.init|browserTracing/i;
/** GTM as it appears in a document or on the wire: a script tag, or a bootstrap. */
const GTM_IN_DOCUMENT = /googletagmanager\.(?:com|org)|GTM-[A-Z0-9]{4,}/;
/**
 * Hosts an analytics or error-reporting vendor would be reached on. Google
 * Fonts is not among them: the free sheet's web fonts are part of the
 * committed styling baseline (ADR-001) and are not this harness's subject.
 */
const ANALYTICS_HOST =
  /googletagmanager|google-analytics|analytics\.google|doubleclick|sentry|hotjar|mixpanel|segment\.|amplitude|posthog|fullstory|clarity\.ms/i;

/** Waits for the next server-function POST the page makes. */
const nextServerFunctionPost = (page) =>
  page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname.startsWith("/_serverFn/"),
    { timeout: 30_000 },
  );

/** The keys every catalog record carries whatever the event. */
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

async function browserSection(pool, server, browser, otherOrigin) {
  const { newPage } = browser;
  const origin = new URL(server.base).origin;
  const signInKeys = () => [
    limitKey("sign-in:ip", "127.0.0.1"),
    limitKey("sign-in:id", ACCOUNT),
  ];

  // A real sign-up and a real sign-in: the browser's own request documents
  // (the framework client's serialization) must pass the boundary.
  await resetAuthBudgets(pool, ACCOUNT);
  const pageAccount = await newPage();
  await pageAccount.goto(`${server.base}/sign-up`, { waitUntil: "load" });
  await pageAccount.fill("#email", ACCOUNT);
  await pageAccount.fill("#password", PASSWORD);
  const signedUp = nextServerFunctionPost(pageAccount);
  await pageAccount.click("button[type=submit]");
  const signUpResponse = await signedUp;
  await sleep(500);
  check(
    "a real sign-up: the browser's document passes the boundary (200)",
    signUpResponse.status() === 200,
    `status ${signUpResponse.status()}`,
  );
  await pageAccount.context().close();

  /** Signs `ACCOUNT` in on a fresh context opened at `path`; resolves where it lands. */
  const signInFrom = async (path, shot) => {
    await resetLimits(pool, signInKeys());
    const page = await newPage();
    await page.goto(`${server.base}${path}`, { waitUntil: "load" });
    if (shot) {
      await page.screenshot({ path: join(screenshotDir, `${shot}-form.png`) });
    }
    await page.fill("#email", ACCOUNT);
    await page.fill("#password", PASSWORD);
    const posted = nextServerFunctionPost(page);
    await page.click("button[type=submit]");
    const response = await posted;
    let left = true;
    try {
      await page.waitForURL(
        (url) => new URL(url).pathname !== "/sign-in",
        { timeout: 20_000 },
      );
    } catch {
      left = false;
    }
    const landed = new URL(page.url());
    const html = left ? await page.content() : "";
    // Where the page was when the wait ran out, for a sign-in that did not leave.
    const shown = left ? "" : ` (the page was at ${page.url().slice(0, 80)})`;
    if (shot && left) {
      await page.screenshot({
        path: join(screenshotDir, `${shot}-landed.png`),
        fullPage: true,
      });
    }
    await page.context().close();
    return { status: response.status(), left, landed, html, shown };
  };

  const first = await signInFrom("/sign-in", "sign-in");
  check(
    "a real sign-in: the browser's document passes the boundary (200) and leaves the sign-in page",
    first.status === 200 && first.left && first.landed.origin === origin,
    `status ${first.status}; ${first.left ? `landed on ${first.landed.pathname}` : `never left the sign-in page${first.shown}`}`,
  );
  check(
    "a real sign-in lands on `/app` (the default return path)",
    first.landed.pathname === "/app",
    first.landed.pathname,
  );

  // The open-redirect vectors. Every one is a real sign-in on a fresh
  // context, so the page's own navigation is what is observed. The first
  // points at the harness's OTHER server — a different, live origin — so an
  // open redirect would be seen as a real landing, not as a DNS error.
  for (const [label, vector, landsOn] of [
    ["an absolute URL to another live origin", `${otherOrigin}/anywhere`, "/app"],
    ["an absolute URL", "https://evil.example/", "/app"],
    ["a scheme-relative URL", "//evil.example/", "/app"],
    ["a backslash host", "/\\evil.example/", "/app"],
    ["a script URL", "javascript:alert(1)", "/app"],
    ["a scheme without slashes", "https:evil.example", "/app"],
    ["an encoded double slash", "/%2F%2Fevil.example", "/%2F%2Fevil.example"],
    ["a local path with a query", "/app/settings?tab=account", "/app/settings"],
    ["a local path", "/app/settings", "/app/settings"],
  ]) {
    const outcome = await signInFrom(
      `/sign-in?return=${encodeURIComponent(vector)}`,
    );
    check(
      `return=${label}: stays on the application's origin`,
      outcome.left && outcome.status === 200 && outcome.landed.origin === origin,
      outcome.left ? `status ${outcome.status}; landed on ${outcome.landed.href.slice(0, 90)}` : `status ${outcome.status}; never left the sign-in page${outcome.shown}`,
    );
    check(
      `return=${label}: lands on ${landsOn}`,
      outcome.left && outcome.landed.pathname === landsOn,
      outcome.left ? `at ${outcome.landed.pathname}` : "—",
    );
    if (label === "a local path") {
      check(
        "the landed page is the signed-in app, with no GTM or Sentry in its document",
        !GTM_IN_DOCUMENT.test(outcome.html) && !SENTRY.test(outcome.html),
      );
    }
  }
}

async function scanSection(server, browser) {
  // What a self-host server serves: the free sheet and every digital page.
  // A document must carry no GTM (script tag or bootstrap) and no Sentry.
  // The shared client bundle does contain ONE GTM literal — the cloud-only
  // `/` bootstrap (#53/#61), rendered only when the server's render flag
  // says so — so bundle content cannot show "not executed"; what a page
  // actually pulls is checked below, in a real browser.
  const documents = [
    "/",
    "/sign-in",
    "/sign-up",
    "/forgot-password",
    "/reset-password",
    "/verify-email",
  ];
  const scriptsSeen = new Set();
  for (const path of documents) {
    const response = await fetch(new URL(path, server.base), {
      redirect: "manual",
    });
    const html = await response.text();
    check(
      `${path}: the document carries no GTM script or bootstrap and no Sentry (${response.status})`,
      !GTM_IN_DOCUMENT.test(html) && !SENTRY.test(html),
    );
    for (const [, asset] of html.matchAll(/<script[^>]*src="([^"]+)"/g)) {
      scriptsSeen.add(asset);
    }
  }
  for (const asset of scriptsSeen) {
    const script = await (await fetch(new URL(asset, server.base))).text();
    check(
      `${asset}: no Sentry in the script`,
      !SENTRY.test(script),
    );
  }

  // And what a real browser load actually pulled, and from where. A script
  // bundle is held to "no Sentry" only (see above); a document to both.
  const page = await browser.newPage();
  /** url → `[resource type, body]`. */
  const served = new Map();
  const requestedUrls = new Set();
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.protocol === "http:" || url.protocol === "https:") {
      requestedUrls.add(`${url.protocol}//${url.hostname}`);
    }
  });
  page.on("response", async (response) => {
    const type = response.request().resourceType();
    if (type !== "script" && type !== "document") {
      return;
    }
    try {
      served.set(response.url(), [type, await response.text()]);
    } catch {
      // a body that is no longer available is skipped
    }
  });
  for (const path of ["/", "/sign-in", "/sign-up"]) {
    await page.goto(`${server.base}${path}`, { waitUntil: "load" });
    await sleep(300);
  }
  await page.context().close();
  const offending = (type, text) =>
    SENTRY.test(text) || (type === "document" && GTM_IN_DOCUMENT.test(text));
  check(
    `a browser load of /, /sign-in and /sign-up received ${served.size} scripts and documents: no GTM bootstrap or Sentry in any document, no Sentry in any script`,
    served.size > 0 && [...served.values()].every(([type, text]) => !offending(type, text)),
    [...served.entries()]
      .filter(([url, [type, text]]) => offending(type, text))
      .map(([url]) => url)
      .slice(0, 2)
      .join(" | "),
  );
  const analytics = [...requestedUrls].filter((url) => ANALYTICS_HOST.test(url));
  check(
    `a browser load contacted ${requestedUrls.size} origin${requestedUrls.size === 1 ? "" : "s"} ([${[...requestedUrls].join(", ")}]): no analytics or error-reporting vendor`,
    analytics.length === 0,
    analytics.join(", "),
  );
}

// -- run --------------------------------------------------------------------- //

async function run() {
  console.log("e2e security");
  const { Pool } = await import("pg");
  const pool = new Pool({ connectionString: DATABASE_URL, max: 1 });
  let primary;
  let proxied;
  let browser;
  let residualBlocks = 0;
  try {
    primary = await startServer({
      port: await freePort(),
      name: "the default-topology server",
    });
    const { chromium } = await import("playwright-core");
    const executablePath = process.env.PARITY_CHROME_EXECUTABLE || undefined;
    browser = await chromium.launch({
      channel: executablePath ? undefined : "chrome",
      executablePath,
    });

    section("security headers (TR-14) on every response class");
    await headersSection(primary);

    section("same-origin and the body bound at the RPC boundary");
    await boundarySection(primary);

    section("an RPC document must be a JSON object");
    await documentSection(primary);

    section("a JSON object that is not a valid framework serialization (recorded residual)");
    residualBlocks = await residualSection(primary);

    section("rate limit on the wire, and the client address behind a proxy");
    proxied = await startServer({
      port: await freePort(),
      name: "the two-hop server",
      extra: { TRUST_PROXY_HOPS: "2" },
    });
    await limiterSection(pool, { primary, proxied });

    section("an exception inside a server function");
    await failureSection(pool, primary);

    section("a real browser: sign-up, sign-in and the return path");
    await browserSection(pool, primary, {
      newPage: () =>
        browser.newContext().then((context) => context.newPage()),
    }, proxied.base);

    section("no GTM or Sentry in what the server serves (self-host)");
    await scanSection(primary, browser);

    // -- both servers' output, as a whole -------------------------------- //
    section("the servers' output as a whole");
    for (const server of [primary, proxied]) {
      const out = textOf(server.stdout);
      const err = textOf(server.stderr);
      const classified = classify(out);
      check(
        `${server.name}: no unexpected non-JSON line on stdout`,
        classified.foreign.length === 0,
        classified.foreign.slice(0, 3).join(" | ").slice(0, 200),
      );
      check(
        `${server.name}: every stdout line is a catalog record with the SPEC field set first`,
        classified.records.length > 0 &&
          classified.records.every(
            (record) =>
              JSON.stringify(Object.keys(record).slice(0, BASE_KEYS.length)) ===
              JSON.stringify(BASE_KEYS),
          ),
        (JSON.stringify(
          classified.records.find(
            (record) =>
              JSON.stringify(Object.keys(record).slice(0, BASE_KEYS.length)) !==
              JSON.stringify(BASE_KEYS),
          ) ?? null,
        ) ?? "").slice(0, 200),
      );
      const errClassified = classify(err);
      const blocks = stderrBlocks(err);
      const expected = server === primary ? residualBlocks : 0;
      check(
        `${server.name}: stderr carries only the framework's banners and exactly the ${expected} recorded residual stacks`,
        errClassified.records.length === 0 &&
          blocks.length === expected &&
          blocks.every((block) => block[0].startsWith("SerovalDeserializationError: ")),
        `${blocks.length} blocks (${blocks.filter((block) => !block[0].startsWith("SerovalDeserializationError: ")).length} not the residual); ${errClassified.records.length} records; first: ${blocks[0]?.[0].slice(0, 90) ?? "none"}`,
      );
      check(
        `${server.name}: exactly one app.started boot line`,
        classified.records.filter((record) => record.event === "app.started").length === 1,
      );
      check(
        `${server.name}: no auth-library console text on stdout or stderr`,
        !/\[Better Auth\]|\[better-auth\]/i.test(`${out}\n${err}`),
      );
    }
    const haystack = [primary, proxied]
      .map((server) => `${textOf(server.stdout)}\n${textOf(server.stderr)}`)
      .join("\n");
    for (const [name, value] of canaries) {
      check(`${name} is on no output line`, !haystack.includes(value));
    }
    // The database error itself: its SQLSTATE and its message.
    for (const [name, value] of [
      ["The failed statement's SQLSTATE", "42P01"],
      ["The database error message", "does not exist"],
      ["The database error's relation detail", "relation \""],
    ]) {
      check(`${name} is on no output line`, !haystack.includes(value));
    }
    const alive = await fetch(new URL("/healthz", primary.base));
    check("the server is still serving at the end of the run", alive.status === 200);
  } finally {
    await browser?.close().catch(() => {});
    await proxied?.stop().catch(() => {});
    await primary?.stop().catch(() => {});
    await pool.end().catch(() => {});
  }
}

run()
  .catch((error) => {
    failures += 1;
    console.error(`  FAIL  the harness could not run — ${error.message}`);
  })
  .finally(() => {
    console.log(`\ne2e security: ${passes} passed, ${failures} failed`);
    if (failures > 0) {
      console.error("RESULT: FAIL");
      process.exit(1);
    }
    console.log("RESULT: PASS");
  });

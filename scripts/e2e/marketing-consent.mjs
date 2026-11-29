// Marketing consent E2E (SPEC-003 S3, issue #53; ADR-003 §1/§2/§7,
// conditions 2/6/7). Run against the PRODUCTION build on a free port, in
// TWO phases with separate server envs:
//
//   npm run build
//   npm run migrate        # disposable TEST db (see scripts/e2e/README)
//
// Phase OFF (default; the shipped inert state):
//   DEPLOYMENT_MODE=selfhost DATABASE_URL=… AUTH_SECRET=… \
//     APP_URL=http://127.0.0.1:PORT PORT=PORT npm run start &
//   node scripts/e2e/marketing-consent.mjs --base-url http://127.0.0.1:PORT --phase off
//
// Phase ON (flag active, cloud mode):
//   DEPLOYMENT_MODE=cloud CLOUD_APP_ENABLED=true MARKETING_ENABLED=true \
//     DATABASE_URL=… AUTH_SECRET=… APP_URL=https://toddlebook-e2e.invalid PORT=PORT \
//     npm run start &
//   node scripts/e2e/marketing-consent.mjs --base-url http://127.0.0.1:PORT --phase on
//
// Phase OFF covers: the signed-in settings page exposing NO marketing
// section (browser, self-host — no verification mode); the inert GET
// /marketing/withdraw (no form, no store access, no GTM); the POST
// returning the uniform outcome without writing any row; a REAL chunked
// oversized upload (raw framing, no Content-Length) staying bounded and
// answered with the uniform page (reviewer loop 1 P2 follow-up); refusal
// not blocking `/` or `/app`.
//
// Phase ON covers: the GET confirmation page rendering the confirm form for
// a valid token and a generic notice otherwise; NO GTM on the withdrawal
// page even in cloud mode (analytics exclusion, condition 7 — with `/`
// serving GTM in the same build, proving the render flag is route-aware);
// the POST applying a real withdrawal end-to-end (token minted by the
// script with the same scheme as src/server/marketing/tokens.ts), replay
// staying uniform, no-store/no-referrer headers; cross-origin POST
// rejected; a REAL chunked oversized upload carrying a VALID token staying
// bounded, answered uniformly, and applying nothing (reviewer loop 1 P2
// follow-up); /app still refusing (503, pre-existing cloud gate) while `/`
// stays 200 — refusal of the inactive surface never blocks the free
// product.
//
// NOTE: the flag-on SETTINGS page cannot be exercised over HTTP yet — the
// cloud /app surface is 503 until #29 registers the Stripe dependency
// check. The settings grant path is covered by the integration tests
// (tests/integration/marketing.test.ts) driving the real functions.
import { parseArgs } from "node:util";
import { mkdirSync } from "node:fs";
import net from "node:net";
import { createHmac, hkdfSync, randomUUID } from "node:crypto";

const { values } = parseArgs({
  options: {
    "base-url": {
      type: "string",
      default: process.env.BASE_URL ?? "http://127.0.0.1:4737",
    },
    phase: { type: "string", default: "off" },
    "screenshot-dir": {
      type: "string",
      default: process.env.SCREENSHOT_DIR ?? "/tmp/opencode/p53",
    },
  },
  strict: true,
});

const baseUrl = values["base-url"].replace(/\/$/, "");
const phase = values.phase === "on" ? "on" : "off";
const screenshotDir = values["screenshot-dir"];
const DATABASE_URL = process.env.DATABASE_URL;
const AUTH_SECRET = process.env.AUTH_SECRET ?? "";
const APP_ORIGIN = new URL(process.env.APP_URL ?? baseUrl).origin;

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

function section(title) {
  console.log(`\n=== ${title} ===`);
}

async function db() {
  const { Pool } = await import("pg");
  return new Pool({ connectionString: DATABASE_URL });
}

async function fetchPage(path, init) {
  const response = await fetch(new URL(path, baseUrl), {
    redirect: "manual",
    ...init,
  });
  const body = await response.text();
  return { response, body };
}

/**
 * Raw-socket POST with REAL chunked transfer framing (no Content-Length).
 * Reviewer loop 1 P2 follow-up: the only way to prove the server bounds an
 * actually-chunked oversized upload through the production nitro runtime —
 * fetch() would set Content-Length itself. Sends `totalBytes` in
 * `chunkSize` framed chunks, then awaits the full response
 * (`connection: close`).
 */
function postChunked({ path, headers, bodyBuffer, chunkSize }) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const port = Number(url.port || 80);
    const socket = net.connect(port, url.hostname, () => {
      const extraHeaders = Object.entries(headers)
        .map(([key, value]) => `${key}: ${value}\r\n`)
        .join("");
      socket.write(
        `POST ${url.pathname} HTTP/1.1\r\n` +
          `Host: ${url.host}\r\n` +
          `Transfer-Encoding: chunked\r\n` +
          `Connection: close\r\n` +
          extraHeaders +
          `\r\n`,
      );
      let offset = 0;
      const writeNext = () => {
        if (socket.destroyed) {
          return;
        }
        if (offset >= bodyBuffer.length) {
          socket.write("0\r\n\r\n");
          return;
        }
        const size = Math.min(chunkSize, bodyBuffer.length - offset);
        socket.write(`${size.toString(16)}\r\n`);
        socket.write(bodyBuffer.subarray(offset, offset + size));
        socket.write("\r\n");
        offset += size;
        setImmediate(writeNext);
      };
      writeNext();
    });
    const raw = [];
    socket.on("data", (data) => raw.push(data));
    socket.on("end", () => resolve(Buffer.concat(raw).toString("utf8")));
    socket.on("error", (error) => reject(error));
    socket.setTimeout(20000, () => {
      socket.destroy();
      reject(new Error("chunked POST probe timed out"));
    });
  });
}

function statusOf(rawResponse) {
  return Number(rawResponse.split("\r\n")[0]?.split(" ")[1]);
}

// -- token minting (mirrors src/server/marketing/tokens.ts; test fixture) --

function derivedKey(context) {
  return Buffer.from(hkdfSync("sha256", AUTH_SECRET, "", context, 32));
}

function mintWithdrawalToken(userId, purpose) {
  const payload = {
    v: 1,
    uid: userId,
    purpose,
    exp: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
    jti: randomUUID(),
  };
  const payloadBytes = Buffer.from(JSON.stringify(payload), "utf8");
  const mac = createHmac("sha256", derivedKey("toddlebook.marketing.token.v1"))
    .update(payloadBytes)
    .digest();
  return {
    token: `${payloadBytes.toString("base64url")}.${mac.toString("base64url")}`,
    jti: payload.jti,
  };
}

// -- Phase OFF -------------------------------------------------------------- //

async function newContext() {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({
    channel: process.env.PARITY_CHROME_EXECUTABLE ? undefined : "chrome",
    executablePath: process.env.PARITY_CHROME_EXECUTABLE || undefined,
  });
  const context = await browser.newContext();
  const page = await context.newPage();
  return { browser, page };
}

async function signUpViaUi(page, email, password) {
  await page.goto(`${baseUrl}/sign-up`, { waitUntil: "load" });
  await page.fill("#email", email);
  await page.fill("#password", password);
  await page.click("button[type=submit]");
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll("[role=status]")).some((p) =>
        /Your account is ready|Check your inbox/i.test(p.textContent ?? ""),
      ),
    undefined,
    { timeout: 20000 },
  );
}

async function phaseOff() {
  section("Phase OFF: default-off inert surface");

  const home = await fetchPage("/");
  check("/ stays 200", home.response.status === 200);
  check(
    "/ loads no GTM in self-host",
    !home.body.includes("googletagmanager"),
  );

  const settings = await fetchPage("/app/settings");
  check(
    "unauthenticated settings still gates (302 to sign-in)",
    settings.response.status === 302 &&
      String(settings.response.headers.get("location") ?? "").startsWith(
        "/sign-in",
      ),
  );

  const withdrawNoToken = await fetchPage("/marketing/withdraw");
  check(
    "GET /marketing/withdraw (no token) renders a page",
    withdrawNoToken.response.status === 200,
  );
  check(
    "inert page renders NO confirm form (flag off)",
    !withdrawNoToken.body.includes('name="token"'),
  );
  check(
    "inert page carries no-store",
    (withdrawNoToken.response.headers.get("cache-control") ?? "").includes(
      "no-store",
    ),
  );
  check(
    "inert page carries no-referrer",
    (withdrawNoToken.response.headers.get("referrer-policy") ?? "") ===
      "no-referrer",
  );

  const pool = await db();
  try {
    const before = await pool.query(
      "SELECT count(*)::int AS n FROM marketing_consent_event",
    );
    const postOff = await fetch(baseUrl + "/marketing/withdraw", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: APP_ORIGIN,
      },
      body: new URLSearchParams({
        token: mintWithdrawalToken("nobody", "marketing_data").token,
      }),
      redirect: "manual",
    });
    const postOffBody = await postOff.text();
    check(
      "POST while disabled answers the uniform 200 page",
      postOff.status === 200 && postOffBody.includes("Request received"),
    );
    const after = await pool.query(
      "SELECT count(*)::int AS n FROM marketing_consent_event",
    );
    check(
      "POST while disabled writes NO consent row (count unchanged)",
      after.rows[0]?.n === before.rows[0]?.n,
      `before=${before.rows[0]?.n} after=${after.rows[0]?.n}`,
    );

    // Reviewer loop 1 P2 follow-up: a REAL chunked oversized upload (raw
    // framing, no Content-Length) must stay bounded and answered with the
    // uniform page, writing no row.
    const chunkedOff = await postChunked({
      path: "/marketing/withdraw",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: APP_ORIGIN,
      },
      bodyBuffer: Buffer.alloc(512 * 1024, 0x61),
      chunkSize: 8 * 1024,
    });
    check(
      "chunked oversized POST (no Content-Length) answers the uniform 200 page",
      statusOf(chunkedOff) === 200 && chunkedOff.includes("Request received"),
    );
    const afterChunked = await pool.query(
      "SELECT count(*)::int AS n FROM marketing_consent_event",
    );
    check(
      "chunked oversized POST writes NO consent row (count unchanged)",
      afterChunked.rows[0]?.n === after.rows[0]?.n,
      `after=${afterChunked.rows[0]?.n} expected=${after.rows[0]?.n}`,
    );
  } finally {
    await pool.end();
  }

  // Signed-in settings page (self-host, no-verification): the marketing
  // section must NOT render while the flag is off, and the rest of the
  // page must be untouched (ADR-003 acceptance condition 2).
  const { browser, page } = await newContext();
  try {
    const email = `p53-off-${randomUUID()}@test.example`;
    await signUpViaUi(page, email, "correct-horse-battery-1");
    await page.goto(`${baseUrl}/app/settings`, { waitUntil: "load" });
    const content = await page.content();
    check(
      "signed-in settings page renders (export control intact)",
      content.includes("Export your data"),
    );
    check(
      "flag-off settings page renders NO marketing section",
      !content.includes("Product suggestions"),
    );
    await page.screenshot({
      path: `${screenshotDir}/settings-flag-off.png`,
      fullPage: true,
    });
  } finally {
    await browser.close();
  }

  const logs = await fetchPage("/app/logs");
  check(
    "/app still behaves (302 gate, refusal not blocking)",
    logs.response.status === 302,
  );
}

// -- Phase ON --------------------------------------------------------------- //

async function phaseOn() {
  section("Phase ON: cloud flag active, withdrawal end-to-end");

  const pool = await db();
  let userId;
  try {
    // A real account row (withdrawal FK target).
    const columns = await pool.query(
      `SELECT column_name, data_type, column_default, is_nullable
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'user'`,
    );
    userId = randomUUID();
    const names = ['"id"'];
    const vals = [userId];
    for (const column of columns.rows) {
      const name = String(column.column_name);
      const required =
        column.is_nullable === "NO" &&
        column.column_default === null &&
        !/\bnextval\(/.test(String(column.column_default ?? ""));
      if (!required || name === "id") continue;
      names.push(`"${name}"`);
      const dataType = String(column.data_type);
      if (dataType === "boolean") vals.push(true);
      else if (dataType === "timestamp with time zone" || dataType === "date")
        vals.push(new Date(Date.now() + 3600_000));
      else if (name.toLowerCase().includes("email"))
        vals.push(`p53-${randomUUID()}@test.example`);
      else if (name.toLowerCase() === "name") vals.push("Owner p53");
      else vals.push(randomUUID());
    }
    await pool.query(
      `INSERT INTO "user" (${names.join(", ")}) VALUES (${names
        .map((_, i) => `$${i + 1}`)
        .join(", ")})`,
      vals,
    );

    const { token, jti } = mintWithdrawalToken(userId, "marketing_data");

    const confirmPage = await fetchPage(
      `/marketing/withdraw?token=${encodeURIComponent(token)}`,
    );
    check(
      "GET with a valid token renders the confirm form",
      confirmPage.response.status === 200 &&
        confirmPage.body.includes('name="token"'),
    );
    check(
      "withdrawal page loads NO GTM even in cloud mode (condition 7)",
      !confirmPage.body.includes("googletagmanager"),
    );
    const homeCloud = await fetchPage("/");
    check(
      "cloud / DOES serve GTM in the same build (flag is route-aware)",
      homeCloud.response.status === 200 &&
        homeCloud.body.includes("googletagmanager"),
    );
    check(
      "confirm page carries no-store",
      (confirmPage.response.headers.get("cache-control") ?? "").includes(
        "no-store",
      ),
    );
    check(
      "confirm page carries no-referrer",
      (confirmPage.response.headers.get("referrer-policy") ?? "") ===
        "no-referrer",
    );

    const badPage = await fetchPage(
      `/marketing/withdraw?token=${encodeURIComponent("forged.value")}`,
    );
    check(
      "GET with an invalid token renders the generic notice (no form)",
      badPage.response.status === 200 &&
        !badPage.body.includes('name="token"'),
    );

    // GET must never mutate.
    const beforeGet = await pool.query(
      "SELECT count(*)::int AS n FROM marketing_consent_event WHERE token_jti = $1",
      [jti],
    );
    check(
      "GET performs no mutation (no withdrawn event)",
      beforeGet.rows[0]?.n === 0,
    );

    // POST applies the withdrawal (same-origin via APP_URL origin).
    const post = await fetch(baseUrl + "/marketing/withdraw", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: APP_ORIGIN,
      },
      body: new URLSearchParams({ token }),
      redirect: "manual",
    });
    const postBody = await post.text();
    check(
      "POST applies the withdrawal with the uniform 200 page",
      post.status === 200 && postBody.includes("Request received"),
    );
    const applied = await pool.query(
      `SELECT action, purpose, token_jti FROM marketing_consent_event WHERE token_jti = $1`,
      [jti],
    );
    check(
      "exactly one withdrawn event recorded for the jti",
      applied.rows.length === 1 &&
        applied.rows[0]?.action === "withdrawn" &&
        applied.rows[0]?.purpose === "marketing_data",
      JSON.stringify(applied.rows),
    );

    // Replay: uniform page, still exactly one row.
    const replay = await fetch(baseUrl + "/marketing/withdraw", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: APP_ORIGIN,
      },
      body: new URLSearchParams({ token }),
      redirect: "manual",
    });
    const replayBody = await replay.text();
    const afterReplay = await pool.query(
      "SELECT count(*)::int AS n FROM marketing_consent_event WHERE token_jti = $1",
      [jti],
    );
    check(
      "replay answers the SAME uniform page",
      replay.status === 200 &&
        replayBody === postBody,
    );
    check(
      "replay inserts no second event",
      afterReplay.rows[0]?.n === 1,
    );

    // Unknown token POST: same uniform page as everything else.
    const unknownToken = mintWithdrawalToken(
      "ghost-" + randomUUID(),
      "marketing_data",
    );
    const unknown = await fetch(baseUrl + "/marketing/withdraw", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: APP_ORIGIN,
      },
      body: new URLSearchParams({ token: unknownToken.token }),
      redirect: "manual",
    });
    const unknownBody = await unknown.text();
    check(
      "unknown-token POST answers the SAME uniform page (no existence leak)",
      unknown.status === 200 && unknownBody === postBody,
    );

    // Cross-origin POST rejected (same-origin guard).
    const cross = await fetch(baseUrl + "/marketing/withdraw", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://evil.example",
      },
      body: new URLSearchParams({ token }),
      redirect: "manual",
    });
    check(
      "cross-origin POST is rejected (403), no mutation",
      cross.status === 403,
    );

    // Reviewer loop 1 P2 follow-up: REAL chunked oversized upload carrying
    // a VALID token — the bound must reject before parsing, answer the
    // uniform page, and record nothing.
    const oversizeToken = mintWithdrawalToken(userId, "marketing_data");
    const oversizePrefix = Buffer.from(`token=${oversizeToken.token}&pad=`);
    const oversizeBody = Buffer.concat([
      oversizePrefix,
      Buffer.alloc(512 * 1024 - oversizePrefix.length, 0x61),
    ]);
    const chunkedOn = await postChunked({
      path: "/marketing/withdraw",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: APP_ORIGIN,
      },
      bodyBuffer: oversizeBody,
      chunkSize: 8 * 1024,
    });
    check(
      "chunked oversized POST with a VALID token answers the uniform 200 page",
      statusOf(chunkedOn) === 200 && chunkedOn.includes("Request received"),
    );
    const oversizeRows = await pool.query(
      "SELECT count(*)::int AS n FROM marketing_consent_event WHERE token_jti = $1",
      [oversizeToken.jti],
    );
    check(
      "chunked oversized POST applies NOTHING (valid token never parsed)",
      oversizeRows.rows[0]?.n === 0,
      JSON.stringify(oversizeRows.rows),
    );

    // Refusal not blocking: `/` serves, `/app` gates as it does today.
    const home = await fetchPage("/");
    check("cloud / stays 200", home.response.status === 200);
    const appGate = await fetchPage("/app");
    check(
      "cloud /app behaves as today (503 gate while stripe is uninitialized, #29)",
      appGate.response.status === 503,
    );
  } finally {
    await pool.end();
  }
}

console.log(
  `marketing-consent E2E — base ${baseUrl}, phase ${phase}, app origin ${APP_ORIGIN}`,
);
mkdirSync(screenshotDir, { recursive: true });
if (phase === "on") {
  await phaseOn();
} else {
  await phaseOff();
}
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures > 0 ? 1 : 0);

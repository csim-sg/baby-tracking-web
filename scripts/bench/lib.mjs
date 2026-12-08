// Shared harness for the scripts/bench/** measurement scripts (issue #67,
// early slice of #35 — TR-01/TR-02/TR-10/TR-11 evidence).
//
// These helpers drive the PRODUCTION build's real server-function surface
// over HTTP: a session is obtained through the real sign-up/sign-in pages
// with Playwright (self-host no-SMTP shape), the RPC base path is captured
// from real browser traffic, and each server function's id is read from
// the production build output (`.output/server/_ssr/*.mjs`) exactly like
// scripts/e2e/logs.mjs does. Timed operations then run as plain Node fetch
// calls carrying the browser session cookie and the same-origin Origin
// header, so the measured path is HTTP + the full server pipeline.
//
// Measurement discipline (issue guardrails): every result names the commit,
// command, Node/npm/PostgreSQL versions, app↔DB topology, seeded shape and
// sample counts. DATABASE_URL is never printed with credentials.
import { readdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { toJSONAsync } from "seroval";

/** Server functions by RPC verb (must mirror src/server/care/*-fns.ts). */
export const GET_FNS = new Set([
  "listChildrenFn",
  "listTemplatesFn",
  "getTemplateFn",
  "listLogsFn",
  "getLogFn",
]);

/** Redact credentials from a PostgreSQL URL for logs/evidence. */
export function redactDatabaseUrl(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.hostname}:${parsed.port}${parsed.pathname}`;
  } catch {
    return "(unparseable DATABASE_URL)";
  }
}

export function gitRev() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"]).toString().trim();
  } catch {
    return "(git unavailable)";
  }
}

export function toolVersions() {
  return {
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    npm: execFileSync("npm", ["--version"]).toString().trim(),
  };
}

export async function pgVersion(pool) {
  const { rows } = await pool.query("SELECT version() AS v");
  return String(rows[0]?.v ?? "unknown").split(" (")[0];
}

/**
 * Host↔database clock offset at measurement time (ms; positive = the
 * database clock leads the host clock). Recorded because the rate-limit
 * horizon mixes both clocks (#35/#67).
 */
export async function clockSkewMs(pool) {
  const { rows } = await pool.query("SELECT now() AS db_now");
  const dbNow = new Date(rows[0].db_now).getTime();
  return dbNow - Date.now();
}

/** Nearest-rank percentile over a list of millisecond samples. */
export function percentile(samples, q) {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil(q * sorted.length));
  return Number(sorted[rank - 1].toFixed(1));
}

export function stats(samples) {
  if (samples.length === 0) return { n: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  return {
    n: samples.length,
    min: Number(sorted[0].toFixed(1)),
    p50: percentile(samples, 0.5),
    p95: percentile(samples, 0.95),
    p99: percentile(samples, 0.99),
    max: Number(sorted[sorted.length - 1].toFixed(1)),
    mean: Number(mean.toFixed(1)),
  };
}

/**
 * Reads each named server function's RPC id from the production build
 * output (the same mechanism scripts/e2e/logs.mjs uses for reads).
 */
export function extractFnIds(fnNames) {
  const dir = new URL("../../.output/server/_ssr/", import.meta.url);
  const ids = {};
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".mjs")) continue;
    const source = readFileSync(new URL(name, dir), "utf8");
    for (const fn of fnNames) {
      if (ids[fn]) continue;
      const match = source.match(
        new RegExp(
          `var ${fn}_createServerFn_handler = createServerRpc\\([\\s\\S]{0,160}?id: "([0-9a-f]+)"`,
        ),
      );
      if (match) ids[fn] = match[1];
    }
  }
  const missing = fnNames.filter((fn) => !ids[fn]);
  if (missing.length > 0) {
    throw new Error(`server-function ids not found in build output: ${missing.join(", ")}`);
  }
  return ids;
}

/** Launches Chrome via playwright-core (PARITY_CHROME_EXECUTABLE or channel). */
export async function launchBrowser() {
  const { chromium } = await import("playwright-core");
  const chrome = process.env.PARITY_CHROME_EXECUTABLE || undefined;
  return chromium.launch({
    channel: chrome ? undefined : "chrome",
    executablePath: chrome,
  });
}

/**
 * Signs up through the REAL /sign-up page and returns the browser-captured
 * RPC base path plus the session cookie header for Node-side fetch calls.
 * In the self-host no-SMTP shape the account is immediately ready; with
 * `requireSession: false` (cloud, verification pending) the cookie header
 * may be empty and the caller signs in once the email is verified.
 */
export async function signUpAndGetSession(
  browser,
  baseUrl,
  email,
  password,
  { requireSession = true } = {},
) {
  // Cloud runs sit behind a local TLS terminator with a self-signed cert.
  const context = await browser.newContext({
    ignoreHTTPSErrors: new URL(baseUrl).protocol === "https:",
  });
  await context.addInitScript(() => {
    window.__rpcLog = [];
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const response = await originalFetch(...args);
      const url = typeof args[0] === "string" ? args[0] : (args[0]?.url ?? "");
      const method = (args[1]?.method ?? "GET").toUpperCase();
      if (url.includes("_serverFn")) {
        window.__rpcLog.push({ method, url });
      }
      return response;
    };
  });
  const page = await context.newPage();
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
  const rpcLog = await page.evaluate(() => window.__rpcLog ?? []);
  const post = rpcLog.find((entry) => entry.method === "POST")?.url;
  const rpcBase = post?.match(/^(.*\/_serverFn\/)[0-9a-f]{64}/)?.[1];
  if (!rpcBase) {
    throw new Error("could not capture the _serverFn RPC base from real sign-up traffic");
  }
  const cookies = await context.cookies();
  const cookieHeader = cookies
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
  if (!cookieHeader && requireSession) {
    throw new Error("no session cookie was issued by sign-up");
  }
  await page.close();
  return { context, rpcBase, cookieHeader };
}

/**
 * Signs in through the REAL /sign-in page in an existing browser context
 * (auth runs through server functions — there is no /api/auth endpoint)
 * and returns the session cookie header.
 */
export async function signInWithBrowser(context, baseUrl, email, password) {
  const page = await context.newPage();
  await page.goto(`${baseUrl}/sign-in`, { waitUntil: "load" });
  await page.fill("#email", email);
  await page.fill("#password", password);
  await page.click("button[type=submit]");
  await page.waitForURL((url) => url.pathname.startsWith("/app"), { timeout: 20000 });
  const cookieHeader = (await context.cookies())
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
  await page.close();
  if (!cookieHeader) {
    throw new Error("no session cookie was issued by sign-in");
  }
  return cookieHeader;
}

/**
 * A timed RPC caller against the production build. Every call carries the
 * session cookie, the TanStack RPC headers and a same-origin `Origin`
 * (POST) or `Referer` (GET), so the measured path is the real
 * authenticated server pipeline: HTTP → gates → session → limiter →
 * service → PostgreSQL → serialized envelope.
 */
export function makeRpc({ baseUrl, rpcBase, cookieHeader, fnIds }) {
  return async function call(fnName, data) {
    const payload = JSON.stringify(await toJSONAsync({ data }));
    const url = new URL(`${rpcBase}${fnIds[fnName]}`, baseUrl);
    const isGet = GET_FNS.has(fnName);
    const headers = {
      cookie: cookieHeader,
      "x-tsr-serverFn": "true",
      accept: "application/x-tss-framed, application/json",
      // The framework's CSRF middleware checks Sec-Fetch-Site first on the
      // RPC route; node-side replays must present it (same mechanism a
      // same-origin browser fetch produces automatically).
      "sec-fetch-site": "same-origin",
    };
    let init;
    if (isGet) {
      url.searchParams.set("payload", payload);
      // A same-origin browser GET sends Referer, not Origin; the RPC
      // security middleware (#34) requires one of the two.
      headers.referer = new URL("/app", baseUrl).href;
      init = { method: "GET", headers };
    } else {
      headers["content-type"] = "application/json";
      headers.origin = baseUrl;
      init = { method: "POST", headers, body: payload };
    }
    const started = performance.now();
    const response = await fetch(url, init);
    const body = await response.text();
    const ms = performance.now() - started;
    return { ms: Number(ms.toFixed(1)), status: response.status, body };
  };
}

/** Extracts the first UUID (id) from a serialized envelope body. */
export function firstUuid(body) {
  return body.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0];
}

/** Extracts a JSON string field (e.g. the lossless updatedAt token). */
export function stringField(body, field) {
  return body.match(new RegExp(`"${field}":"([^"]+)"`))?.[1];
}

/**
 * Extracts the last ISO-8601 timestamp from a serialized envelope body.
 * The production transport is a seroval tree (`"k":[…],"v":[…]`
 * arrays), so plain JSON field regexes do not match; in every care DTO the
 * `createdAt` value precedes `updatedAt`, so the LAST timestamp is the
 * updatedAt token (the lossless OCC token, D11).
 */
export function lastIsoTimestamp(body) {
  const matches = body.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g);
  return matches ? matches[matches.length - 1] : undefined;
}

export function okEnvelope(result) {
  try {
    return /"ok":true/.test(result.body) || /ok.*true/.test(result.body.slice(0, 64));
  } catch {
    return false;
  }
}

/** gzip size in bytes of a UTF-8 string (TR-02 budget unit). */
export function gzipBytes(text) {
  return gzipSync(Buffer.from(text, "utf8")).length;
}

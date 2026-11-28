// JSON export E2E (issue #28; AC-14; FR-35; SPEC §Server operations
// `account.export`, §Contracts → Export v1). Run against the PRODUCTION
// build on a free port (port 3000 is occupied on this host by a foreign
// dev server):
//
//   npm run build
//   DEPLOYMENT_MODE=selfhost DATABASE_URL=… AUTH_SECRET=… \
//     APP_URL=http://127.0.0.1:PORT PORT=PORT npm run start &
//   node scripts/e2e/export.mjs --base-url http://127.0.0.1:PORT
//
// No SMTP is configured (self-host no-verification shape): sign-up
// completes without verification, then sign-in issues the session.
//
// Covers: the unauthenticated gate (302 to sign-in with the LOCAL export
// return path; adjacent subpaths 404 JSON, never the 200 HTML catch-all);
// the signed-in settings page exposing the export control; the real
// download resolving to a parseable Export v1 file whose counts match the
// seeded data (via the anchor click AND via the in-page same-origin fetch
// so the exact response headers are asserted: attachment disposition,
// no-store, nosniff, referrer-policy, x-frame-options); the document
// contract (schema_version 1, exact key sets, HH:MM times, null
// preservation, verbatim snapshot); GET-only (405 + no-store); and
// two-owner isolation over HTTP (a second account's export carries none of
// the first account's rows).
//
// NOTE: run against a PRISTINE database (fresh schema, no prior E2E
// accounts) — the isolation checks assert the absence of the other
// account's markers in whole export bodies.
import { parseArgs } from "node:util";
import { mkdirSync, readFileSync } from "node:fs";

const { values } = parseArgs({
  options: {
    "base-url": {
      type: "string",
      default: process.env.BASE_URL ?? "http://127.0.0.1:4736",
    },
    "screenshot-dir": {
      type: "string",
      default: process.env.SCREENSHOT_DIR ?? "/tmp/opencode/p28",
    },
  },
  strict: true,
});

const baseUrl = values["base-url"].replace(/\/$/, "");
const screenshotDir = values["screenshot-dir"];
const DATABASE_URL = process.env.DATABASE_URL;
const CHROME = process.env.PARITY_CHROME_EXECUTABLE || undefined;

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

async function fetchRoute(path, init) {
  const response = await fetch(new URL(path, baseUrl), {
    redirect: "manual",
    ...init,
  });
  const body = await response.text();
  return {
    response,
    body,
    contentType: response.headers.get("content-type") ?? "",
  };
}

function todayLocal() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function todayUtc() {
  // The export filename derives from `exported_at`, which the server stamps
  // in UTC (D11) — so the expected filename date is TODAY IN UTC, which may
  // differ from the browser-local seeding date near midnight.
  return new Date().toISOString().slice(0, 10);
}

async function newContext() {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({
    channel: CHROME ? undefined : "chrome",
    executablePath: CHROME,
  });
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  return { browser, context, page };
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

async function signInViaUi(page, email, password, target = "/app") {
  await page.goto(`${baseUrl}/sign-in`, { waitUntil: "load" });
  await page.fill("#email", email);
  await page.fill("#password", password);
  await page.click("button[type=submit]");
  await page.waitForURL(`${baseUrl}${target}`, { timeout: 20000 });
}

/** Same-origin fetch of the export endpoint from a signed-in page. */
async function fetchExportInPage(page) {
  return page.evaluate(async () => {
    const response = await fetch("/app/settings/export", {
      credentials: "include",
      redirect: "manual",
    });
    const headers = {};
    for (const [name, value] of response.headers.entries()) {
      headers[name.toLowerCase()] = value;
    }
    return { status: response.status, headers, body: await response.text() };
  });
}

async function main() {
  const pool = await db();
  mkdirSync(screenshotDir, { recursive: true });
  const today = todayLocal();

  section("Unauthenticated gate: the export route stays fail-closed (D12)");
  const exportGate = await fetchRoute("/app/settings/export");
  check(
    "unauthenticated /app/settings/export → 302 to sign-in with the LOCAL export return path",
    exportGate.response.status === 302 &&
      (exportGate.response.headers.get("location") ?? "").includes(
        `/sign-in?return=${encodeURIComponent("/app/settings/export")}`,
      ),
    `status ${exportGate.response.status} location ${exportGate.response.headers.get("location")}`,
  );
  check(
    "the unauthenticated redirect is not cacheable (D11: no-store on every outcome)",
    (exportGate.response.headers.get("cache-control") ?? "") === "no-store",
    exportGate.response.headers.get("cache-control") ?? "missing",
  );
  check(
    "the unauthenticated response is not a document download",
    exportGate.response.headers.get("content-disposition") === null,
    exportGate.response.headers.get("content-disposition") ?? "",
  );
  for (const path of [
    "/app/settings/export/extra",
    "/app/settings/exportx",
    "/app/settings/",
  ]) {
    const adjacent = await fetchRoute(path);
    check(
      `unadmitted digital subpath ${path} → 404 JSON (never the 200 HTML catch-all)`,
      adjacent.response.status === 404 &&
        adjacent.contentType.includes("application/json") &&
        !adjacent.body.includes("googletagmanager"),
      `status ${adjacent.response.status} type ${adjacent.contentType}`,
    );
  }

  section("Sign up (self-host no-SMTP shape) and sign in");
  const email = `export-${Date.now()}@test.example`;
  const password = "export-pass-12345678";
  const { browser, context, page } = await newContext();
  await signUpViaUi(page, email, password);
  await signInViaUi(page, email, password);

  section("Setup: child + template + today's log with two entries");
  await page.goto(`${baseUrl}/app`, { waitUntil: "load" });
  await page.fill("#new-nickname", "Ada");
  await page.click("form:has(#new-nickname) button[type=submit]");
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll("[role=status]")).some((p) =>
        /Added/i.test(p.textContent ?? ""),
      ),
    undefined,
    { timeout: 20000 },
  );
  const userId = (
    await pool.query('SELECT id FROM "user" WHERE email = $1', [email])
  ).rows[0].id;
  const childId = (
    await pool.query(
      "SELECT id FROM child_profile WHERE user_id = $1 ORDER BY created_at LIMIT 1",
      [userId],
    )
  ).rows[0].id;
  await page.goto(`${baseUrl}/app/templates`, { waitUntil: "load" });
  await page.fill("#new-template-name", "Log template");
  await page.click("form:has(#new-template-name) button[type=submit]");
  await page.waitForURL(/\/app\/templates\/[0-9a-f-]{36}$/i, {
    timeout: 20000,
  });
  await page.goto(`${baseUrl}/app/logs/${today}?child=${childId}`, {
    waitUntil: "load",
  });
  await page.click('button:has-text("Create log")');
  await page.waitForSelector("#add-time-0", { timeout: 20000 });
  // Entry 1: value, null note. Entry 2: note, null value (round-trips nulls).
  await page.fill("#add-time-0", "08:30");
  await page.fill("#add-value-0", "wet");
  await page.click("form:has(#add-time-0) button[type=submit]");
  await page.waitForFunction(
    () => document.querySelectorAll("li").length >= 1,
    undefined,
    { timeout: 20000 },
  );
  await page.fill("#add-time-1", "09:15");
  await page.fill("#add-note-1", "after feed");
  await page.click("form:has(#add-time-1) button[type=submit]");
  await page.waitForFunction(
    () => document.querySelectorAll("li").length >= 2,
    undefined,
    { timeout: 20000 },
  );

  const dbCounts = {
    children: Number(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM child_profile WHERE user_id = $1",
          [userId],
        )
      ).rows[0].n,
    ),
    templates: Number(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM sheet_template WHERE user_id = $1",
          [userId],
        )
      ).rows[0].n,
    ),
    logs: Number(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM day_log WHERE user_id = $1",
          [userId],
        )
      ).rows[0].n,
    ),
    entries: Number(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM care_entry c JOIN day_log l ON c.day_log_id = l.id WHERE l.user_id = $1",
          [userId],
        )
      ).rows[0].n,
    ),
  };
  check(
    "seeded data present (1 child, 1 template, 1 log, 2 entries)",
    dbCounts.children === 1 &&
      dbCounts.templates === 1 &&
      dbCounts.logs === 1 &&
      dbCounts.entries === 2,
    JSON.stringify(dbCounts),
  );

  section("Signed-in export: real statuses/headers over HTTP (D11)");
  const exported = await fetchExportInPage(page);
  check(
    "authenticated GET /app/settings/export → 200",
    exported.status === 200,
    `status ${exported.status}`,
  );
  check(
    "content-type is application/json; charset=utf-8",
    (exported.headers["content-type"] ?? "").includes("application/json") &&
      (exported.headers["content-type"] ?? "").includes("utf-8"),
    exported.headers["content-type"],
  );
  check(
    "content-disposition attachment with the fixed date-only filename (FR-38)",
    exported.headers["content-disposition"] ===
      `attachment; filename="toddlebook-export-${todayUtc()}.json"`,
    `got ${exported.headers["content-disposition"]}, expected date ${todayUtc()}`,
  );
  check(
    "cache-control: no-store on the 200 (D11)",
    exported.headers["cache-control"] === "no-store",
    exported.headers["cache-control"],
  );
  check(
    "TR-14 security headers present",
    exported.headers["x-content-type-options"] === "nosniff" &&
      exported.headers["referrer-policy"] ===
        "strict-origin-when-cross-origin" &&
      exported.headers["x-frame-options"] === "DENY",
    JSON.stringify({
      nosniff: exported.headers["x-content-type-options"],
      referrer: exported.headers["referrer-policy"],
      frame: exported.headers["x-frame-options"],
    }),
  );

  section("Export v1 document contract over HTTP (D2/D3)");
  const document = JSON.parse(exported.body);
  check(
    "schema_version is 1",
    document.schema_version === 1,
    document.schema_version,
  );
  check(
    "exported_at is an ISO-8601 UTC timestamp",
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(
      document.exported_at ?? "",
    ),
    document.exported_at,
  );
  check(
    "account carries only the session email",
    JSON.stringify(document.account) === JSON.stringify({ email }),
    JSON.stringify(document.account),
  );
  check(
    "exact top-level key set in contract order",
    JSON.stringify(Object.keys(document)) ===
      JSON.stringify([
        "schema_version",
        "exported_at",
        "account",
        "children",
        "templates",
        "logs",
      ]),
    JSON.stringify(Object.keys(document)),
  );
  check(
    "counts match the seeded data",
    document.children.length === 1 &&
      document.templates.length === 1 &&
      document.logs.length === 1 &&
      document.logs[0].entries.length === 2,
    `children ${document.children.length} templates ${document.templates.length} logs ${document.logs.length} entries ${document.logs[0]?.entries?.length}`,
  );
  check(
    "child/template/log/entry key sets are exactly Export v1",
    JSON.stringify(Object.keys(document.children[0])) ===
      JSON.stringify(["id", "nickname", "created_at"]) &&
      JSON.stringify(Object.keys(document.templates[0])) ===
        JSON.stringify(["id", "name", "config", "created_at", "updated_at"]) &&
      JSON.stringify(Object.keys(document.logs[0])) ===
        JSON.stringify([
          "id",
          "child_id",
          "log_date",
          "config_snapshot",
          "entries",
        ]) &&
      JSON.stringify(Object.keys(document.logs[0].entries[0])) ===
        JSON.stringify([
          "id",
          "item_index",
          "item_label",
          "occurred_time",
          "value",
          "note",
          "created_at",
        ]),
    JSON.stringify(Object.keys(document.logs[0]?.entries?.[0] ?? {})),
  );
  check(
    "log_date is today, entries ordered HH:MM with the null round trip",
    document.logs[0].log_date === today &&
      JSON.stringify(document.logs[0].entries.map((e) => e.occurred_time)) ===
        JSON.stringify(["08:30", "09:15"]) &&
      document.logs[0].entries[0].note === null &&
      document.logs[0].entries[1].value === null &&
      document.logs[0].entries[1].note === "after feed",
    JSON.stringify(document.logs[0].entries),
  );
  check(
    "config_snapshot is the verbatim default sheet (version 1, 5 items, Diaper first)",
    document.logs[0].config_snapshot?.version === 1 &&
      document.logs[0].config_snapshot?.items?.length === 5 &&
      document.logs[0].config_snapshot?.items?.[0]?.label === "Diaper",
    JSON.stringify(document.logs[0].config_snapshot)?.slice(0, 200),
  );
  check(
    "no forbidden keys/tokens in the exported bytes (AC-2)",
    [
      "password",
      "token",
      "stripe",
      "session",
      "rate_limit",
      "webhook",
      "client_key",
      "user_id",
      "hash",
    ].every((needle) => !exported.body.includes(needle)),
    "",
  );

  section(
    "Settings page exposes the control; the anchor click downloads the file",
  );
  await page.goto(`${baseUrl}/app/settings`, { waitUntil: "load" });
  const link = await page.$('a[href="/app/settings/export"]');
  check("settings page renders the export link", Boolean(link), "link missing");
  await page.screenshot({
    path: `${screenshotDir}/settings-export.png`,
    fullPage: true,
  });
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 20000 }),
    link.click(),
  ]);
  const downloadPath = await download.path();
  const downloaded = JSON.parse(readFileSync(downloadPath, "utf8"));
  check(
    "the downloaded file parses and matches the seeded counts",
    downloaded.schema_version === 1 &&
      downloaded.children.length === 1 &&
      downloaded.logs.length === 1 &&
      downloaded.logs[0].entries.length === 2,
    `schema ${downloaded.schema_version}`,
  );

  section("GET only (D12): POST with a valid session → 405 + no-store");
  const posted = await page.evaluate(async () => {
    const response = await fetch("/app/settings/export", {
      method: "POST",
      credentials: "include",
    });
    const headers = {};
    for (const [name, value] of response.headers.entries()) {
      headers[name.toLowerCase()] = value;
    }
    return { status: response.status, headers, body: await response.text() };
  });
  check(
    "POST /app/settings/export → 405 JSON, no-store, no document",
    posted.status === 405 &&
      posted.headers["cache-control"] === "no-store" &&
      !posted.headers["content-disposition"],
    `status ${posted.status} disposition ${posted.headers["content-disposition"]}`,
  );

  section("Two-owner isolation over HTTP (D8/FR-22)");
  const second = await newContext();
  const emailB = `export-b-${Date.now()}@test.example`;
  await signUpViaUi(second.page, emailB, password);
  await signInViaUi(second.page, emailB, password);
  await second.page.goto(`${baseUrl}/app`, { waitUntil: "load" });
  await second.page.fill("#new-nickname", "Zoe");
  await second.page.click("form:has(#new-nickname) button[type=submit]");
  await second.page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll("[role=status]")).some((p) =>
        /Added/i.test(p.textContent ?? ""),
      ),
    undefined,
    { timeout: 20000 },
  );
  const exportedB = await fetchExportInPage(second.page);
  check(
    "second account's export → 200",
    exportedB.status === 200,
    `status ${exportedB.status}`,
  );
  const documentB = JSON.parse(exportedB.body);
  check(
    "second account sees only its own rows",
    documentB.account.email === emailB &&
      documentB.children.length === 1 &&
      documentB.children[0].nickname === "Zoe" &&
      documentB.templates.length === 0 &&
      documentB.logs.length === 0,
    JSON.stringify({
      email: documentB.account?.email,
      children: documentB.children?.length,
      logs: documentB.logs?.length,
    }),
  );
  check(
    "first account's markers never appear in the second export",
    !exportedB.body.includes("Ada") && !exportedB.body.includes(email),
    "",
  );
  const childIdA = document.children[0].id;
  check(
    "first account's child id never appears in the second export",
    !exportedB.body.includes(childIdA),
    "",
  );
  await second.browser.close();

  await browser.close();
  await pool.end();

  console.log(`\nexport e2e: ${passes} passed, ${failures} failed`);
  if (failures > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

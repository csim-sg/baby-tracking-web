// Day-logs/entries/history E2E (issue #26; AC-04/AC-05/AC-06; FR-15–FR-22;
// TR-03/TR-04).
//
// Run against the PRODUCTION build on a free port (port 3000 is occupied
// on this host by a foreign dev server):
//
//   npm run build
//   DEPLOYMENT_MODE=selfhost DATABASE_URL=… AUTH_SECRET=… \
//     APP_URL=http://127.0.0.1:PORT PORT=PORT npm run start &
//   node scripts/e2e/logs.mjs --phase main \
//     --base-url http://127.0.0.1:PORT --state-file /tmp/…/state.json
//   # … restart the server (same DATABASE_URL) …
//   node scripts/e2e/logs.mjs --phase after-restart --state-file /tmp/…/state.json
//
// No SMTP is configured (self-host no-verification shape): sign-up
// completes without verification, then sign-in issues the session.
//
// Phase `main` covers: the fail-closed gate for the new log routes while
// unauthenticated (302 to sign-in with a LOCAL return path, including the
// #27 print route) and the bounded 404 for non-admitted subpaths;
// malformed $date rendering a validation
// message; create-from-template via the editor; the duplicate-create race
// (two tabs, CONFLICT 409 with the existing id → the UI opens it, FR-16);
// entry add with the pending indicator appearing well under 100 ms
// (measured in-page) and typing never blocked during a save; reload
// persistence; entry edit; the STALE-EDIT 409 path (a second tab edits
// first → the first tab's save conflicts and offers reload, no silent
// overwrite); entry delete; template edit+delete leaving the log snapshot
// untouched (AC-05 at the data level); history rows (date, child,
// counts, last-updated) and the child filter; malformed direct RPC
// payloads (null/array/primitive/absent `data` against one read and one
// mutation endpoint, encoded exactly as the transport would) returning
// the VALIDATION envelope instead of a 500 (TR-12/D14); delete log; the
// entry-write rate limit tripped through the REAL RPC path (429 →
// explicit "not saved", in-memory values preserved, no row created); and
// screenshots of the history and editor pages.
//
// NOTE: run against a PRISTINE database (fresh schema, no prior E2E
// accounts) — the final owner-isolation check counts care rows outside
// the two accounts this run creates, so prior-run residue would read as a
// false alarm exactly like the #25 single-owner check.
//
// Phase `after-restart` reopens the state file's log against a RESTARTED
// production server and verifies the entries persisted (AC-06 across
// restart).
import { parseArgs } from "node:util";
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { dirname } from "node:path";
// Seroval is the exact RPC payload serializer TanStack Start uses, so the
// malformed direct-RPC payloads below are byte-compatible with what a
// hand-rolled client would send (null/array/primitive `data`). The
// client transports the cross-JSON tree as `{ t, f, m }`, which
// `toJSONAsync` produces.
import { toJSONAsync } from "seroval";

const { values } = parseArgs({
  options: {
    phase: { type: "string", default: "main" },
    "base-url": {
      type: "string",
      default: process.env.BASE_URL ?? "http://127.0.0.1:4735",
    },
    "state-file": {
      type: "string",
      default: process.env.STATE_FILE ?? "/tmp/opencode/p26/logs-state.json",
    },
    "screenshot-dir": {
      type: "string",
      default: process.env.SCREENSHOT_DIR ?? "/tmp/opencode/p26",
    },
  },
  strict: true,
});

const phase = values.phase;
const baseUrl = values["base-url"].replace(/\/$/, "");
const screenshotDir = values["screenshot-dir"];
const stateFile = values["state-file"];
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
  const response = await fetch(new URL(path, baseUrl), { redirect: "manual", ...init });
  const body = await response.text();
  return { response, body, contentType: response.headers.get("content-type") ?? "" };
}

async function newPage() {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({
    channel: CHROME ? undefined : "chrome",
    executablePath: CHROME,
  });
  const context = await browser.newContext();
  // Record the raw server-function RPC exchanges. The TanStack RPC
  // transport returns HTTP 200 and carries a thrown guard Response as a
  // serialized payload the client reconstructs — so the wire-level proof
  // of a tripped limit is the RATE_LIMITED envelope body (RATE_LIMITED is
  // the recorded 429 extension code; the 429 Response itself is asserted
  // by tests/integration/logs.test.ts against the real limiter).
  await context.addInitScript(() => {
    window.__rpcLog = [];
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const response = await originalFetch(...args);
      const url = typeof args[0] === "string" ? args[0] : (args[0]?.url ?? "");
      const method = (args[1]?.method ?? "GET").toUpperCase();
      if (url.includes("_serverFn")) {
        try {
          const text = await response.clone().text();
          window.__rpcLog.push({
            method,
            status: response.status,
            url,
            body: text.slice(0, 400),
          });
        } catch {
          // ignore read failures; presence checks handle absence
          window.__rpcLog.push({ method, status: response.status, url, body: "" });
        }
      }
      return response;
    };
  });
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

async function createChildViaUi(page, nickname) {
  await page.goto(`${baseUrl}/app`, { waitUntil: "load" });
  await page.fill("#new-nickname", nickname);
  await page.click('form:has(#new-nickname) button[type=submit]');
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll("[role=status]")).some((p) =>
        /Added/i.test(p.textContent ?? ""),
      ),
    undefined,
    { timeout: 20000 },
  );
}

function todayLocal() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

async function main() {
  const pool = await db();
  mkdirSync(screenshotDir, { recursive: true });
  mkdirSync(dirname(stateFile), { recursive: true });
  const today = todayLocal();

  section("Unauthenticated gate: log routes stay fail-closed (FR-40/FR-44; D1)");
  const historyGate = await fetchRoute("/app/logs");
  check(
    "unauthenticated /app/logs → 302 to sign-in with a LOCAL return path",
    historyGate.response.status === 302 &&
      (historyGate.response.headers.get("location") ?? "").includes(
        "/sign-in?return=%2Fapp%2Flogs",
      ),
    `status ${historyGate.response.status} location ${historyGate.response.headers.get("location")}`,
  );
  const editorGate = await fetchRoute(`/app/logs/${today}`);
  check(
    "unauthenticated /app/logs/<date> → 302 to sign-in",
    editorGate.response.status === 302 &&
      (editorGate.response.headers.get("location") ?? "").includes("/sign-in?return="),
    `status ${editorGate.response.status}`,
  );
  const printGate = await fetchRoute(`/app/logs/${today}/print`);
  check(
    "unauthenticated /app/logs/<date>/print → 302 to sign-in (admitted by #27; session boundary)",
    printGate.response.status === 302 &&
      (printGate.response.headers.get("location") ?? "").includes(
        `/sign-in?return=${encodeURIComponent(`/app/logs/${today}/print`)}`,
      ),
    `status ${printGate.response.status} location ${printGate.response.headers.get("location")}`,
  );
  for (const path of ["/app/logs/a/b", "/app/logs/"]) {
    const unknown = await fetchRoute(path);
    check(
      `unadmitted digital subpath ${path} → 404 JSON (never the 200 HTML catch-all)`,
      unknown.response.status === 404 &&
        unknown.contentType.includes("application/json") &&
        !unknown.body.includes("googletagmanager"),
      `status ${unknown.response.status} type ${unknown.contentType}`,
    );
  }

  section("Sign up (self-host no-SMTP shape) and sign in");
  const email = `logs-${Date.now()}@test.example`;
  const password = "logs-pass-12345678";
  const { browser, context, page } = await newPage();
  await signUpViaUi(page, email, password);
  await signInViaUi(page, email, password);

  section("Setup: one child + one template from the defaults");
  await createChildViaUi(page, "Ada");
  // The child id is resolved from PostgreSQL (owner-scoped row).
  const userId = (await pool.query('SELECT id FROM "user" WHERE email = $1', [email])).rows[0].id;
  const childIdDb = (
    await pool.query("SELECT id FROM child_profile WHERE user_id = $1 ORDER BY created_at LIMIT 1", [userId])
  ).rows[0].id;
  await page.goto(`${baseUrl}/app/templates`, { waitUntil: "load" });
  await page.fill("#new-template-name", "Log template");
  await page.click('form:has(#new-template-name) button[type=submit]');
  await page.waitForURL(/\/app\/templates\/[0-9a-f-]{36}$/i, { timeout: 20000 });

  section("Malformed $date renders a validation message (D2) — never a crash");
  await page.goto(`${baseUrl}/app/logs/not-a-date?child=${childIdDb}`, { waitUntil: "load" });
  const malformedText = (await page.textContent("body")) ?? "";
  check(
    "malformed /app/logs/<date> shows a validation message with a back link",
    malformedText.includes("not a valid date") &&
      Boolean(await page.$('a[href="/app/logs"]')),
    malformedText.slice(0, 160),
  );

  section("History page: today default, Logs shell link, empty state");
  await page.goto(`${baseUrl}/app/logs`, { waitUntil: "load" });
  check(
    "history page renders for the signed-in owner with the empty state",
    ((await page.textContent("body")) ?? "").includes("No day logs yet"),
    (await page.textContent("body"))?.slice(0, 120),
  );
  check(
    "the new-log date input defaults to today in the browser (D7)",
    (await page.inputValue("#new-log-date")) === today,
    await page.inputValue("#new-log-date"),
  );
  check(
    "app shell links the logs surface",
    Boolean(await page.$('a[href="/app/logs"]')),
  );

  section("Create from template via the editor (two tabs; duplicate → 409 opens existing, FR-16)");
  // Tab A opens the create form while NO log exists.
  await page.goto(`${baseUrl}/app/logs/${today}?child=${childIdDb}`, { waitUntil: "load" });
  check(
    "editor offers creation when no log exists (child + template selectors)",
    Boolean(await page.$("#new-log-child-select")) &&
      Boolean(await page.$("#new-log-template-select")) &&
      ((await page.textContent("body")) ?? "").includes("New day log"),
    (await page.textContent("body"))?.slice(0, 160),
  );
  // Tab B (same session) opens the same create form.
  const pageB = await context.newPage();
  await pageB.goto(`${baseUrl}/app/logs/${today}?child=${childIdDb}`, { waitUntil: "load" });
  // A creates first.
  await page.click('button:has-text("Create log")');
  await page.waitForSelector("#add-time-0", { timeout: 20000 });
  check(
    "create lands in the editor with snapshot-derived item rows (5 default items)",
    (await page.$$eval("section h2", (nodes) => nodes.map((n) => n.textContent ?? "")))
      .join("|")
      .includes("Diaper") &&
      (await page.$$eval("section h2", (nodes) => nodes.length)) >= 5,
    "item sections missing",
  );
  check(
    "the editor carries the FR-39 notes warning (not medical advice)",
    ((await page.textContent("body")) ?? "").includes("not medical advice"),
  );
  // B's stale create form hits the duplicate → 409 with the existing id → UI opens it.
  await pageB.click('button:has-text("Create log")');
  await pageB.waitForSelector("#add-time-0", { timeout: 20000 });
  const pageBError = await pageB.$("p[role=alert]");
  check(
    "duplicate create (409 with existing id) opens the existing log instead of erroring (FR-16)",
    pageBError === null &&
      pageB.url().includes(`/app/logs/${today}?child=${childIdDb}`),
    `alert ${pageBError ? await pageBError.textContent() : "none"} url ${pageB.url()}`,
  );

  section("Entry add: pending indicator < 100 ms (measured in-page) and typing never blocked (TR-03/D16)");
  await page.fill("#add-time-0", "08:30");
  await page.fill("#add-value-0", "wet");
  // Measure the pending feedback latency inside the page (excludes
  // driver overhead), and type into item 1's form while the save is in
  // flight — typing must never be blocked.
  const measurement = await page.evaluate(() => {
    return new Promise((resolve) => {
      const t0 = performance.now();
      const form = document.querySelector("#add-time-0")?.closest("form");
      const button = form?.querySelector("button[type=submit]");
      button.click();
      // Type into item 1 immediately — the save round-trip is pending.
      const other = document.querySelector("#add-value-1");
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(other, "typing-during-save");
      other.dispatchEvent(new Event("input", { bubbles: true }));
      const poll = () => {
        const el = document.querySelector("[role=status]");
        if (el && /Saving/i.test(el.textContent ?? "")) {
          resolve({ pendingMs: performance.now() - t0, typed: other.value });
          return;
        }
        if (performance.now() - t0 > 2000) {
          resolve({ pendingMs: null, typed: other.value });
          return;
        }
        requestAnimationFrame(poll);
      };
      requestAnimationFrame(poll);
    });
  });
  check(
    "pending indicator appears within 100 ms of the add click (TR-03)",
    typeof measurement.pendingMs === "number" && measurement.pendingMs < 100,
    `pendingMs ${measurement.pendingMs}`,
  );
  check(
    "typing into another form during the pending save was not blocked (D16)",
    measurement.typed === "typing-during-save",
    measurement.typed,
  );
  // Wait for the entry to be saved, then add item 1's entry with the
  // value typed during the pending save.
  await page.waitForFunction(
    () => document.querySelectorAll("[role=status]").length > 0,
    undefined,
    { timeout: 15000 },
  );
  await page.fill("#add-time-1", "09:15");
  await page.fill("#add-note-1", "after feed");
  await page.click('form:has(#add-time-1) button[type=submit]');
  await page.waitForFunction(
    (n) => document.querySelectorAll("section li").length >= n,
    2,
    { timeout: 15000 },
  );
  check(
    "both entries saved (item label derived from the snapshot, D9)",
    ((await page.textContent("body")) ?? "").includes("Formula"),
  );
  await page.screenshot({ path: `${screenshotDir}/editor.png`, fullPage: true });
  console.log(`  [screenshot] ${screenshotDir}/editor.png`);

  section("Reload persistence (AC-06 across sessions)");
  await page.reload({ waitUntil: "load" });
  await page.waitForSelector("#add-time-0", { timeout: 20000 });
  const bodyAfterReload = (await page.textContent("body")) ?? "";
  check(
    "reload shows both persisted entries",
    bodyAfterReload.includes("08:30") &&
      bodyAfterReload.includes("wet") &&
      bodyAfterReload.includes("09:15") &&
      bodyAfterReload.includes("typing-during-save"),
    bodyAfterReload.slice(0, 200),
  );

  section("Entry edit persists (FR-18)");
  await page.click('section:has(#item-0-heading) li button:has-text("Edit")');
  // The edit form's value field is its only plain text input.
  const editValue = await page.$('form:has(button:has-text("Save entry")) input[type=text]');
  await editValue.fill("wet-heavy");
  await page.click('button:has-text("Save entry")');
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll("[role=status]")).some((p) =>
        /Entry saved/i.test(p.textContent ?? ""),
      ),
    undefined,
    { timeout: 15000 },
  );
  check(
    "edited value saved with a notice",
    ((await page.textContent("body")) ?? "").includes("wet-heavy"),
  );

  section("Stale edit → 409 conflict with reload-to-latest, never silent overwrite (FR-19/D16)");
  // Tab A re-loads (fresh token), tab B edits the same entry first.
  await page.reload({ waitUntil: "load" });
  await page.waitForSelector("#add-time-0", { timeout: 20000 });
  await pageB.reload({ waitUntil: "load" });
  await pageB.waitForSelector("#add-time-0", { timeout: 20000 });
  // B edits the first entry of item 0.
  await pageB.click('section:has(#item-0-heading) li button:has-text("Edit")');
  const editValueB = await pageB.$('form:has(button:has-text("Save entry")) input[type=text]');
  await editValueB.fill("B-was-here");
  await pageB.click('button:has-text("Save entry")');
  await pageB.waitForFunction(
    () =>
      Array.from(document.querySelectorAll("[role=status]")).some((p) =>
        /Entry saved/i.test(p.textContent ?? ""),
      ),
    undefined,
    { timeout: 15000 },
  );
  // A (stale token) edits the same entry.
  await page.click('section:has(#item-0-heading) li button:has-text("Edit")');
  const editValueA = await page.$('form:has(button:has-text("Save entry")) input[type=text]');
  await editValueA.fill("A-conflict");
  await page.click('button:has-text("Save entry")');
  await page.waitForSelector('[data-testid="save-banner"]', { timeout: 15000 });
  const conflictBanner = (await page.textContent('[data-testid="save-banner"]')) ?? "";
  check(
    "stale save shows the conflict banner with a reload offer",
    /changed after you loaded|Reload/i.test(conflictBanner) &&
      Boolean(await page.$('button:has-text("Reload latest")')),
    conflictBanner,
  );
  check(
    "the conflicting edit is NOT silently applied",
    !((await page.textContent("body")) ?? "").includes("A-conflict — saved"),
  );
  await page.click('button:has-text("Reload latest")');
  await page.waitForSelector("#add-time-0", { timeout: 20000 });
  check(
    "after reload, tab A sees tab B's saved value",
    ((await page.textContent("body")) ?? "").includes("B-was-here"),
  );

  section("Entry delete (FR-18)");
  const countEntryRows = () =>
    page.$$eval("section li", (nodes) => nodes.length);
  const beforeDelete = await countEntryRows();
  await page.click('section:has(#item-1-heading) li button:has-text("Delete")');
  await page.waitForFunction(
    () => (document.body.textContent ?? "").includes("Entry deleted"),
    undefined,
    { timeout: 15000 },
  );
  const afterDelete = await countEntryRows();
  check("deleted entry disappears from the editor", afterDelete === beforeDelete - 1, `${beforeDelete} → ${afterDelete}`);

  section("One more entry for the restart check (AC-06)");
  await page.fill("#add-time-2", "10:00");
  await page.fill("#add-value-2", "37.2");
  await page.fill("#add-note-2", "before nap");
  await page.click('form:has(#add-time-2) button[type=submit]');
  await page.waitForFunction(
    () => document.body.textContent.includes("10:00"),
    undefined,
    { timeout: 15000 },
  );

  section("Template edit + deletion never move the log snapshot (AC-05; FR-15/FR-16)");
  await page.goto(`${baseUrl}/app/templates`, { waitUntil: "load" });
  await page.click('a:has-text("Log template")');
  await page.waitForSelector("#template-name", { timeout: 15000 });
  // Remove the last item (Temperature) and save.
  const removeButtons = await page.$$('button:has-text("Remove")');
  await removeButtons[removeButtons.length - 1].click();
  await page.click('button:has-text("Save template")');
  await page.waitForSelector("[role=status]", { timeout: 15000 });
  await page.goto(`${baseUrl}/app/logs/${today}?child=${childIdDb}`, { waitUntil: "load" });
  await page.waitForSelector("#add-time-0", { timeout: 20000 });
  let sectionCount = await page.$$eval("section h2", (nodes) => nodes.length);
  check(
    "template edit left the log's snapshot at 5 items",
    sectionCount >= 5,
    `sections ${sectionCount}`,
  );
  await page.goto(`${baseUrl}/app/templates`, { waitUntil: "load" });
  await page.click('button:has-text("Delete")');
  await page.click('button:has-text("Delete template")');
  await page.waitForFunction(
    () => !document.body.innerHTML.includes("Log template"),
    undefined,
    { timeout: 15000 },
  );
  await page.goto(`${baseUrl}/app/logs/${today}?child=${childIdDb}`, { waitUntil: "load" });
  await page.waitForSelector("#add-time-0", { timeout: 20000 });
  sectionCount = await page.$$eval("section h2", (nodes) => nodes.length);
  check(
    "template deletion left the log's snapshot at 5 items (provenance-only FK)",
    sectionCount >= 5,
    `sections ${sectionCount}`,
  );

  section("History: rows, counts, child filter (FR-20; TR-04)");
  await page.goto(`${baseUrl}/app/logs`, { waitUntil: "load" });
  const historyText = (await page.textContent("body")) ?? "";
  check(
    "history lists the log with date, child nickname and entry count",
    historyText.includes(`${today} — Ada`) && historyText.includes("2 entries"),
    historyText.slice(0, 300),
  );
  check(
    "history offers no Load more on a single page",
    !(await page.$('button:has-text("Load more")')),
  );
  await page.screenshot({ path: `${screenshotDir}/history.png`, fullPage: true });
  console.log(`  [screenshot] ${screenshotDir}/history.png`);

  section(
    "Malformed direct RPC payloads return VALIDATION, never a 500 (TR-12/D14; reviewer loop-1 P2)",
  );
  // The `.validator` callbacks are type casts: whatever the RPC transport
  // deserializes reaches the handler untouched, so a hand-rolled client
  // GETting/POSTing a null, array, or primitive payload must meet the
  // payload-record gate instead of a TypeError. Endpoints: the mutation
  // fn is captured from REAL browser traffic (an editor add POSTs —
  // this app's reads are loader-side SSR, so no read RPC exists in
  // browser traffic), and the read fn id comes from the production build
  // output, over the same RPC base path the captured POST uses.
  // `__rpcLog` resets on full page loads, so the POST is captured after
  // the last navigation.
  await page.click(`a[href^="/app/logs/${today}"]`);
  await page.waitForSelector("#add-time-0", { timeout: 20000 });
  await page.fill("#add-time-0", "12:34");
  const listBeforeRpcCapture = await page.$$eval(
    "section:has(#item-0-heading) li",
    (nodes) => nodes.length,
  );
  await page.click('form:has(#add-time-0) button[type=submit]');
  await page.waitForFunction(
    (expected) =>
      document.querySelectorAll('section:has(#item-0-heading) li').length >= expected,
    listBeforeRpcCapture + 1,
    { timeout: 15000 },
  );
  const rpcEndpoints = await page.evaluate(() => window.__rpcLog ?? []);
  const capturedPost = rpcEndpoints.find((entry) => entry.method === "POST")?.url;
  const rpcBase = capturedPost?.match(/^(.*\/_serverFn\/)[0-9a-f]{64}/)?.[1];
  const readFnId = (() => {
    try {
      const chunkDir = new URL("../../.output/server/_ssr/", import.meta.url);
      const chunk = readdirSync(chunkDir).find((name) => name.startsWith("logs-fns-"));
      const source = readFileSync(new URL(chunk, chunkDir), "utf8");
      return source.match(
        /var listLogsFn_createServerFn_handler = createServerRpc\([\s\S]{0,120}?id: "([0-9a-f]+)"/,
      )?.[1];
    } catch {
      return undefined;
    }
  })();
  const readUrl = rpcBase && readFnId ? `${rpcBase}${readFnId}` : undefined;
  check(
    "captured one mutation endpoint from real traffic and one read endpoint from the production build",
    Boolean(readUrl && capturedPost),
    `get=${Boolean(readUrl)} post=${Boolean(capturedPost)}`,
  );
  if (readUrl && capturedPost) {
    const shapes = {
      null: JSON.stringify(await toJSONAsync({ data: null })),
      array: JSON.stringify(await toJSONAsync({ data: [1, 2] })),
      primitive: JSON.stringify(await toJSONAsync({ data: "str" })),
      absent: JSON.stringify(await toJSONAsync({})),
    };
    const probes = await page.evaluate(
      async ({ readUrl, writeUrl, shapes }) => {
        const endpoint = (url) => new URL(url, location.origin).pathname;
        async function probe(method, url, body) {
          const init = {
            method,
            headers: {
              "x-tsr-serverFn": "true",
              accept: "application/x-tss-framed, application/json",
            },
          };
          if (method === "POST") {
            init.headers["content-type"] = "application/json";
            init.body = body;
          }
          const response = await fetch(url, init);
          const text = await response.text();
          return { status: response.status, body: text.slice(0, 400) };
        }
        const results = {};
        const read = endpoint(readUrl);
        const write = endpoint(writeUrl);
        for (const [name, payload] of Object.entries(shapes)) {
          results[`read ${name}`] = await probe(
            "GET",
            `${read}?payload=${encodeURIComponent(payload)}`,
          );
          results[`read (no payload)`] = await probe("GET", read);
          results[`write ${name}`] = await probe("POST", write, payload);
        }
        return results;
      },
      { readUrl, writeUrl: capturedPost, shapes },
    );
    for (const [name, result] of Object.entries(probes)) {
      check(
        `malformed ${name} payload → VALIDATION envelope (HTTP 200, no INTERNAL)`,
        result.status === 200 &&
          result.body.includes("VALIDATION") &&
          !result.body.includes("INTERNAL"),
        `status ${result.status} body ${result.body.slice(0, 120)}`,
      );
    }
  }

  section("Delete log (FR-17: empty logs may be deleted and recreated)");
  // The snapshot section deleted the first template — a log needs one, so
  // create a fresh template first (also covers create-after-delete).
  await page.goto(`${baseUrl}/app/templates`, { waitUntil: "load" });
  await page.fill("#new-template-name", "Throwaway log template");
  await page.click('form:has(#new-template-name) button[type=submit]');
  await page.waitForURL(/\/app\/templates\/[0-9a-f-]{36}$/i, { timeout: 20000 });
  await page.goto(`${baseUrl}/app/logs/2026-01-15?child=${childIdDb}`, { waitUntil: "load" });
  await page.waitForSelector("#new-log-template-select", { timeout: 20000 });
  await page.click('button:has-text("Create log")');
  await page.waitForSelector("#add-time-0", { timeout: 20000 });
  await page.click('button:has-text("Delete log…")');
  await page.click('button:has-text("Delete log")');
  await page.waitForURL(`${baseUrl}/app/logs`, { timeout: 20000 });
  check(
    "delete log returns to history without the deleted date",
    !((await page.textContent("body")) ?? "").includes("2026-01-15 — Ada"),
  );

  section(
    "Entry-write rate limit through the REAL RPC path (D13): tripped limit → 429, explicit not-saved, no row",
  );
  // A fresh account so the main flow's budget cannot mask the trip.
  const emailB = `logs-rl-${Date.now()}@test.example`;
  await signUpViaUi(page, emailB, password);
  await signInViaUi(page, emailB, password);
  await createChildViaUi(page, "Bo");
  const userIdB = (
    await pool.query('SELECT id FROM "user" WHERE email = $1', [emailB])
  ).rows[0].id;
  const childIdB = (
    await pool.query("SELECT id FROM child_profile WHERE user_id = $1 ORDER BY created_at LIMIT 1", [userIdB])
  ).rows[0].id;
  await page.goto(`${baseUrl}/app/templates`, { waitUntil: "load" });
  await page.fill("#new-template-name", "RL template");
  await page.click('form:has(#new-template-name) button[type=submit]');
  await page.waitForURL(/\/app\/templates\/[0-9a-f-]{36}$/i, { timeout: 20000 });
  await page.goto(`${baseUrl}/app/logs/${today}?child=${childIdB}`, { waitUntil: "load" });
  await page.waitForSelector("#new-log-template-select", { timeout: 20000 });
  await page.click('button:has-text("Create log")');
  await page.waitForSelector("#add-time-0", { timeout: 20000 });
  // Click Add repeatedly until the guard trips (identifier limit is 30).
  let tripped429 = false;
  let clicks = 0;
  for (clicks = 0; clicks < 40; clicks += 1) {
    const disabled = await page.$eval(
      'form:has(#add-time-0) button[type=submit]',
      (button) => button.disabled,
    );
    if (disabled) {
      await page.waitForFunction(
        () => !document.querySelector('form:has(#add-time-0) button[type=submit]').disabled,
        undefined,
        { timeout: 15000 },
      );
    }
    await page.click('form:has(#add-time-0) button[type=submit]');
    const sawBanner = await page
      .waitForSelector('[data-testid="save-banner"]', { timeout: 8000 })
      .then((el) => el?.textContent() ?? "")
      .catch(() => null);
    if (sawBanner && /not saved/i.test(sawBanner)) {
      tripped429 = true;
      break;
    }
    // Wait until the row landed (entry count in the item-0 list grows).
    await page.waitForFunction(
      (expected) =>
        document.querySelectorAll('section:has(#item-0-heading) li').length >= expected,
      clicks + 1,
      { timeout: 15000 },
    );
  }
  check(
    "the tripped entry-write limit surfaces an explicit NOT-SAVED banner (429; FR-21/D16)",
    tripped429,
    `clicks ${clicks}`,
  );
  const rpcLog = await page.evaluate(() => window.__rpcLog ?? []);
  check(
    "the real RPC exchange carries the RATE_LIMITED envelope (the 429 code; D13)",
    rpcLog.some((entry) => /RATE_LIMITED/.test(entry.body ?? "")),
    `rpc entries ${rpcLog.length}`,
  );
  check(
    "in-memory form values survive the failed save (time input keeps its value)",
    (await page.inputValue("#add-time-0")) !== "",
    await page.inputValue("#add-time-0"),
  );
  // The 429'd request created NO row: the DB count equals the allowed adds.
  const logIdB = (
    await pool.query(
      "SELECT id FROM day_log WHERE user_id = $1 ORDER BY created_at LIMIT 1",
      [userIdB],
    )
  ).rows[0].id;
  const rlCount = await pool.query(
    "SELECT count(*)::int AS n FROM care_entry WHERE day_log_id = $1",
    [logIdB],
  );
  check(
    "the rate-limited attempt created no row (count stopped at the allowed adds)",
    rlCount.rows[0].n === clicks,
    `rows ${rlCount.rows[0].n} vs clicks ${clicks}`,
  );
  await page.reload({ waitUntil: "load" });
  await page.waitForSelector("#add-time-0", { timeout: 20000 });
  const rlAfterReload = await page.$$eval(
    "section:has(#item-0-heading) li",
    (nodes) => nodes.length,
  );
  check(
    "reload confirms the not-saved entry is gone",
    rlAfterReload === clicks,
    `${rlAfterReload} vs ${clicks}`,
  );

  // Persist the state for the after-restart phase.
  const entriesA = await pool.query(
    `SELECT e.item_label, to_char(e.occurred_time, 'HH24:MI') AS t, e.value, e.note
     FROM care_entry e JOIN day_log d ON d.id = e.day_log_id
     WHERE d.user_id = $1 ORDER BY e.occurred_time, e.id`,
    [userId],
  );
  writeFileSync(
    stateFile,
    JSON.stringify({
      email,
      password,
      childId: childIdDb,
      logDate: today,
      entries: entriesA.rows,
    }),
  );

  // DB-level owner isolation: no care_entry row references another
  // account's day_log (composite FKs make it impossible; assert anyway).
  const crossOwner = await pool.query(
    `SELECT count(*)::int AS n FROM care_entry e
     JOIN day_log d ON d.id = e.day_log_id
     WHERE d.user_id NOT IN (SELECT id FROM "user" WHERE email IN ($1, $2))`,
    [email, emailB],
  );
  check(
    "no care rows exist outside the two E2E accounts (owner isolation)",
    crossOwner.rows[0].n === 0,
    `rows ${crossOwner.rows[0].n}`,
  );

  await browser.close();
  await pool.end();

  console.log(`\n=== logs E2E (main): ${passes} pass / ${failures} fail ===`);
  if (failures > 0) {
    process.exit(1);
  }
}

async function afterRestart() {
  const state = JSON.parse(readFileSync(stateFile, "utf8"));
  const pool = await db();
  const { browser, page } = await newPage();
  section(`After restart: reopen ${state.logDate} for ${state.email}`);
  await signInViaUi(page, state.email, state.password);
  await page.goto(
    `${baseUrl}/app/logs/${state.logDate}?child=${state.childId}`,
    { waitUntil: "load" },
  );
  await page.waitForSelector("#add-time-0", { timeout: 20000 });
  const body = (await page.textContent("body")) ?? "";
  const expected = state.entries;
  check(
    "the restarted production build serves the same log (editor, not create form)",
    Boolean(await page.$("#add-time-0")) &&
      !Boolean(await page.$("#new-log-template-select")),
  );
  for (const entry of expected) {
    check(
      `entry persisted across restart: ${entry.item_label} ${entry.t}`,
      body.includes(entry.t) &&
        (entry.value === null || body.includes(entry.value)) &&
        (entry.note === null || body.includes(entry.note)),
      body.slice(0, 160),
    );
  }
  await page.goto(`${baseUrl}/app/logs`, { waitUntil: "load" });
  const historyText = (await page.textContent("body")) ?? "";
  check(
    "history still lists the log with the right count after restart",
    historyText.includes(`${state.logDate} — Ada`) &&
      historyText.includes(`${expected.length} entries`),
    historyText.slice(0, 200),
  );
  await browser.close();
  await pool.end();
  console.log(
    `\n=== logs E2E (after-restart): ${passes} pass / ${failures} fail ===`,
  );
  if (failures > 0) {
    process.exit(1);
  }
}

if (phase === "main") {
  await main();
} else if (phase === "after-restart") {
  await afterRestart();
} else {
  console.error(`unknown phase ${phase} (use main|after-restart)`);
  process.exit(2);
}

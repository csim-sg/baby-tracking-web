// Templates E2E (issue #25; AC-04/AC-05; FR-13/FR-14/FR-22).
//
// Run against the PRODUCTION build on a free port (port 3000 is occupied
// on this host by a foreign dev server):
//
//   npm run build
//   DEPLOYMENT_MODE=selfhost DATABASE_URL=… AUTH_SECRET=… \
//     APP_URL=http://127.0.0.1:PORT PORT=PORT npm run start &
//   BASE_URL=http://127.0.0.1:PORT DATABASE_URL=… \
//     SCREENSHOT_DIR=/tmp/… node scripts/e2e/templates.mjs
//
// No SMTP is configured (self-host no-verification shape): sign-up
// completes without verification, then sign-in issues the session.
//
// Covers: the fail-closed gate for the new template routes while
// unauthenticated (302 to sign-in with a LOCAL return path) and the
// bounded 404 for non-admitted subpaths; template creation from the
// existing default item/language set; the editor seeded with that set;
// rename/config-edit persistence (validated, trimmed server-side);
// server VALIDATION surfaces (label > 40, case-insensitive duplicate);
// the list view (name, item count, updated date); rename/delete from the
// list; owner-only persistence in PostgreSQL; UI screenshots of the list
// and the editor.
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    "base-url": {
      type: "string",
      default: process.env.BASE_URL ?? "http://127.0.0.1:4731",
    },
    "screenshot-dir": {
      type: "string",
      default: process.env.SCREENSHOT_DIR ?? "/tmp/opencode/p25",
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
      Array.from(document.querySelectorAll("p[role=status]")).some((p) =>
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

async function itemRows(page) {
  return page.$$eval("ul li", (nodes) =>
    nodes
      .filter((node) => node.querySelector('input[id^="item-label-"]'))
      .map((node) => ({
        label: node.querySelector('input[id^="item-label-"]')?.value ?? "",
        translation:
          node.querySelector('input[id^="item-translation-"]')?.value ?? null,
        icon: node.querySelector('select[id^="item-icon-"]')?.value ?? "",
      })),
  );
}

async function main() {
  const pool = await db();
  section("Unauthenticated gate: template routes stay fail-closed (FR-40/FR-44)");
  const listGate = await fetchRoute("/app/templates");
  check(
    "unauthenticated /app/templates → 302 to sign-in with a LOCAL return path",
    listGate.response.status === 302 &&
      (listGate.response.headers.get("location") ?? "").includes(
        "/sign-in?return=%2Fapp%2Ftemplates",
      ),
    `status ${listGate.response.status} location ${listGate.response.headers.get("location")}`,
  );
  const editorGate = await fetchRoute(`/app/templates/${crypto.randomUUID()}`);
  check(
    "unauthenticated /app/templates/<id> → 302 to sign-in",
    editorGate.response.status === 302 &&
      (editorGate.response.headers.get("location") ?? "").includes("/sign-in?return="),
    `status ${editorGate.response.status}`,
  );
  for (const path of ["/app/templates/abc/def", "/app/templates/", "/app/xyz"]) {
    const unknown = await fetchRoute(path);
    check(
      `unknown digital subpath ${path} → 404 JSON (never the 200 HTML catch-all)`,
      unknown.response.status === 404 &&
        unknown.contentType.includes("application/json") &&
        !unknown.body.includes("googletagmanager"),
      `status ${unknown.response.status} type ${unknown.contentType}`,
    );
  }

  section("Sign up (self-host no-SMTP shape) and sign in");
  const email = `tpl-${Date.now()}@test.example`;
  const password = "templates-pass-123456";
  const { browser, page } = await newPage();
  await signUpViaUi(page, email, password);
  await signInViaUi(page, email, password);

  section("Malformed template ids read as NOT_FOUND (PR #48 regression)");
  // 36 hex characters WITHOUT separators pass a length/charset check but are
  // not a PostgreSQL uuid; the DTO guard must reject them so the loader gets
  // the NOT_FOUND envelope instead of a thrown uuid-cast error.
  const malformedId = "a".repeat(36);
  await page.goto(`${baseUrl}/app/templates/${malformedId}`, {
    waitUntil: "load",
  });
  const malformedText = (await page.textContent("body")) ?? "";
  check(
    "36-hex-char id without hyphens → NOT_FOUND page (never a server error)",
    malformedText.includes("Template not found."),
    malformedText.slice(0, 160),
  );
  // The same NOT_FOUND for a well-formed but absent id — indistinguishable.
  await page.goto(`${baseUrl}/app/templates/${crypto.randomUUID()}`, {
    waitUntil: "load",
  });
  const absentText = (await page.textContent("body")) ?? "";
  check(
    "well-formed unknown uuid → the same NOT_FOUND message",
    absentText.includes("Template not found."),
    absentText.slice(0, 160),
  );

  section("Empty list + shell navigation (D9)");
  await page.goto(`${baseUrl}/app/templates`, { waitUntil: "load" });
  check(
    "/app/templates renders the list page for the signed-in owner",
    page.url().startsWith(`${baseUrl}/app/templates`),
    `landed on ${page.url()}`,
  );
  const bodyText = (await page.textContent("body")) ?? "";
  check(
    "list page shows the empty state and no GTM",
    bodyText.includes("No templates yet") && !bodyText.includes("googletagmanager"),
    bodyText.slice(0, 120),
  );
  check(
    "app shell links the templates surface",
    Boolean(await page.$('a[href="/app/templates"]')),
  );

  section("Create from defaults → editor seeded with the default set (D9)");
  await page.fill("#new-template-name", "Default sheet");
  await page.click('form:has(#new-template-name) button[type=submit]');
  await page.waitForURL(/\/app\/templates\/[0-9a-f-]{36}$/i, { timeout: 20000 });
  const editorUrl = page.url();
  const templateId = editorUrl.split("/").pop();
  check("create lands in the /app/templates/<id> editor", Boolean(templateId), editorUrl);
  await page.waitForFunction(
    () => document.querySelector("#template-name") instanceof HTMLInputElement,
    undefined,
    { timeout: 15000 },
  );
  check(
    "editor name seeds the create name",
    (await page.inputValue("#template-name")) === "Default sheet",
  );
  check(
    "editor seeds daysPerPage 2 (existing default)",
    (await page.inputValue("#template-days")) === "2",
  );
  check(
    "editor seeds English + 中文 (existing default)",
    (await page.inputValue("#template-main-language")) === "English" &&
      (await page.inputValue("#template-sub-language")) === "中文",
  );
  const defaultRows = await itemRows(page);
  check(
    "editor seeds the five default items with their default icons",
    JSON.stringify(defaultRows) ===
      JSON.stringify([
        { label: "Diaper", translation: "", icon: "Baby" },
        { label: "Formula", translation: "", icon: "Package" },
        { label: "Poop", translation: "", icon: "Toilet" },
        { label: "Breastfeeding", translation: "", icon: "Milk" },
        { label: "Temperature", translation: "", icon: "Thermometer" },
      ]),
    JSON.stringify(defaultRows),
  );
  await page.screenshot({ path: `${screenshotDir}/editor-defaults.png`, fullPage: true });
  console.log(`  [screenshot] ${screenshotDir}/editor-defaults.png`);

  section("Server VALIDATION surfaces through the editor (FR-14)");
  // The UI input carries maxLength=40 (a convenience bound). Setting the
  // value through the native setter bypasses the truncation so the SERVER
  // rejection of 41+ characters is what is proven here (AC-1).
  await page.evaluate(() => {
    const input = document.querySelector("#item-label-0");
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    ).set;
    setter.call(input, "x".repeat(41));
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.click('button:has-text("Save template")');
  await page.waitForSelector("p[role=alert]", { timeout: 15000 });
  const tooLong = (await page.textContent("p[role=alert]")) ?? "";
  check(
    "label > 40 is rejected by the server",
    tooLong.includes("at most 40"),
    tooLong,
  );
  await page.fill("#item-label-0", "Diaper");
  await page.fill("#item-label-1", "  DIAPER  ");
  await page.click('button:has-text("Save template")');
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll("p[role=alert]")).some((p) =>
        /unique/i.test(p.textContent ?? ""),
      ),
    undefined,
    { timeout: 15000 },
  );
  check(
    "case-insensitive duplicate labels are rejected by the server",
    ((await page.textContent("p[role=alert]")) ?? "").includes("unique"),
  );
  await page.fill("#item-label-1", "Formula");

  section("Edit config: rename, days 1, add translated item; persists (FR-13/FR-14)");
  await page.fill("#template-name", "Default sheet v2");
  await page.selectOption("#template-days", "1");
  await page.fill("#new-item-label", "Snacks");
  await page.fill("#new-item-translation", "零食");
  await page.selectOption("#new-item-icon", "Star");
  await page.click('button:has-text("Add item")');
  await page.click('button:has-text("Save template")');
  await page.waitForSelector("p[role=status]", { timeout: 15000 });
  check(
    "save succeeds with a status notice",
    ((await page.textContent("p[role=status]")) ?? "").includes("Saved"),
  );
  await page.reload({ waitUntil: "load" });
  await page.waitForFunction(
    () => document.querySelector("#template-name") instanceof HTMLInputElement,
    undefined,
    { timeout: 15000 },
  );
  const editedRows = await itemRows(page);
  check(
    "reload shows the persisted name, days and items (server revalidated)",
    (await page.inputValue("#template-name")) === "Default sheet v2" &&
      (await page.inputValue("#template-days")) === "1" &&
      editedRows.length === 6 &&
      editedRows[5]?.label === "Snacks" &&
      editedRows[5]?.translation === "零食" &&
      editedRows[5]?.icon === "Star",
    JSON.stringify({ name: await page.inputValue("#template-name"), rows: editedRows }),
  );
  await page.screenshot({ path: `${screenshotDir}/editor-edited.png`, fullPage: true });
  console.log(`  [screenshot] ${screenshotDir}/editor-edited.png`);

  section("List view: name, item count, updated date (D8) + screenshot");
  await page.click('a:has-text("← All templates")');
  await page.waitForURL(`${baseUrl}/app/templates`, { timeout: 20000 });
  const listText = (await page.textContent("body")) ?? "";
  check(
    "list shows the renamed template with 6 items",
    listText.includes("Default sheet v2") && listText.includes("6 items"),
    listText.slice(0, 200),
  );
  await page.screenshot({ path: `${screenshotDir}/list.png`, fullPage: true });
  console.log(`  [screenshot] ${screenshotDir}/list.png`);

  section("Rename + delete from the list (FR-13)");
  await page.fill("#new-template-name", "Throwaway");
  await page.click('form:has(#new-template-name) button[type=submit]');
  await page.waitForURL(/\/app\/templates\/[0-9a-f-]{36}$/i, { timeout: 20000 });
  const throwawayId = page.url().split("/").pop();
  await page.waitForFunction(
    () => document.querySelector("#template-name") instanceof HTMLInputElement,
    undefined,
    { timeout: 15000 },
  );
  await page.click('a:has-text("← All templates")');
  await page.waitForURL(`${baseUrl}/app/templates`, { timeout: 20000 });
  await page.click('button:has-text("Rename")');
  await page.fill('[id^="rename-"]', "Throwaway renamed");
  await page.click('form:has([id^="rename-"]) button[type=submit]');
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll("p[role=status]")).some((p) =>
        /renamed/i.test(p.textContent ?? ""),
      ),
    undefined,
    { timeout: 15000 },
  );
  check(
    "inline rename persists to the list",
    ((await page.textContent("body")) ?? "").includes("Throwaway renamed"),
  );
  await page.click('button:has-text("Delete")');
  await page.click('button:has-text("Delete template")');
  await page.waitForFunction(
    (id) => !document.body.innerHTML.includes(id),
    throwawayId,
    { timeout: 15000 },
  );
  check(
    "delete removes the template from the list",
    !((await page.textContent("body")) ?? "").includes("Throwaway renamed"),
  );

  section("Persistence in PostgreSQL is owner-scoped (FR-22; AC-04)");
  const userId = (
    await pool.query('SELECT id FROM "user" WHERE email = $1', [email])
  ).rows[0].id;
  const owned = await pool.query(
    "SELECT id, name, config FROM sheet_template WHERE user_id = $1 ORDER BY updated_at DESC",
    [userId],
  );
  check(
    "exactly the owner's template rows exist",
    owned.rowCount === 1 && owned.rows[0].name === "Default sheet v2",
    `rows ${owned.rowCount}`,
  );
  const config = owned.rows[0]?.config ?? {};
  check(
    "stored config is the edited, validated v1 config",
    config.version === 1 &&
      config.daysPerPage === 1 &&
      config.mainLanguage === "English" &&
      config.subLanguage === "中文" &&
      config.items.length === 6 &&
      config.items[5]?.label === "Snacks" &&
      config.items[5]?.translation === "零食" &&
      config.items[5]?.icon === "Star",
    JSON.stringify(config).slice(0, 200),
  );
  check(
    "no other account can see the rows (single-owner dataset)",
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM sheet_template WHERE user_id <> $1 AND name = 'Default sheet v2'",
        [userId],
      )
    ).rows[0].n === 0,
  );

  await browser.close();
  await pool.end();

  console.log(`\n=== templates E2E: ${passes} pass / ${failures} fail ===`);
  if (failures > 0) {
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

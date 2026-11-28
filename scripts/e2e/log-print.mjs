// Filled-log print E2E (issue #27; FR-23/FR-24/FR-25; AC-07; TR-02).
//
// Run against the PRODUCTION build on a free port (port 3000 is occupied
// on this host by a foreign dev server) with a disposable PostgreSQL 16:
//
//   npm run build
//   DEPLOYMENT_MODE=selfhost DATABASE_URL=… AUTH_SECRET=… \
//     APP_URL=http://127.0.0.1:PORT PORT=PORT npm run start &
//   BASE_URL=http://127.0.0.1:PORT DATABASE_URL=… \
//     ARTIFACT_DIR=/tmp/… node scripts/e2e/log-print.mjs
//
// No SMTP is configured (self-host no-verification shape): sign-up
// completes without verification, then sign-in issues the session.
//
// Covers: the unauthenticated gate (302 to sign-in with a LOCAL return
// path) and the still-bounded deeper/trailing-slash paths (404 JSON);
// malformed child/date/missing-child messages (never a crash, never a
// partial sheet); marker-per-entry placement in the correct item/hour grid
// cell (multiple entries stack in one cell); the complete chronological
// list in the server's (occurred_time, id) order with every value/note,
// including an entry whose itemIndex has NO grid row (listed, never
// dropped); read-only behavior (no row changes, no GTM); and browser PDFs
// at a small size and at exactly 300 entries — page count versus the
// recorded expectation, every page MediaBox at A4 landscape ±0.5 pt, the
// sheet exactly on page 1, no trailing blank page, and no list row split
// across a page boundary — plus the TR-02 render-time measurement (server
// response and print-media layout, both ≤ 2 s) and screenshots.
import { parseArgs } from "node:util";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

import { parsePdfSummary } from "../../scripts/parity/pdfbytes.mjs";

const { values } = parseArgs({
  options: {
    "base-url": {
      type: "string",
      default: process.env.BASE_URL ?? "http://127.0.0.1:4737",
    },
    "artifact-dir": {
      type: "string",
      default: process.env.ARTIFACT_DIR ?? "/tmp/opencode/p27",
    },
    bulk: {
      type: "string",
      default: process.env.BULK_ENTRIES ?? "300",
    },
  },
  strict: true,
});

const baseUrl = values["base-url"].replace(/\/$/, "");
const artifactDir = values["artifact-dir"];
const BULK = Number(values.bulk);
const DATABASE_URL = process.env.DATABASE_URL;
const CHROME = process.env.PARITY_CHROME_EXECUTABLE || undefined;

// A4 landscape page height in CSS px at Chrome's 96dpi print units.
const PAGE_HEIGHT_PX = (210 / 25.4) * 96;
const A4_W_PT = 841.92;
const A4_H_PT = 594.96;
const BOX_TOLERANCE_PT = 0.5;
const RENDER_BUDGET_MS = 2000;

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
      Array.from(document.querySelectorAll("[role=status]")).some((p) =>
        /Your account is ready|Check your inbox/i.test(p.textContent ?? ""),
      ),
    undefined,
    { timeout: 20000 },
  );
}

async function signInViaUi(page, email, password) {
  await page.goto(`${baseUrl}/sign-in`, { waitUntil: "load" });
  await page.fill("#email", email);
  await page.fill("#password", password);
  await page.click("button[type=submit]");
  await page.waitForURL(`${baseUrl}/app`, { timeout: 20000 });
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

/** Opens /app/logs/<date>?child=… and creates the log from the first template. */
async function createLogViaUi(page, date, childId) {
  await page.goto(`${baseUrl}/app/logs/${date}?child=${childId}`, { waitUntil: "load" });
  await page.waitForSelector("#new-log-template-select", { timeout: 20000 });
  await page.click('button:has-text("Create log")');
  await page.waitForSelector("#add-time-0", { timeout: 20000 });
}

async function addEntryViaUi(page, itemIndex, time, value, note) {
  const before = await page.$$eval("section li", (nodes) => nodes.length);
  await page.fill(`#add-time-${itemIndex}`, time);
  if (value !== undefined) await page.fill(`#add-value-${itemIndex}`, value);
  if (note !== undefined) await page.fill(`#add-note-${itemIndex}`, note);
  await page.click(`form:has(#add-time-${itemIndex}) button[type=submit]`);
  await page.waitForFunction(
    (expected) =>
      document.querySelectorAll("section li").length >= expected,
    before + 1,
    { timeout: 15000 },
  );
}

/** The exact ordered entry rows the server feeds the print view. */
async function dbEntries(pool, logId) {
  const rows = await pool.query(
    `SELECT id, item_index AS "itemIndex", item_label AS "itemLabel",
            to_char(occurred_time, 'HH24:MI') AS "occurredTime", value, note
     FROM care_entry WHERE day_log_id = $1
     ORDER BY occurred_time, id`,
    [logId],
  );
  return rows.rows;
}

function assertMediaBoxes(label, summary, expectedPages) {
  check(
    `${label}: page count is ${expectedPages} (recorded expectation)`,
    summary.pageCount === expectedPages,
    `actual ${summary.pageCount}`,
  );
  const bad = summary.mediaBoxes.filter(
    (box) =>
      Math.abs(box.width - A4_W_PT) > BOX_TOLERANCE_PT ||
      Math.abs(box.height - A4_H_PT) > BOX_TOLERANCE_PT,
  );
  check(
    `${label}: every page MediaBox is A4 landscape ${A4_W_PT} x ${A4_H_PT} pt ±${BOX_TOLERANCE_PT}`,
    summary.mediaBoxes.length === summary.pageCount && bad.length === 0,
    bad.length > 0 ? JSON.stringify(bad[0]) : `boxes ${summary.mediaBoxes.length}`,
  );
}

/**
 * Print-media layout measurements: the sheet must sit exactly on page 1 and
 * the expected page count follows from the measured content bottom. (The
 * continuous-space coordinates CANNOT prove row atomicity — pagination
 * happens at PDF generation, pushing rows down — the no-clipping gate is
 * therefore `assertPdfRowIntegrity`, which reads the generated PDF text.)
 */
async function measurePrintLayout(page) {
  return page.evaluate(({ pageHeight }) => {
    const sheet = document.querySelector(".paper-wrap")?.getBoundingClientRect();
    const list = document.querySelector(".print-log-list")?.getBoundingClientRect();
    const contentBottom = Math.max(
      sheet ? sheet.bottom + window.scrollY : 0,
      list ? list.bottom + window.scrollY : 0,
    );
    return {
      sheetBottom: sheet ? sheet.bottom + window.scrollY : null,
      sheetTop: sheet ? sheet.top + window.scrollY : null,
      listBottom: list ? list.bottom + window.scrollY : null,
      contentBottom,
      expectedPages: Math.max(1, Math.ceil(contentBottom / pageHeight - 1e-6)),
      pageHeight,
    };
  }, { pageHeight: PAGE_HEIGHT_PX });
}

const ROW_TIME_PATTERN = /^\s*\d{2}:\d{2}\s/;

/**
 * Ground-truth no-clipping gate: extracts the generated PDF's text per page
 * (poppler `pdftotext`, an environment tool like Chrome itself — no project
 * dependency) and asserts every list page begins with a COMPLETE row. A row
 * split across a page boundary always leaves a time-less continuation
 * fragment at the top of the next page, which this catches. Returns null
 * when pdftotext is unavailable (recorded as a limitation by the caller).
 */
function assertPdfRowIntegrity(pdfPath, summary, label) {
  let text;
  try {
    text = execFileSync("pdftotext", ["-layout", pdfPath, "-"]).toString();
  } catch {
    check(
      `${label}: pdftotext unavailable — per-page row integrity NOT verified (limitation)`,
      false,
      "install poppler-utils to enable the ground-truth no-clipping gate",
    );
    return;
  }
  const pages = text.split("\f");
  if (pages.length > 0 && pages[pages.length - 1].trim() === "") {
    pages.pop(); // pdftotext's trailing form feed
  }
  check(
    `${label}: pdftotext page count matches the parsed PDF page count`,
    pages.length === summary.pageCount,
    `pdftotext ${pages.length} vs parsed ${summary.pageCount}`,
  );
  check(
    `${label}: every PDF page carries content (no blank page)`,
    pages.every((page) => page.trim().length > 0),
    pages
      .map((page, index) => (page.trim() ? null : index + 1))
      .filter(Boolean)
      .join(","),
  );
  // Page 1 is the sheet; page 2 opens the list with its title line; every
  // page after that must open with a complete (time-anchored) row.
  const fragments = pages
    .map((page, index) => {
      if (index < 2) return null;
      const firstLine = page.split("\n").find((line) => line.trim().length > 0);
      return firstLine && !ROW_TIME_PATTERN.test(firstLine)
        ? `${index + 1}:${firstLine.slice(0, 40)}`
        : null;
    })
    .filter(Boolean);
  check(
    `${label}: no list row is split across a page boundary (every continuation page starts with a complete row)`,
    fragments.length === 0,
    fragments.join(" | "),
  );
}

async function main() {
  const pool = await db();
  mkdirSync(artifactDir, { recursive: true });
  const smallDate = "2026-03-14";
  const bulkDate = "2026-03-15";

  section("Unauthenticated gate: the print route is admitted but fail-closed (FR-40/FR-44)");
  const printGate = await fetchRoute(`/app/logs/${smallDate}/print`);
  check(
    "unauthenticated /app/logs/<date>/print → 302 to sign-in with a LOCAL return path",
    printGate.response.status === 302 &&
      (printGate.response.headers.get("location") ?? "").includes(
        `/sign-in?return=${encodeURIComponent(`/app/logs/${smallDate}/print`)}`,
      ),
    `status ${printGate.response.status} location ${printGate.response.headers.get("location")}`,
  );
  for (const path of [
    `/app/logs/${smallDate}/print/x`,
    `/app/logs/${smallDate}/print/`,
    "/app/logs/a/b/print",
  ]) {
    const unknown = await fetchRoute(path);
    check(
      `non-admitted print-adjacent path ${path} → 404 JSON (never the 200 HTML catch-all)`,
      unknown.response.status === 404 &&
        unknown.contentType.includes("application/json") &&
        !unknown.body.includes("googletagmanager"),
      `status ${unknown.response.status} type ${unknown.contentType}`,
    );
  }

  section("Sign up (self-host no-SMTP shape), sign in, create child + template");
  const email = `logprint-${Date.now()}@test.example`;
  const password = "logprint-pass-12345678";
  const { browser, page } = await newPage();
  await signUpViaUi(page, email, password);
  await signInViaUi(page, email, password);
  await createChildViaUi(page, "Ada");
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
  await page.fill("#new-template-name", "Print template");
  await page.click('form:has(#new-template-name) button[type=submit]');
  await page.waitForURL(/\/app\/templates\/[0-9a-f-]{36}$/i, { timeout: 20000 });

  section("Malformed input renders a clear message — never a crash, never a partial sheet");
  // These use the signed-in BROWSER session (a Node fetch carries no
  // cookies and would only see the gate's 302).
  await page.goto(`${baseUrl}/app/logs/${smallDate}/print?child=not-a-uuid`, { waitUntil: "load" });
  const malformedChildText = (await page.textContent("body")) ?? "";
  check(
    "malformed ?child= → HTML message (no crash, no sheet)",
    Boolean(await page.$('p[role="alert"]')) &&
      malformedChildText.includes("child") &&
      !malformedChildText.includes("Chronological record"),
    malformedChildText.slice(0, 120),
  );
  await page.goto(`${baseUrl}/app/logs/${smallDate}/print`, { waitUntil: "load" });
  const missingChildText = (await page.textContent("body")) ?? "";
  check(
    "missing ?child= (signed in) → HTML message, no sheet",
    Boolean(await page.$('p[role="alert"]')) &&
      !missingChildText.includes("Chronological record"),
    missingChildText.slice(0, 120),
  );
  await page.goto(`${baseUrl}/app/logs/not-a-date/print?child=${childId}`, { waitUntil: "load" });
  const badDateText = (await page.textContent("body")) ?? "";
  check(
    "malformed $date → HTML message, no sheet",
    badDateText.includes("not a valid date") &&
      !badDateText.includes("Chronological record"),
    badDateText.slice(0, 120),
  );

  section("Small log: 3 UI entries + 1 grid-impossible entry (FR-23 marker/list contract)");
  await createLogViaUi(page, smallDate, childId);
  await addEntryViaUi(page, 0, "08:30", "wet", "before nap");
  await addEntryViaUi(page, 1, "09:15", "120ml");
  await addEntryViaUi(page, 4, "13:45", "37.2", "after lunch");
  const logA = (
    await pool.query(
      "SELECT id FROM day_log WHERE user_id = $1 AND log_date = $2",
      [userId, smallDate],
    )
  ).rows[0].id;
  // Direct SQL: an entry whose itemIndex (9) is inside the DB check bound
  // (0–15) but OUTSIDE the 5-item snapshot range — the print view must list
  // it and place nothing (never crash, never omit).
  await pool.query(
    `INSERT INTO care_entry (day_log_id, item_index, item_label, occurred_time, value, note, client_key)
     VALUES ($1, 9, 'Diaper', '05:00', 'odd', 'no grid row', gen_random_uuid())`,
    [logA],
  );
  const smallEntries = await dbEntries(pool, logA);
  check("small log holds exactly 4 entries (3 placed + 1 unplaced)", smallEntries.length === 4);

  await page.goto(
    `${baseUrl}/app/logs/${smallDate}/print?child=${childId}`,
    { waitUntil: "load" },
  );
  check(
    "print page serves the SSR document (no client fetch needed)",
    ((await page.textContent("body")) ?? "").includes("Chronological record"),
  );
  check(
    "no GTM on the print page (route-aware flag)",
    !((await page.content()) ?? "").includes("googletagmanager"),
  );

  const smallGrid = await page.evaluate(() => {
    return [...document.querySelectorAll(".print-entry-marker")].map((marker) => {
      const cell = marker.closest("td");
      return { id: marker.dataset.entryId, cell: `${cell.dataset.item}:${cell.dataset.hour}` };
    });
  });
  const placedCount = smallEntries.filter((entry) => entry.itemIndex < 5).length;
  check(
    "a marker per PLACED entry (small): markers equal the entries with a grid row",
    smallGrid.length === placedCount,
    `${smallGrid.length} vs ${placedCount}`,
  );
  const misplaced = smallEntries.filter(
    (entry) =>
      !smallGrid.some(
        (marker) =>
          marker.id === entry.id &&
          marker.cell === `${entry.itemIndex}:${Number(entry.occurredTime.slice(0, 2))}`,
      ),
  );
  check(
    "every placed marker sits in its exact item/hour cell (entry→row/hour mapping)",
    misplaced.length === 1 && misplaced[0].id === smallEntries[0].id,
    JSON.stringify(misplaced),
  );
  const unplacedInGrid = smallGrid.filter((marker) =>
    smallEntries.some((entry) => entry.id === marker.id && entry.itemIndex === 9),
  );
  check(
    "the grid-impossible entry (itemIndex 9) places NO marker",
    unplacedInGrid.length === 0,
  );
  check(
    "the 08:30 marker sits in item 0, hour 8 (08:30 → the 8AM column)",
    smallGrid.some((marker) => marker.cell === "0:8"),
  );

  const smallList = await page.$$eval(
    '[role="table"].print-log-table .print-log-row',
    (rows) =>
      rows.map((row) => ({
        id: row.dataset.entryId,
        text: row.textContent ?? "",
      })),
  );
  check(
    "chronological list equals the server's (occurred_time, id) order exactly",
    JSON.stringify(smallList.map((row) => row.id)) ===
      JSON.stringify(smallEntries.map((entry) => entry.id)),
    JSON.stringify(smallList.map((row) => row.id)),
  );
  check(
    "the list contains every entry exactly once (no dropped entries)",
    smallList.length === smallEntries.length &&
      new Set(smallList.map((row) => row.id)).size === smallEntries.length,
  );
  const missingFields = smallEntries.filter((entry) => {
    const row = smallList.find((candidate) => candidate.id === entry.id);
    if (!row) return true;
    if (entry.value && !row.text.includes(entry.value)) return true;
    if (entry.note && !row.text.includes(entry.note)) return true;
    if (!row.text.includes(entry.occurredTime)) return true;
    return false;
  });
  check(
    "every list row shows its time, value and note",
    missingFields.length === 0,
    JSON.stringify(missingFields.map((entry) => entry.id)),
  );
  check(
    "the unplaced entry keeps its record row (with its own note)",
    smallList.some((row) => row.text.includes("no grid row")),
  );

  section("Read-only: the print view mutates nothing");
  const beforeCounts = await pool.query(
    "SELECT (SELECT count(*) FROM care_entry)::int AS entries, (SELECT count(*) FROM day_log)::int AS logs",
  );
  await page.reload({ waitUntil: "load" });
  const afterCounts = await pool.query(
    "SELECT (SELECT count(*) FROM care_entry)::int AS entries, (SELECT count(*) FROM day_log)::int AS logs",
  );
  check(
    "day_log/care_entry counts unchanged across print visits (read-only, no entitlement logic)",
    beforeCounts.rows[0].entries === afterCounts.rows[0].entries &&
      beforeCounts.rows[0].logs === afterCounts.rows[0].logs,
  );

  section("Small PDF: page count, MediaBox, no blank tail, no clipped row");
  const smallPng = `${artifactDir}/print-small.png`;
  await page.emulateMedia({ media: "print" });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.screenshot({ path: smallPng, fullPage: true });
  const smallLayout = await measurePrintLayout(page);
  check(
    "small: the sheet sits exactly on page 1 (top at 0, bottom at the page height)",
    Math.abs(smallLayout.sheetTop) < 1 &&
      Math.abs(smallLayout.sheetBottom - PAGE_HEIGHT_PX) < 2,
    `top ${smallLayout.sheetTop} bottom ${smallLayout.sheetBottom}`,
  );
  const smallPdfPath = `${artifactDir}/print-small.pdf`;
  await page.pdf({ path: smallPdfPath, preferCSSPageSize: true });
  const smallPdf = parsePdfSummary(readFileSync(smallPdfPath));
  assertMediaBoxes("small PDF", smallPdf, smallLayout.expectedPages);
  assertPdfRowIntegrity(smallPdfPath, smallPdf, "small PDF");
  check(
    "small: recorded page-count expectation matches the measured layout (2 = sheet + list page)",
    smallLayout.expectedPages === 2,
    `expected ${smallLayout.expectedPages} (content bottom ${smallLayout.contentBottom})`,
  );
  check(
    "small: no trailing blank page (the last page holds list content)",
    smallLayout.listBottom > (smallPdf.pageCount - 1) * PAGE_HEIGHT_PX - 1,
    `listBottom ${smallLayout.listBottom} vs pages ${smallPdf.pageCount}`,
  );
  await page.emulateMedia({ media: null });
  console.log(`  [pdf] ${smallPdfPath}`);
  console.log(`  [screenshot] ${smallPng}`);

  section(`Bulk log: exactly ${BULK} entries (TR-02)`);
  await createLogViaUi(page, bulkDate, childId);
  const logB = (
    await pool.query(
      "SELECT id FROM day_log WHERE user_id = $1 AND log_date = $2",
      [userId, bulkDate],
    )
  ).rows[0].id;
  // Round-robin over 5 items × 24 hours: cells carry 2–3 entries each, so
  // multi-entry stacking is exercised at scale.
  const bulkValues = Array.from({ length: BULK }, (_, i) => {
    const hour = String(Math.floor(i / 5) % 24).padStart(2, "0");
    const minute = String((i * 11) % 60).padStart(2, "0");
    return [
      i % 5,
      i % 5 === 0 ? "Diaper" : i % 5 === 1 ? "Formula" : i % 5 === 2 ? "Poop" : i % 5 === 3 ? "Breastfeeding" : "Temperature",
      `${hour}:${minute}`,
      `v${i}`,
      i % 10 === 0 ? `n${i}` : null,
    ];
  });
  for (let offset = 0; offset < bulkValues.length; offset += 100) {
    const chunk = bulkValues.slice(offset, offset + 100);
    const params = [logB];
    const tuples = chunk.map((row, j) => {
      const base = 2 + j * 5;
      params.push(...row);
      return `($1, $${base}::smallint, $${base + 1}, $${base + 2}::time, $${base + 3}, $${base + 4}, gen_random_uuid())`;
    });
    await pool.query(
      `INSERT INTO care_entry (day_log_id, item_index, item_label, occurred_time, value, note, client_key)
       VALUES ${tuples.join(", ")}`,
      params,
    );
  }
  const bulkEntries = await dbEntries(pool, logB);
  check(`bulk log holds exactly ${BULK} entries`, bulkEntries.length === BULK);

  // TR-02: measure the server document response and the print-media layout.
  const navStart = Date.now();
  await page.goto(`${baseUrl}/app/logs/${bulkDate}/print?child=${childId}`, {
    waitUntil: "load",
  });
  const nav = await page.evaluate(() => {
    const entry = performance.getEntriesByType("navigation")[0];
    return {
      responseMs: entry.responseEnd - entry.startTime,
      loadMs: entry.loadEventEnd - entry.startTime,
    };
  });
  check(
    `TR-02: ${BULK}-entry SSR document response in ≤ ${RENDER_BUDGET_MS} ms`,
    nav.responseMs <= RENDER_BUDGET_MS,
    `response ${nav.responseMs.toFixed(0)} ms (wall ${Date.now() - navStart} ms)`,
  );
  console.log(`  [measure] server response ${nav.responseMs.toFixed(0)} ms · full load ${nav.loadMs.toFixed(0)} ms`);
  const printT0 = Date.now();
  await page.emulateMedia({ media: "print" });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  const printLayoutMs = Date.now() - printT0;
  check(
    `TR-02: ${BULK}-entry print-media layout in ≤ ${RENDER_BUDGET_MS} ms`,
    printLayoutMs <= RENDER_BUDGET_MS,
    `${printLayoutMs} ms`,
  );
  console.log(`  [measure] print-media layout ${printLayoutMs} ms`);

  const bulkGrid = await page.evaluate(() => {
    return [...document.querySelectorAll(".print-entry-marker")].map((marker) => {
      const cell = marker.closest("td");
      return { id: marker.dataset.entryId, cell: `${cell.dataset.item}:${cell.dataset.hour}` };
    });
  });
  check(
    `a marker per entry (bulk): exactly ${BULK} markers`,
    bulkGrid.length === BULK,
    `${bulkGrid.length}`,
  );
  const bulkMisplaced = bulkEntries.filter(
    (entry) =>
      !bulkGrid.some(
        (marker) =>
          marker.id === entry.id &&
          marker.cell === `${entry.itemIndex}:${Number(entry.occurredTime.slice(0, 2))}`,
      ),
  );
  check(
    "every bulk marker sits in its exact item/hour cell",
    bulkMisplaced.length === 0,
    `${bulkMisplaced.length} misplaced`,
  );
  const stackedCells = new Map();
  for (const marker of bulkGrid) {
    stackedCells.set(marker.cell, (stackedCells.get(marker.cell) ?? 0) + 1);
  }
  check(
    "multiple entries share cells and stack (bulk round-robin produces 2–3 per cell)",
    Math.max(...stackedCells.values()) >= 2,
    `max stack ${Math.max(...stackedCells.values())}`,
  );
  const bulkList = await page.$$eval(
    '[role="table"].print-log-table .print-log-row',
    (rows) => rows.map((row) => ({ id: row.dataset.entryId, text: row.textContent ?? "" })),
  );
  check(
    "bulk list equals the server order exactly, every entry exactly once",
    JSON.stringify(bulkList.map((row) => row.id)) ===
      JSON.stringify(bulkEntries.map((entry) => entry.id)) &&
      new Set(bulkList.map((row) => row.id)).size === BULK,
  );

  section(`Bulk PDF (${BULK} entries): continuation pages without clipping`);
  const bulkPng = `${artifactDir}/print-bulk.png`;
  await page.screenshot({ path: bulkPng, fullPage: true });
  const bulkLayout = await measurePrintLayout(page);
  check(
    "bulk: the sheet sits exactly on page 1",
    Math.abs(bulkLayout.sheetTop) < 1 &&
      Math.abs(bulkLayout.sheetBottom - PAGE_HEIGHT_PX) < 2,
    `top ${bulkLayout.sheetTop} bottom ${bulkLayout.sheetBottom}`,
  );
  const bulkPdfPath = `${artifactDir}/print-bulk.pdf`;
  await page.pdf({ path: bulkPdfPath, preferCSSPageSize: true });
  const bulkPdf = parsePdfSummary(readFileSync(bulkPdfPath));
  assertMediaBoxes(`bulk PDF (${BULK} entries)`, bulkPdf, bulkLayout.expectedPages);
  assertPdfRowIntegrity(bulkPdfPath, bulkPdf, `bulk PDF (${BULK} entries)`);
  check(
    `bulk: continuation pages exist (page count ${bulkLayout.expectedPages} > 2)`,
    bulkLayout.expectedPages > 2 && bulkPdf.pageCount === bulkLayout.expectedPages,
    `expected ${bulkLayout.expectedPages} actual ${bulkPdf.pageCount}`,
  );
  check(
    "bulk: no trailing blank page (the last page holds list content)",
    bulkLayout.listBottom > (bulkPdf.pageCount - 1) * PAGE_HEIGHT_PX - 1,
    `listBottom ${bulkLayout.listBottom} vs pages ${bulkPdf.pageCount}`,
  );
  await page.emulateMedia({ media: null });
  writeFileSync(
    `${artifactDir}/print-layout.json`,
    JSON.stringify(
      {
        small: { pages: smallLayout.expectedPages, pdfPages: smallPdf.pageCount },
        bulk: {
          entries: BULK,
          pages: bulkLayout.expectedPages,
          pdfPages: bulkPdf.pageCount,
          responseMs: Number(nav.responseMs.toFixed(1)),
          loadMs: Number(nav.loadMs.toFixed(1)),
          printLayoutMs,
        },
      },
      null,
      2,
    ),
  );
  console.log(`  [pdf] ${bulkPdfPath}`);
  console.log(`  [screenshot] ${bulkPng}`);

  await browser.close();
  await pool.end();

  console.log(`\n=== log-print E2E: ${passes} pass / ${failures} fail ===`);
  if (failures > 0) {
    process.exit(1);
  }
}

await main();

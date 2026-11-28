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
//
// Review loop 1 rework (PR #50 finding 7245907904): dense-concentration
// coverage. A 16-item snapshot log with ALL 300 entries (the FR-18 cap) in
// ONE item/hour cell, and a second 16-item log whose cells hold 1 / 2 / 3 /
// 8 entries to exercise every tier boundary. Both prove the height-neutral
// marker overlay keeps the sheet geometry intact (every marker inside its
// cell, no two marker rectangles intersecting, 16 row heights uniform
// within ±0.5 mm, table within the existing ~193 mm geometry) and the
// chronological list stays complete. The concentrated PDF is rasterized at
// 300 dpi (environment poppler) and its dense cell is count-verified to
// hold exactly 300 individually separated marks — the strategist's
// condition (issue #27 comment 7246160377): DOM rectangles alone are not
// print-output evidence.
import { parseArgs } from "node:util";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

import { parsePdfSummary } from "../../scripts/parity/pdfbytes.mjs";
import {
  countDarkComponents,
  cropImage,
  rasterizePdfPage,
  writePng,
} from "./pdf-raster.mjs";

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

/** Opens /app/logs/<date>?child=… and creates the log from a template. */
async function createLogViaUi(page, date, childId, templateId) {
  await page.goto(`${baseUrl}/app/logs/${date}?child=${childId}`, { waitUntil: "load" });
  await page.waitForSelector("#new-log-template-select", { timeout: 20000 });
  if (templateId) {
    await page.selectOption("#new-log-template-select", templateId);
  }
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

/* --- Height-neutral overlay geometry checks (loop-1 rework) --------------- */

const PX_PER_MM = 96 / 25.4; // CSS px per mm (print units are 96 dpi CSS)
const EXPECTED_TABLE_HEIGHT_MM = 193; // 210 - print-day padding 8 - head 8 - margin 1
const ROW_TOLERANCE_MM = 0.5;
const RASTER_DPI = 300;
const RASTER_PER_CSS_PX = RASTER_DPI / 96;

function rectsIntersect(a, b) {
  return (
    a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
  );
}

function rectInside(inner, outer, epsilon = 0.01) {
  return (
    inner.x >= outer.x - epsilon &&
    inner.y >= outer.y - epsilon &&
    inner.x + inner.w <= outer.x + outer.w + epsilon &&
    inner.y + inner.h <= outer.y + outer.h + epsilon
  );
}

/**
 * Print-media measurements of the marker overlay and sheet geometry:
 * every marker's document-space rect, its cell rect and overlay tier, plus
 * the 16 body-row heights and the table box (document-space px).
 */
async function measureMarkerGeometry(page) {
  return page.evaluate(() => {
    const dx = window.scrollX;
    const dy = window.scrollY;
    const rect = (element) => {
      const box = element.getBoundingClientRect();
      return { x: box.x + dx, y: box.y + dy, w: box.width, h: box.height };
    };
    const table = document.querySelector(".tracking-table");
    return {
      markers: [...document.querySelectorAll(".print-entry-marker")].map(
        (marker) => {
          const td = marker.closest("td");
          return {
            id: marker.dataset.entryId,
            cell: `${td.dataset.item}:${td.dataset.hour}`,
            // The tier class lives on the overlay span (dense markers are
            // SVG circles inside the overlay's <svg>), and className is an
            // SVGAnimatedString on SVG elements — read attributes.
            overlay:
              marker.closest(".print-entry-overlay")?.getAttribute("class") ??
              "",
            marker: rect(marker),
            cellRect: rect(td),
          };
        },
      ),
      rowHeights: [
        ...document.querySelectorAll(".tracking-table tbody tr"),
      ].map((tr) => rect(tr).h),
      table: table ? rect(table) : null,
    };
  });
}

/**
 * Asserts the shared height-neutral-overlay invariants on a 16-row sheet:
 * every marker inside its own cell, no two marker rectangles intersecting
 * anywhere on the page, every row matching its marker-free baseline within
 * ±0.5 mm, and the table still inside the existing ~193 mm geometry.
 * `baselineRowHeights` is the SAME 16-item snapshot printed with ZERO
 * entries — the sheet's own intrinsic geometry (including its lighter
 * unbordered last row) is the correct neutrality baseline, not a
 * theoretical equal split. The loop-1 defect redistributed rows by up to
 * 10.8 mm, which this baseline comparison catches.
 */
function assertOverlayGeometry(label, geometry, baselineRowHeights) {
  const outside = geometry.markers.filter(
    (entry) => !rectInside(entry.marker, entry.cellRect),
  );
  check(
    `${label}: every marker lies inside its own item/hour cell`,
    outside.length === 0,
    JSON.stringify(outside.slice(0, 3).map((entry) => entry.cell)),
  );
  let intersections = 0;
  const markers = geometry.markers;
  for (let i = 0; i < markers.length; i += 1) {
    for (let j = i + 1; j < markers.length; j += 1) {
      if (rectsIntersect(markers[i].marker, markers[j].marker)) {
        intersections += 1;
      }
    }
  }
  check(
    `${label}: no two marker rectangles intersect (${markers.length} markers)`,
    intersections === 0,
    `${intersections} intersecting pairs`,
  );
  const rowsMm = geometry.rowHeights.map((height) => height / PX_PER_MM);
  const baselineMm = (baselineRowHeights ?? []).map(
    (height) => height / PX_PER_MM,
  );
  const rowDrift = rowsMm
    .map((mm, index) => ({
      index,
      mm,
      delta: Math.abs(mm - baselineMm[index]),
    }))
    .filter((row) => !Number.isFinite(row.delta) || row.delta > ROW_TOLERANCE_MM);
  check(
    `${label}: every row matches its marker-free baseline within ±${ROW_TOLERANCE_MM} mm (${geometry.rowHeights.length} rows; height-neutral overlay)`,
    geometry.rowHeights.length === 16 &&
      baselineMm.length === 16 &&
      rowDrift.length === 0,
    JSON.stringify(rowDrift.slice(0, 4)),
  );
  const tableMm = geometry.table
    ? { w: geometry.table.w / PX_PER_MM, h: geometry.table.h / PX_PER_MM }
    : null;
  check(
    `${label}: table stays inside the existing geometry (≤ ${EXPECTED_TABLE_HEIGHT_MM + 0.5} mm tall, ≤ 288 mm wide)`,
    tableMm !== null &&
      tableMm.h <= EXPECTED_TABLE_HEIGHT_MM + 0.5 &&
      tableMm.h >= EXPECTED_TABLE_HEIGHT_MM - 0.5 &&
      tableMm.w <= 288,
    tableMm ? `${tableMm.w.toFixed(2)} x ${tableMm.h.toFixed(2)} mm` : "no table",
  );
}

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
  return pages;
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
  console.log(`  [pdf] ${bulkPdfPath}`);
  console.log(`  [screenshot] ${bulkPng}`);

  /* --- Review loop 1 rework: dense concentration + tier boundaries -------- */

  section("Dense fixture: a 16-item snapshot template (daysPerPage 1)");
  const denseDate = "2026-03-16";
  const tierDate = "2026-03-17";
  const dense16Config = {
    version: 1,
    mainLanguage: "English",
    subLanguage: null,
    daysPerPage: 1,
    items: Array.from({ length: 16 }, (_, i) => ({
      label: `Item${String(i + 1).padStart(2, "0")}`,
      translation: null,
      icon: "None",
    })),
  };
  const denseTemplateId = (
    await pool.query(
      `INSERT INTO sheet_template (user_id, name, config) VALUES ($1, 'Dense 16 items', $2::jsonb) RETURNING id`,
      [userId, JSON.stringify(dense16Config)],
    )
  ).rows[0].id;
  check(
    "16-item template stored (1–16 items at daysPerPage 1 — the FR-18/AC-07 worst case)",
    Boolean(denseTemplateId),
  );

  section("Concentrated log: all 300 entries (FR-18 cap) in ONE item/hour cell");
  await createLogViaUi(page, denseDate, childId, denseTemplateId);
  const logDense = (
    await pool.query(
      "SELECT id FROM day_log WHERE user_id = $1 AND log_date = $2",
      [userId, denseDate],
    )
  ).rows[0].id;
  // All 300 in item 0, hour 08 (minutes cycle 00–59): the exact worst case
  // the loop-1 finding clipped. Inserted at the DB like the bulk log.
  const denseRows = Array.from({ length: 300 }, (_, i) => [
    0,
    "Item01",
    `08:${String(i % 60).padStart(2, "0")}`,
    `v${i}`,
    i % 25 === 0 ? `n${i}` : null,
  ]);
  for (let offset = 0; offset < denseRows.length; offset += 100) {
    const chunk = denseRows.slice(offset, offset + 100);
    const params = [logDense];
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
  const denseEntries = await dbEntries(pool, logDense);
  check("concentrated log holds exactly 300 entries (the FR-18 cap)", denseEntries.length === 300);

  // Marker-free geometry twin: the SAME 16-item snapshot with zero entries.
  // Its print layout is the neutrality baseline the concentrated sheet is
  // compared against, row by row.
  const baselineDate = "2026-03-18";
  await pool.query(
    `INSERT INTO day_log (child_id, user_id, log_date, config_snapshot, template_id)
     SELECT child_id, user_id, $2::date, config_snapshot, template_id
     FROM day_log WHERE id = $1`,
    [logDense, baselineDate],
  );
  await page.goto(
    `${baseUrl}/app/logs/${baselineDate}/print?child=${childId}`,
    { waitUntil: "load" },
  );
  await page.emulateMedia({ media: "print" });
  await page.setViewportSize({ width: 1280, height: 900 });
  const baselineGeometry = await measureMarkerGeometry(page);
  check(
    "marker-free baseline: the same 16-item snapshot prints with no markers",
    baselineGeometry.markers.length === 0 &&
      baselineGeometry.rowHeights.length === 16,
    `${baselineGeometry.markers.length} markers, ${baselineGeometry.rowHeights.length} rows`,
  );
  await page.emulateMedia({ media: null });

  const denseNavStart = Date.now();
  await page.goto(`${baseUrl}/app/logs/${denseDate}/print?child=${childId}`, {
    waitUntil: "load",
  });
  const denseNav = await page.evaluate(() => {
    const entry = performance.getEntriesByType("navigation")[0];
    return {
      responseMs: entry.responseEnd - entry.startTime,
      loadMs: entry.loadEventEnd - entry.startTime,
    };
  });
  check(
    `TR-02: 300-entry concentrated SSR document response in ≤ ${RENDER_BUDGET_MS} ms`,
    denseNav.responseMs <= RENDER_BUDGET_MS,
    `response ${denseNav.responseMs.toFixed(0)} ms (wall ${Date.now() - denseNavStart} ms)`,
  );
  const densePrintT0 = Date.now();
  await page.emulateMedia({ media: "print" });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  const densePrintLayoutMs = Date.now() - densePrintT0;
  check(
    `TR-02: 300-entry concentrated print-media layout in ≤ ${RENDER_BUDGET_MS} ms`,
    densePrintLayoutMs <= RENDER_BUDGET_MS,
    `${densePrintLayoutMs} ms`,
  );

  const denseGeometry = await measureMarkerGeometry(page);
  check(
    "concentrated cell renders exactly 300 markers",
    denseGeometry.markers.length === 300,
    `${denseGeometry.markers.length}`,
  );
  check(
    "every concentrated marker sits in item 0, hour 8",
    denseGeometry.markers.every((marker) => marker.cell === "0:8"),
    denseGeometry.markers.filter((marker) => marker.cell !== "0:8").length +
      " elsewhere",
  );
  check(
    "the concentrated cell uses the dense SVG lattice overlay",
    denseGeometry.markers.every((marker) =>
      marker.overlay.includes("print-entry-overlay-dense"),
    ),
  );
  const denseMarkerSizes = denseGeometry.markers.map(
    (marker) => marker.marker.w / PX_PER_MM,
  );
  check(
    "dense-tier markers are at the 0.36 mm floor (never smaller, no aggregation)",
    denseMarkerSizes.every((mm) => mm >= 0.3 && mm <= 0.5),
    `min ${Math.min(...denseMarkerSizes).toFixed(3)} max ${Math.max(...denseMarkerSizes).toFixed(3)} mm`,
  );
  assertOverlayGeometry(
    "concentrated (300 in one cell)",
    denseGeometry,
    baselineGeometry.rowHeights,
  );
  const densePng = `${artifactDir}/print-dense.png`;
  await page.screenshot({ path: densePng, fullPage: true });
  const denseLayout = await measurePrintLayout(page);
  check(
    "concentrated: the sheet sits exactly on page 1 (top 0, bottom page height)",
    Math.abs(denseLayout.sheetTop) < 1 &&
      Math.abs(denseLayout.sheetBottom - PAGE_HEIGHT_PX) < 2,
    `top ${denseLayout.sheetTop} bottom ${denseLayout.sheetBottom}`,
  );
  const denseList = await page.$$eval(
    '[role="table"].print-log-table .print-log-row',
    (rows) => rows.map((row) => ({ id: row.dataset.entryId, text: row.textContent ?? "" })),
  );
  check(
    "concentrated list equals the server order exactly, every entry exactly once",
    JSON.stringify(denseList.map((row) => row.id)) ===
      JSON.stringify(denseEntries.map((entry) => entry.id)) &&
      new Set(denseList.map((row) => row.id)).size === 300,
  );
  const densePdfPath = `${artifactDir}/print-dense.pdf`;
  await page.pdf({ path: densePdfPath, preferCSSPageSize: true });
  const densePdf = parsePdfSummary(readFileSync(densePdfPath));
  assertMediaBoxes(`concentrated PDF (300 in one cell)`, densePdf, denseLayout.expectedPages);
  const densePages = assertPdfRowIntegrity(
    densePdfPath,
    densePdf,
    `concentrated PDF (300 in one cell)`,
  );
  check(
    "concentrated: the list starts on the continuation page (page 2 carries the record, page 1 the sheet)",
    Boolean(densePages) &&
      densePages[0] !== undefined &&
      !densePages[0].includes("Chronological record") &&
      (densePages[1] ?? "").includes("Chronological record"),
  );
  check(
    "concentrated: no trailing blank page (the last page holds list content)",
    denseLayout.listBottom > (densePdf.pageCount - 1) * PAGE_HEIGHT_PX - 1,
    `listBottom ${denseLayout.listBottom} vs pages ${densePdf.pageCount}`,
  );

  // The strategist's condition (7246160377): proof on the ACTUAL generated
  // PDF — rasterize page 1 at 300 dpi and count the separated marks inside
  // the concentrated cell. DOM rectangles alone are not print evidence.
  const denseCellRect = denseGeometry.markers[0].cellRect;
  const denseRaster = rasterizePdfPage(
    densePdfPath,
    1,
    RASTER_DPI,
    `${artifactDir}/dense-page1-${RASTER_DPI}dpi`,
  );
  // Crop inside the cell's 0.25 mm borders (≈3 px at 300 dpi) but outside
  // nothing else: markers start ≥0.55 mm (≈6.5 px) from the cell rect edge.
  const cropInsetPx = 4;
  const denseCropRect = {
    x: denseCellRect.x * RASTER_PER_CSS_PX + cropInsetPx,
    y: denseCellRect.y * RASTER_PER_CSS_PX + cropInsetPx,
    w: denseCellRect.w * RASTER_PER_CSS_PX - 2 * cropInsetPx,
    h: denseCellRect.h * RASTER_PER_CSS_PX - 2 * cropInsetPx,
  };
  const denseCrop = cropImage(denseRaster, denseCropRect);
  const denseCounts = countDarkComponents(denseCrop);
  writePng(`${artifactDir}/dense-cell-300dpi.png`, denseCrop);
  writePng(
    `${artifactDir}/dense-cell-300dpi-zoom4.png`,
    cropImage(denseRaster, denseCropRect, 4),
  );
  writeFileSync(
    `${artifactDir}/dense-raster.json`,
    JSON.stringify(
      {
        dpi: RASTER_DPI,
        method:
          "poppler pdftoppm 300 dpi of the generated print PDF page 1; the concentrated cell crop is binarized and its 8-connected dark components counted (scripts/e2e/pdf-raster.mjs, node-core only)",
        cropRect: denseCropRect,
        rasterSize: { w: denseRaster.width, h: denseRaster.height },
        cropSize: { w: denseCrop.width, h: denseCrop.height },
        components: denseCounts.components,
        marks: denseCounts.marks,
        markAreaMin: denseCounts.markAreaMin,
        markAreaMedian: denseCounts.markAreaMedian,
        markAreaMax: denseCounts.markAreaMax,
        expected: 300,
      },
      null,
      2,
    ),
  );
  check(
    `300 dpi raster of the generated PDF: the concentrated cell holds exactly 300 individually separated marks`,
    denseCounts.marks === 300,
    `components ${denseCounts.components}, counted marks ${denseCounts.marks} (area ≥ ${denseCounts.minAreaPx} px), area min/median/max ${denseCounts.markAreaMin}/${denseCounts.markAreaMedian}/${denseCounts.markAreaMax}`,
  );
  check(
    "300 dpi raster: marks are uniform dots (area spread stays near the ~14 px of a 0.36 mm dot), not one merged blob",
    denseCounts.markAreaMax <= 60 &&
      denseCounts.markAreaMin >= 6 &&
      denseCounts.marks === 300,
    `area min/max ${denseCounts.markAreaMin}/${denseCounts.markAreaMax}`,
  );
  console.log(`  [raster] ${artifactDir}/dense-cell-300dpi.png (+ zoom4, dense-raster.json)`);
  console.log(`  [pdf] ${densePdfPath}`);
  console.log(`  [screenshot] ${densePng}`);
  await page.emulateMedia({ media: null });

  section("Tier log: 1 / 2 / 3 / 8-entry cells exercise every overlay tier");
  await createLogViaUi(page, tierDate, childId, denseTemplateId);
  const logTier = (
    await pool.query(
      "SELECT id FROM day_log WHERE user_id = $1 AND log_date = $2",
      [userId, tierDate],
    )
  ).rows[0].id;
  // One cell per count: (1,09)×1, (2,10)×2, (3,11)×3 stay sparse; (4,12)×8
  // is the medium boundary (the 4th 2.8 mm mark cannot fit a cell).
  const tierCells = [
    { item: 1, hour: 9, count: 1 },
    { item: 2, hour: 10, count: 2 },
    { item: 3, hour: 11, count: 3 },
    { item: 4, hour: 12, count: 8 },
  ];
  const tierRows = [];
  for (const cell of tierCells) {
    for (let i = 0; i < cell.count; i += 1) {
      tierRows.push([
        cell.item,
        `Item${String(cell.item + 1).padStart(2, "0")}`,
        `${String(cell.hour).padStart(2, "0")}:${String(i).padStart(2, "0")}`,
        `v${cell.item}-${i}`,
        null,
      ]);
    }
  }
  {
    const params = [logTier];
    const tuples = tierRows.map((row, j) => {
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
  const tierEntries = await dbEntries(pool, logTier);
  check("tier log holds exactly 14 entries (1+2+3+8)", tierEntries.length === 14);

  await page.goto(`${baseUrl}/app/logs/${tierDate}/print?child=${childId}`, {
    waitUntil: "load",
  });
  await page.emulateMedia({ media: "print" });
  await page.setViewportSize({ width: 1280, height: 900 });
  const tierGeometry = await measureMarkerGeometry(page);
  check("tier log renders exactly 14 markers", tierGeometry.markers.length === 14);
  for (const cell of tierCells) {
    const cellKey = `${cell.item}:${cell.hour}`;
    const cellMarkers = tierGeometry.markers.filter(
      (marker) => marker.cell === cellKey,
    );
    const tier = cell.count <= 3 ? "sparse" : "medium";
    check(
      `cell ${cellKey} (${cell.count} entries) uses the ${tier} overlay tier`,
      cellMarkers.length === cell.count &&
        cellMarkers.every((marker) =>
          marker.overlay.includes(`print-entry-overlay-${tier}`),
        ),
      cellMarkers.map((marker) => marker.overlay).join(" | "),
    );
    const sizes = cellMarkers.map((marker) => marker.marker.w / PX_PER_MM);
    const [minMm, maxMm] = tier === "sparse" ? [2.6, 3.0] : [0.8, 1.3];
    check(
      `cell ${cellKey} (${cell.count} entries) markers keep the ${tier} size (${minMm}–${maxMm} mm)`,
      sizes.every((mm) => mm >= minMm && mm <= maxMm),
      sizes.map((mm) => mm.toFixed(2)).join(","),
    );
  }
  assertOverlayGeometry(
    "tier log (1/2/3/8-entry cells)",
    tierGeometry,
    baselineGeometry.rowHeights,
  );
  const tierList = await page.$$eval(
    '[role="table"].print-log-table .print-log-row',
    (rows) => rows.map((row) => ({ id: row.dataset.entryId, text: row.textContent ?? "" })),
  );
  check(
    "tier list equals the server order exactly, every entry exactly once",
    JSON.stringify(tierList.map((row) => row.id)) ===
      JSON.stringify(tierEntries.map((entry) => entry.id)),
  );
  const tierPng = `${artifactDir}/print-tier.png`;
  await page.screenshot({ path: tierPng, fullPage: true });
  const tierLayout = await measurePrintLayout(page);
  check(
    "tier: the sheet sits exactly on page 1",
    Math.abs(tierLayout.sheetTop) < 1 &&
      Math.abs(tierLayout.sheetBottom - PAGE_HEIGHT_PX) < 2,
    `top ${tierLayout.sheetTop} bottom ${tierLayout.sheetBottom}`,
  );
  const tierPdfPath = `${artifactDir}/print-tier.pdf`;
  await page.pdf({ path: tierPdfPath, preferCSSPageSize: true });
  const tierPdf = parsePdfSummary(readFileSync(tierPdfPath));
  assertMediaBoxes("tier PDF", tierPdf, tierLayout.expectedPages);
  assertPdfRowIntegrity(tierPdfPath, tierPdf, "tier PDF");
  check(
    "tier: no trailing blank page (the last page holds list content)",
    tierLayout.listBottom > (tierPdf.pageCount - 1) * PAGE_HEIGHT_PX - 1,
    `listBottom ${tierLayout.listBottom} vs pages ${tierPdf.pageCount}`,
  );
  await page.emulateMedia({ media: null });
  console.log(`  [pdf] ${tierPdfPath}`);
  console.log(`  [screenshot] ${tierPng}`);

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
        dense: {
          entries: 300,
          pages: denseLayout.expectedPages,
          pdfPages: densePdf.pageCount,
          responseMs: Number(denseNav.responseMs.toFixed(1)),
          printLayoutMs: densePrintLayoutMs,
          rasterDpi: RASTER_DPI,
          rasterMarks: denseCounts.marks,
        },
        tier: {
          entries: 14,
          pages: tierLayout.expectedPages,
          pdfPages: tierPdf.pageCount,
        },
      },
      null,
      2,
    ),
  );

  await browser.close();
  await pool.end();

  console.log(`\n=== log-print E2E: ${passes} pass / ${failures} fail ===`);
  if (failures > 0) {
    process.exit(1);
  }
}

await main();

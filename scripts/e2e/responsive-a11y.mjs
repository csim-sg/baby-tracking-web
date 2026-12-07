// Responsive + accessibility E2E for the digital UI (issue #32; AC-08, AC-17;
// FR-38/FR-39/FR-46; TR-15).
//
// Run against the PRODUCTION build on a free port with a disposable
// PostgreSQL 16 (self-host mode; no SMTP, so sign-up completes without
// verification):
//
//   npm run build
//   DEPLOYMENT_MODE=selfhost DATABASE_URL=… AUTH_SECRET=… \
//     APP_URL=http://127.0.0.1:PORT PORT=PORT npm run start &
//   BASE_URL=http://127.0.0.1:PORT DATABASE_URL=… \
//     SCREENSHOT_DIR=/tmp/… node scripts/e2e/responsive-a11y.mjs
//
// For every digital surface (auth pages, /app dashboard, templates list and
// editor, logs history and editor, filled print view, settings) at the five
// issue viewports (320/390/768/1024/1366 CSS px) it asserts:
//   - no document-level horizontal scroll (scrollWidth <= innerWidth);
//   - every visible interactive control has an accessible name and every
//     form control a programmatic label;
//   - interactive controls meet the 24x24 CSS px minimum (WCAG 2.5.8) and
//     buttons/inputs/selects/textareas and standalone links meet the 44 px
//     recommendation (inline links inside a sentence are exempt per 2.5.8);
//   - an axe-core scan (wcag2a/2aa/21aa/22aa tags) has no violations
//     (color-contrast is evaluated too);
//   - no GTM/analytics/Sentry script or request is present on any digital
//     route (FR-38; AC-17), and the notes/not-medical-advice copy is present
//     on the entry editor (FR-39).
// It also drives the core entry flow keyboard-only (Tab/Enter/Space; no
// pointer) and with touch taps on a touch-emulated context, checks that
// keyboard focus has a visible indicator on every tab stop of the entry
// editor, and writes full-page screenshots to SCREENSHOT_DIR.
//
// The harness only records what it actually ran: it drives headless Chrome
// via Playwright (desktop Chrome UA; touch/mobile emulation at the phone and
// tablet widths). It is NOT a substitute for the manual iOS/iPadOS Safari
// and Android Chrome checks; those are recorded separately.
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    "base-url": {
      type: "string",
      default: process.env.BASE_URL ?? "http://127.0.0.1:4732",
    },
    "screenshot-dir": {
      type: "string",
      default: process.env.SCREENSHOT_DIR ?? "/tmp/responsive-a11y",
    },
    "report-file": {
      type: "string",
      default: process.env.REPORT_FILE ?? "",
    },
    // Cloud shape: HTTPS APP_URL (self-signed proxy is fine), SMTP, Stripe
    // env set to dummy values; the harness marks the new account's email
    // verified and seeds an `active` subscription row directly in PostgreSQL
    // (DATABASE_URL) so the billing page and the Billing nav link render.
    // Checkout/Portal behaviour itself is covered by scripts/e2e/billing-ui.mjs.
    cloud: { type: "boolean", default: false },
  },
  strict: true,
});

const baseUrl = values["base-url"].replace(/\/$/, "");
const screenshotDir = values["screenshot-dir"];
const reportFile = values["report-file"];
const CHROME = process.env.PARITY_CHROME_EXECUTABLE || undefined;
const require = createRequire(import.meta.url);
const AXE_PATH = require.resolve("axe-core/axe.min.js");

const VIEWPORTS = [
  { name: "320", width: 320, height: 640, touch: true },
  { name: "390", width: 390, height: 844, touch: true },
  { name: "768", width: 768, height: 1024, touch: true },
  { name: "1024", width: 1024, height: 768, touch: false },
  { name: "1366", width: 1366, height: 768, touch: false },
];

let failures = 0;
let passes = 0;
const report = { baseUrl, results: [], advisories: [] };

function check(label, ok, detail) {
  report.results.push({ label, ok, detail: ok ? undefined : detail });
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

async function newContext(browser, viewport, storageState) {
  const context = await browser.newContext({
    storageState,
    viewport: { width: viewport.width, height: viewport.height },
    hasTouch: viewport.touch,
    isMobile: viewport.touch && viewport.width < 768,
    deviceScaleFactor: 1,
    ignoreHTTPSErrors: values.cloud,
  });
  // Record every request origin so the no-analytics check is wire-level.
  context.__requests = [];
  context.on("request", (request) => {
    context.__requests.push(request.url());
  });
  return context;
}

function todayLocal() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

async function waitStatus(page, pattern) {
  await page.waitForFunction(
    (source) =>
      Array.from(document.querySelectorAll("[role=status]")).some((node) =>
        new RegExp(source, "i").test(node.textContent ?? ""),
      ),
    pattern,
    { timeout: 20000 },
  );
}

async function signUp(page, email, password) {
  await page.goto(`${baseUrl}/sign-up`, { waitUntil: "load" });
  await page.fill("#email", email);
  await page.fill("#password", password);
  await page.click("button[type=submit]");
  await waitStatus(page, "Your account is ready|Check your inbox");
}

async function signIn(page, email, password) {
  await page.goto(`${baseUrl}/sign-in`, { waitUntil: "load" });
  await page.fill("#email", email);
  await page.fill("#password", password);
  await page.click("button[type=submit]");
  await page.waitForURL(`${baseUrl}/app`, { timeout: 20000 });
}

/** In-page audit: overflow, names/labels, target sizes. */
const AUDIT = () => {
  const out = {
    overflow: {
      scrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      innerWidth: window.innerWidth,
    },
    unnamed: [],
    unlabelled: [],
    tooSmall: [],
    belowRecommended: [],
    inlineExempt: 0,
    headingsOk: true,
    mainCount: document.querySelectorAll("main, [role=main]").length,
    h1Count: document.querySelectorAll("h1").length,
    title: document.title,
    lang: document.documentElement.lang,
    focusInvisible: [],
  };
  const describe = (element) =>
    `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ""}${
      element.getAttribute("name") ? `[name=${element.getAttribute("name")}]` : ""
    } "${(element.textContent ?? "").trim().slice(0, 30)}"`;
  const visible = (element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return (
      rect.width > 0 &&
      rect.height > 0 &&
      style.visibility !== "hidden" &&
      style.display !== "none"
    );
  };
  const accessibleName = (element) => {
    const labelledby = element.getAttribute("aria-labelledby");
    if (labelledby) {
      const text = labelledby
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? "")
        .join(" ")
        .trim();
      if (text) return text;
    }
    const aria = element.getAttribute("aria-label");
    if (aria && aria.trim()) return aria.trim();
    if (
      element instanceof HTMLInputElement ||
      element instanceof HTMLSelectElement ||
      element instanceof HTMLTextAreaElement
    ) {
      const label = Array.from(element.labels ?? [])
        .map((node) => node.textContent ?? "")
        .join(" ")
        .trim();
      if (label) return label;
      if (element instanceof HTMLInputElement && element.type === "submit")
        return element.value;
      return "";
    }
    const text = (element.textContent ?? "").trim();
    if (text) return text;
    const title = element.getAttribute("title");
    return title?.trim() ?? "";
  };
  const selector =
    "a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [tabindex]:not([tabindex='-1'])";
  for (const element of document.querySelectorAll(selector)) {
    if (!visible(element)) continue;
    if (!accessibleName(element)) out.unnamed.push(describe(element));
    const isControl =
      element instanceof HTMLInputElement ||
      element instanceof HTMLSelectElement ||
      element instanceof HTMLTextAreaElement;
    if (isControl && !accessibleName(element)) out.unlabelled.push(describe(element));
    const rect = element.getBoundingClientRect();
    // Visually-hidden skip link: only shown (and then sized) on focus.
    if (rect.width <= 1 && rect.height <= 1) continue;
    if (element instanceof HTMLInputElement && element.type === "checkbox") {
      // Checkbox/radio hit area is the wrapping label when one exists.
      const label = element.closest("label");
      if (label) {
        const labelRect = label.getBoundingClientRect();
        if (labelRect.height >= 44) continue;
      }
    }
    const style = getComputedStyle(element);
    const isInlineLink =
      element.tagName === "A" &&
      style.display === "inline" &&
      (() => {
        const parent = element.parentElement;
        if (!parent) return false;
        const own = (parent.textContent ?? "").trim();
        const link = (element.textContent ?? "").trim();
        return own.length > link.length + 2;
      })();
    if (isInlineLink) {
      out.inlineExempt += 1;
      continue;
    }
    if (rect.width < 24 || rect.height < 24) {
      out.tooSmall.push(`${describe(element)} ${Math.round(rect.width)}x${Math.round(rect.height)}`);
    }
    if (rect.height < 44 || rect.width < 44) {
      out.belowRecommended.push(
        `${describe(element)} ${Math.round(rect.width)}x${Math.round(rect.height)}`,
      );
    }
  }
  return out;
};

async function axeScan(page) {
  await page.addScriptTag({ path: AXE_PATH });
  return page.evaluate(async () => {
    const result = await window.axe.run(document, {
      runOnly: {
        type: "tag",
        values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
      },
    });
    // Recorded exception: the printed A4 sheet subtree and the print-only
    // chronological list use the approved print palette (FR-04/ADR-001,
    // OD-10; print layout is out of scope for #32), so their colour-contrast
    // findings are not counted against the digital UI.
    return result.violations
      .map((violation) => ({
        id: violation.id,
        impact: violation.impact,
        help: violation.help,
        nodes: violation.nodes
          .filter(
            (node) =>
              !(
                violation.id === "color-contrast" &&
                document
                  .querySelector(node.target[0])
                  ?.closest(".log-print-sheet, .print-log-list")
              ),
          )
          .slice(0, 6)
          .map((node) => node.target.join(" ")),
      }))
      .filter((violation) => violation.nodes.length > 0);
  });
}

async function auditPage(page, context, label, viewport, path, options = {}) {
  await page.goto(`${baseUrl}${path}`, { waitUntil: "load" });
  if (options.ready) {
    await page.waitForSelector(options.ready, { timeout: 20000 });
  }
  // Let hydration settle so client-rendered state is in the DOM.
  await page.waitForTimeout(250);
  const audit = await page.evaluate(AUDIT);
  const tag = `${label} @${viewport.name}`;
  check(
    `${tag}: no document-level horizontal scroll`,
    audit.overflow.scrollWidth <= audit.overflow.innerWidth &&
      audit.overflow.bodyScrollWidth <= audit.overflow.innerWidth,
    JSON.stringify(audit.overflow),
  );
  check(
    `${tag}: every interactive control has an accessible name/label`,
    audit.unnamed.length === 0,
    audit.unnamed.join("; "),
  );
  check(
    `${tag}: controls >= 24x24 CSS px (WCAG 2.5.8)`,
    audit.tooSmall.length === 0,
    audit.tooSmall.join("; "),
  );
  check(
    `${tag}: controls and standalone links >= 44 px (recommended)`,
    audit.belowRecommended.length === 0,
    audit.belowRecommended.slice(0, 8).join("; "),
  );
  check(
    `${tag}: one <main>, one <h1>, a page <title>, <html lang>`,
    audit.mainCount === 1 &&
      audit.h1Count === 1 &&
      audit.title.length > 0 &&
      audit.lang.length > 0,
    JSON.stringify({
      main: audit.mainCount,
      h1: audit.h1Count,
      title: audit.title,
      lang: audit.lang,
    }),
  );
  const violations = await axeScan(page);
  check(
    `${tag}: axe-core WCAG 2.x A/AA scan has no violations`,
    violations.length === 0,
    JSON.stringify(violations),
  );
  const origins = context.__requests.filter((url) =>
    /googletagmanager|google-analytics|doubleclick|sentry|segment\.|mixpanel|hotjar|plausible|posthog/i.test(
      url,
    ),
  );
  check(
    `${tag}: no GTM/analytics/Sentry request`,
    origins.length === 0,
    origins.join(", "),
  );
  const hasAnalyticsGlobal = await page.evaluate(
    () =>
      "dataLayer" in window ||
      "google_tag_manager" in window ||
      "Sentry" in window ||
      "__SENTRY__" in window,
  );
  check(`${tag}: no analytics globals on the page`, !hasAnalyticsGlobal);
  if (screenshotDir) {
    mkdirSync(screenshotDir, { recursive: true });
    await page.screenshot({
      path: join(screenshotDir, `${label}-${viewport.name}.png`),
      fullPage: true,
    });
  }
  return audit;
}

/** Tab through the page and verify every stop shows a focus indicator. */
async function keyboardFocusAudit(page, label, maxStops = 120) {
  await page.evaluate(() => {
    document.body.focus();
    window.scrollTo(0, 0);
  });
  const invisible = [];
  let stops = 0;
  const seen = new Set();
  for (let index = 0; index < maxStops; index += 1) {
    await page.keyboard.press("Tab");
    const info = await page.evaluate(() => {
      const element = document.activeElement;
      if (!element || element === document.body) return null;
      const style = getComputedStyle(element);
      const outline =
        style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0;
      const shadow = style.boxShadow && style.boxShadow !== "none";
      const border = element.matches(":focus-visible");
      return {
        key: String(Array.from(document.querySelectorAll("*")).indexOf(element)),
        visible: outline || shadow,
        focusVisible: border,
        text: `${element.tagName.toLowerCase()}#${element.id} "${(element.textContent ?? "").trim().slice(0, 24)}"`,
      };
    });
    if (!info) break;
    if (seen.has(info.key)) break;
    seen.add(info.key);
    stops += 1;
    if (!info.visible) invisible.push(info.text);
  }
  check(
    `${label}: keyboard Tab reaches ${stops} stops and each shows a focus indicator`,
    stops > 3 && invisible.length === 0,
    invisible.join("; "),
  );
}

async function main() {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({
    channel: CHROME ? undefined : "chrome",
    executablePath: CHROME,
  });
  report.browser = `Chrome ${browser.version()}`;
  console.log(`Browser: ${report.browser}`);
  const today = todayLocal();
  const email = `a11y-${Date.now()}@test.example`;
  const password = "a11y-pass-12345678";

  section("Setup: account, child, template, day log with entries");
  const setupContext = await newContext(browser, VIEWPORTS[4]);
  const setup = await setupContext.newPage();
  await signUp(setup, email, password);
  if (values.cloud) {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    await pool.query('UPDATE "user" SET "emailVerified" = true WHERE email = $1', [email]);
    await pool.query(
      `INSERT INTO subscription (user_id, stripe_customer_id, stripe_subscription_id, price_id, status, current_period_end)
       SELECT id, 'cus_a11y_' || id, 'sub_a11y_' || id, 'price_a11y', 'active', now() + interval '20 days'
       FROM "user" WHERE email = $1`,
      [email],
    );
    await pool.end();
  }
  await signIn(setup, email, password);
  await setup.goto(`${baseUrl}/app`, { waitUntil: "load" });
  await setup.fill("#new-nickname", "Ada");
  await setup.click("form:has(#new-nickname) button[type=submit]");
  await waitStatus(setup, "Added");
  const childId = await setup.evaluate(async () => {
    const link = document.querySelector('a[href*="child="]');
    return link ? new URL(link.href).searchParams.get("child") : null;
  });
  await setup.goto(`${baseUrl}/app/templates`, { waitUntil: "load" });
  await setup.fill("#new-template-name", "Day template");
  await setup.click("form:has(#new-template-name) button[type=submit]");
  await setup.waitForURL(/\/app\/templates\/[0-9a-f-]{36}$/i, {
    timeout: 20000,
  });
  const templateUrl = setup.url().replace(baseUrl, "");
  let resolvedChildId = childId;
  if (!resolvedChildId) {
    await setup.goto(`${baseUrl}/app/logs`, { waitUntil: "load" });
    resolvedChildId = await setup.$eval("#new-log-child", (node) => node.value);
  }
  const logPath = `/app/logs/${today}?child=${resolvedChildId}`;
  await setup.goto(`${baseUrl}${logPath}`, { waitUntil: "load" });
  await setup.click('button:has-text("Create log")');
  await setup.waitForSelector("#add-time-0", { timeout: 20000 });
  for (const [index, value] of ["wet", "dirty"].entries()) {
    await setup.fill(`#add-time-${index}`, `0${7 + index}:30`);
    await setup.fill(`#add-value-${index}`, value);
    await setup.fill(`#add-note-${index}`, "Slept well");
    await setup.click(`form:has(#add-time-${index}) button[type=submit]`);
    await waitStatus(setup, "Entry saved");
  }
  // One real sign-in; later contexts reuse the session (the sign-in
  // endpoint is rate limited, which is correct and must stay that way).
  const session = await setupContext.storageState();
  await setupContext.close();
  check("setup completed (child, template, log, two entries)", true);

  const unauthPages = [
    ["sign-in", "/sign-in", { ready: "#email" }],
    ["sign-up", "/sign-up", { ready: "#email" }],
    ["forgot-password", "/forgot-password", { ready: "#email" }],
    ["reset-password", "/reset-password?token=invalid", {}],
    ["verify-email", "/verify-email?status=pending&email=a%40b.example", {}],
  ];
  const authPages = [
    ["dashboard", "/app", { ready: "#new-nickname" }],
    ["templates-list", "/app/templates", { ready: "#new-template-name" }],
    ["template-editor", templateUrl, {}],
    ["logs-history", "/app/logs", { ready: "#new-log-date" }],
    ["log-editor", logPath, { ready: "#add-time-0" }],
    ["log-print", `/app/logs/${today}/print?child=${resolvedChildId}`, {}],
    ["settings", "/app/settings", {}],
  ];
  if (values.cloud) {
    authPages.push(["billing", "/app/billing", {}]);
  }

  for (const viewport of VIEWPORTS) {
    section(`Viewport ${viewport.name} (${viewport.width}x${viewport.height}, touch=${viewport.touch})`);
    const anon = await newContext(browser, viewport);
    const anonPage = await anon.newPage();
    for (const [label, path, options] of unauthPages) {
      await auditPage(anonPage, anon, label, viewport, path, options);
    }
    await anon.close();
    const context = await newContext(browser, viewport, session);
    const page = await context.newPage();
    for (const [label, path, options] of authPages) {
      await auditPage(page, context, label, viewport, path, options);
    }
    await context.close();
  }

  section("Keyboard-only core entry flow (no pointer) at 390 px");
  {
    const viewport = VIEWPORTS[1];
    const context = await newContext(browser, { ...viewport, touch: false }, session);
    const page = await context.newPage();
    await page.goto(`${baseUrl}${logPath}`, { waitUntil: "load" });
    await page.waitForSelector("#add-time-0");
    await page.waitForTimeout(250);
    await keyboardFocusAudit(page, "log-editor @390");
    // Keyboard: focus the third item's value field via Tab only, type, Enter.
    await page.evaluate(() => {
      document.body.focus();
      window.scrollTo(0, 0);
    });
    let reached = false;
    for (let index = 0; index < 200 && !reached; index += 1) {
      await page.keyboard.press("Tab");
      reached = await page.evaluate(
        () => document.activeElement?.id === "add-value-2",
      );
    }
    check("Tab alone reaches the third item's value field", reached);
    await page.keyboard.type("keyboard-only");
    await page.keyboard.press("Enter");
    await waitStatus(page, "Entry saved");
    const saved = await page.evaluate(() =>
      Array.from(document.querySelectorAll("li")).some((li) =>
        (li.textContent ?? "").includes("keyboard-only"),
      ),
    );
    check("Enter submits the keyboard-typed entry and it appears", saved);
    // Keyboard: Edit via Space on the focused Edit button, then Escape-free cancel.
    const editFocused = await page.evaluate(() => {
      const edit = Array.from(document.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Edit",
      );
      edit?.focus();
      return document.activeElement === edit;
    });
    await page.keyboard.press("Space");
    const editOpen = await page.waitForSelector('[id^="edit-time-"]', {
      timeout: 5000,
    }).then(() => true).catch(() => false);
    check("a focused Edit button opens the edit form with Space", editFocused && editOpen);
    await context.close();
  }

  section("Touch tap flow on emulated phone (390 px)");
  {
    const viewport = VIEWPORTS[1];
    const context = await newContext(browser, viewport, session);
    const page = await context.newPage();
    await page.goto(`${baseUrl}${logPath}`, { waitUntil: "load" });
    await page.waitForSelector("#add-time-1");
    await page.waitForTimeout(250);
    await page.locator("#add-value-1").tap();
    await page.keyboard.type("tapped");
    await page.locator("form:has(#add-time-1) button[type=submit]").tap();
    await waitStatus(page, "Entry saved");
    check("tap + type + tap-submit saves an entry on a touch phone context", true);
    const sizes = await page.evaluate(() => {
      const control = document.querySelector("#add-value-1");
      const button = document.querySelector("form:has(#add-time-1) button[type=submit]");
      const fontSize = parseFloat(getComputedStyle(control).fontSize);
      return {
        controlH: control.getBoundingClientRect().height,
        buttonH: button.getBoundingClientRect().height,
        fontSize,
      };
    });
    check(
      "phone inputs are >= 44 px tall with >= 16 px text (no iOS focus-zoom)",
      sizes.controlH >= 44 && sizes.buttonH >= 44 && sizes.fontSize >= 16,
      JSON.stringify(sizes),
    );
    await context.close();
  }

  section("Notes/privacy copy (FR-39) and no client analytics (FR-38; AC-17)");
  {
    const context = await newContext(browser, VIEWPORTS[1], session);
    const page = await context.newPage();
    await page.goto(`${baseUrl}${logPath}`, { waitUntil: "load" });
    const text = (await page.textContent("main")) ?? "";
    check(
      "entry editor says notes are optional and not medical advice",
      /optional/i.test(text) && /not medical advice/i.test(text),
    );
    check(
      "no 'offline', 'native app', 'Pencil' or sharing promise on the entry editor",
      !/offline|native app|apple pencil|share with|invite caregiver/i.test(text),
    );
    const html = await page.content();
    check(
      "no analytics script tags in the app document",
      !/googletagmanager|gtag\(|sentry|dataLayer/i.test(html),
    );
    await context.close();
  }

  await browser.close();
  console.log(`\n${passes} passed, ${failures} failed`);
  if (reportFile) {
    writeFileSync(reportFile, JSON.stringify(report, null, 2));
  }
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

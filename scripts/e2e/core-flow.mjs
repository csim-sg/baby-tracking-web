// Integrated self-host/core digital flow E2E (issue #36; SPEC Testing
// Strategy → End-to-end; AC-02/AC-04/AC-05/AC-06/AC-07/AC-12).
//
// One continuous Playwright session against the PRODUCTION build:
//   sign-up → Mailpit verification → child → template → day log →
//   add/edit entries → reload persistence → history → filled print PDF
//   (page count + A4 landscape MediaBox) → second-context isolation →
//   authenticated billing 404 / no Stripe / no GTM.
//
// Run against a free port with SMTP pointed at Mailpit and a disposable
// migrated PostgreSQL 16 (self-host mode; Stripe unset):
//
//   npm run build
//   DEPLOYMENT_MODE=selfhost DATABASE_URL=… AUTH_SECRET=… APP_URL=http://127.0.0.1:PORT \
//     SMTP_HOST=127.0.0.1 SMTP_PORT=… SMTP_USER=x SMTP_PASSWORD=x SMTP_FROM=noreply@test.example \
//     PORT=PORT npm run start &
//   BASE_URL=http://127.0.0.1:PORT DATABASE_URL=… MAILPIT_HTTP_URL=http://127.0.0.1:… \
//     ARTIFACT_DIR=/tmp/… node scripts/e2e/core-flow.mjs
//
// Exit 0 only when every check passes. Skipped/partial runs are failures.
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { parsePdfSummary } from "../parity/pdfbytes.mjs";

const { values } = parseArgs({
  options: {
    "base-url": {
      type: "string",
      default: process.env.BASE_URL ?? "http://127.0.0.1:4740",
    },
    "artifact-dir": {
      type: "string",
      default: process.env.ARTIFACT_DIR ?? "/tmp/t36-core-flow",
    },
    "report-file": {
      type: "string",
      default: process.env.REPORT_FILE ?? "",
    },
  },
  strict: true,
});

const baseUrl = values["base-url"].replace(/\/$/, "");
const artifactDir = values["artifact-dir"];
const reportFile = values["report-file"];
const DATABASE_URL = process.env.DATABASE_URL;
const MAILPIT_HTTP_URL = (process.env.MAILPIT_HTTP_URL ?? "").replace(/\/$/, "");
const CHROME = process.env.PARITY_CHROME_EXECUTABLE || undefined;

const A4_W_PT = 841.92;
const A4_H_PT = 594.96;
const BOX_TOLERANCE_PT = 0.5;

if (!DATABASE_URL) {
  console.error("DATABASE_URL is required");
  process.exit(2);
}
if (!MAILPIT_HTTP_URL) {
  console.error("MAILPIT_HTTP_URL is required (Mailpit HTTP API)");
  process.exit(2);
}

mkdirSync(artifactDir, { recursive: true });

let failures = 0;
let passes = 0;
const checks = [];

function check(label, ok, detail) {
  const row = { label, ok: Boolean(ok), detail: detail ?? null };
  checks.push(row);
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

function todayLocal() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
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
    status: response.status,
  };
}

async function drainMailpit() {
  await fetch(`${MAILPIT_HTTP_URL}/api/v1/messages`, { method: "DELETE" });
}

async function latestMailTo(address) {
  const listResponse = await fetch(
    `${MAILPIT_HTTP_URL}/api/v1/search?query=${encodeURIComponent(address)}`,
  );
  const list = await listResponse.json();
  const message = list.messages?.[0];
  if (!message) return null;
  const detail = await (
    await fetch(`${MAILPIT_HTTP_URL}/api/v1/message/${message.ID}`)
  ).json();
  return { subject: detail.Subject ?? "", text: detail.Text ?? "" };
}

async function launch() {
  const { chromium } = await import("playwright-core");
  return chromium.launch({
    channel: CHROME ? undefined : "chrome",
    executablePath: CHROME,
  });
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
  const notices = await page.$$eval("p[role=status]", (nodes) =>
    nodes.map((node) => node.textContent ?? ""),
  );
  return notices.find((text) => /Your account is ready|Check your inbox/i.test(text)) ?? "";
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

async function main() {
  const pool = await db();
  const today = todayLocal();
  const browser = await launch();
  const contextA = await browser.newContext();
  const page = await contextA.newPage();
  const hosts = new Set();
  page.on("request", (request) => {
    try {
      hosts.add(new URL(request.url()).host);
    } catch {
      // ignore
    }
  });

  section("Self-host no-billing surface (AC-12)");
  const billing = await fetchRoute("/app/billing");
  check(
    "unauthenticated /app/billing → 404 (no billing surface)",
    billing.status === 404,
    String(billing.status),
  );
  const webhook = await fetchRoute("/api/stripe/webhook", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  check(
    "POST /api/stripe/webhook → 404 in self-host",
    webhook.status === 404,
    String(webhook.status),
  );

  section("Sign-up → Mailpit verification (AC-02)");
  await drainMailpit();
  const emailA = `core-a-${Date.now()}@test.example`;
  const passwordA = "core-flow-pass-123456";
  const signUpMessage = await signUpViaUi(page, emailA, passwordA);
  check(
    "sign-up returns the verification inbox message",
    signUpMessage.includes("Check your inbox"),
    signUpMessage,
  );
  const mail = await latestMailTo(emailA);
  check(
    "verification email delivered with a token link",
    mail !== null && mail.text.includes("/verify-email?token="),
    mail ? mail.subject : "no mail",
  );
  const token = mail
    ? new URL(
        mail.text.match(/https?:\/\/\S*verify-email\?token=([^\s]+)/)?.[0] ?? "",
      ).searchParams.get("token")
    : null;
  check("verification token extracted", Boolean(token));
  await page.goto(`${baseUrl}/verify-email?token=${token}`, { waitUntil: "load" });
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll("p[role=status]")).some((p) =>
        /verified|invalid|expired/i.test(p.textContent ?? ""),
      ),
    undefined,
    { timeout: 30000 },
  );
  const verifyStatus = (await page.textContent("p[role=status]")) ?? "";
  check("email verification succeeds", verifyStatus.includes("verified"), verifyStatus);
  await page.goto(`${baseUrl}/app`, { waitUntil: "load" });
  check("post-verify session reaches /app", page.url().startsWith(`${baseUrl}/app`), page.url());

  section("Child → template → day log → entries (AC-05/AC-06)");
  await createChildViaUi(page, "Ada");
  const userId = (
    await pool.query('SELECT id FROM "user" WHERE email = $1', [emailA])
  ).rows[0].id;
  const childId = (
    await pool.query(
      "SELECT id FROM child_profile WHERE user_id = $1 ORDER BY created_at LIMIT 1",
      [userId],
    )
  ).rows[0].id;
  check("child profile persisted", Boolean(childId));

  await page.goto(`${baseUrl}/app/templates`, { waitUntil: "load" });
  await page.fill("#new-template-name", "Core template");
  await page.click('form:has(#new-template-name) button[type=submit]');
  const templateOk = await page
    .waitForURL(/\/app\/templates\/[0-9a-f-]{36}$/i, { timeout: 20000 })
    .then(() => true)
    .catch(() => false);
  check("template created from defaults", templateOk, page.url());
  const templateId = page.url().split("/").pop();

  await page.goto(`${baseUrl}/app/logs/${today}?child=${childId}`, {
    waitUntil: "load",
  });
  await page.waitForSelector("#new-log-template-select, #add-time-0", {
    timeout: 20000,
  });
  if (await page.$("#new-log-template-select")) {
    await page.selectOption("#new-log-template-select", templateId);
    await page.click('button:has-text("Create log")');
  }
  check(
    "day log editor ready for entry writes",
    await page.waitForSelector("#add-time-0", { timeout: 20000 }).then(() => true, () => false),
  );

  await page.fill("#add-time-0", "08:30");
  await page.fill("#add-value-0", "wet");
  const measurement = await page.evaluate(() => {
    return new Promise((resolve) => {
      const t0 = performance.now();
      const form = document.querySelector("#add-time-0")?.closest("form");
      form?.querySelector("button[type=submit]")?.click();
      const poll = () => {
        const el = document.querySelector("[role=status]");
        if (el && /Saving/i.test(el.textContent ?? "")) {
          resolve({ pendingMs: performance.now() - t0 });
          return;
        }
        if (performance.now() - t0 > 2000) {
          resolve({ pendingMs: null });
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
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll("section:has(#item-0-heading) li")).some((li) =>
        /wet/i.test(li.textContent ?? ""),
      ),
    undefined,
    { timeout: 20000 },
  );

  await page.fill("#add-time-1", "09:15");
  await page.fill("#add-note-1", "after feed");
  await page.click('form:has(#add-time-1) button[type=submit]');
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll("section:has(#item-1-heading) li")).some((li) =>
        /after feed/i.test(li.textContent ?? ""),
      ),
    undefined,
    { timeout: 20000 },
  );

  await page.click('section:has(#item-0-heading) li button:has-text("Edit")');
  const editValue = await page.$('form:has(button:has-text("Save entry")) input[type=text]');
  await editValue.fill("wet-heavy");
  await page.click('button:has-text("Save entry")');
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll("[role=status]")).some((p) =>
        /Entry saved/i.test(p.textContent ?? ""),
      ) || document.body.innerText.includes("wet-heavy"),
    undefined,
    { timeout: 20000 },
  );
  check("entry edit persisted in the editor", ((await page.textContent("body")) ?? "").includes("wet-heavy"));

  section("Reload persistence (AC-06)");
  await page.reload({ waitUntil: "load" });
  const afterReload = (await page.textContent("body")) ?? "";
  check("reload keeps wet-heavy entry", afterReload.includes("wet-heavy"), afterReload.slice(0, 120));
  check("reload keeps after-feed note", afterReload.includes("after feed"));

  section("History (AC-06)");
  await page.goto(`${baseUrl}/app/logs`, { waitUntil: "load" });
  const history = (await page.textContent("body")) ?? "";
  check(
    "history lists today's log with child nickname and counts",
    history.includes(today) && history.includes("Ada") && /2/.test(history),
    history.slice(0, 200),
  );

  section("Filled print + browser PDF (AC-07)");
  await page.goto(`${baseUrl}/app/logs/${today}/print?child=${childId}`, {
    waitUntil: "load",
  });
  const printBody = (await page.textContent("body")) ?? "";
  const markerCount = await page.$$eval(".print-entry-marker", (nodes) => nodes.length);
  check("filled print shows entry markers", markerCount >= 2, `markers=${markerCount}`);
  check("filled print chronological list keeps wet-heavy", printBody.includes("wet-heavy"));
  check("filled print chronological list keeps after feed", printBody.includes("after feed"));
  check(
    "filled print has no GTM marker",
    !printBody.includes("googletagmanager") && !printBody.includes("GTM-"),
  );

  const pdfPath = `${artifactDir}/core-flow-print.pdf`;
  await page.emulateMedia({ media: "print" });
  await page.pdf({ path: pdfPath, preferCSSPageSize: true });
  const pdf = parsePdfSummary(readFileSync(pdfPath));
  check("browser PDF has at least one page", pdf.pageCount >= 1, String(pdf.pageCount));
  const badBoxes = pdf.mediaBoxes.filter(
    (box) =>
      Math.abs(box.width - A4_W_PT) > BOX_TOLERANCE_PT ||
      Math.abs(box.height - A4_H_PT) > BOX_TOLERANCE_PT,
  );
  check(
    "every PDF MediaBox is A4 landscape ±0.5 pt",
    badBoxes.length === 0 && pdf.mediaBoxes.length >= pdf.pageCount,
    JSON.stringify(badBoxes.slice(0, 2)),
  );
  console.log(`  [pdf] ${pdfPath} pages=${pdf.pageCount}`);

  section("Second-context owner isolation (AC-04)");
  const contextB = await browser.newContext();
  const pageB = await contextB.newPage();
  await drainMailpit();
  const emailB = `core-b-${Date.now()}@test.example`;
  const passwordB = "core-flow-pass-654321";
  await signUpViaUi(pageB, emailB, passwordB);
  const mailB = await latestMailTo(emailB);
  const tokenB = mailB
    ? new URL(
        mailB.text.match(/https?:\/\/\S*verify-email\?token=([^\s]+)/)?.[0] ?? "",
      ).searchParams.get("token")
    : null;
  check("second account verification mail arrived", Boolean(tokenB));
  await pageB.goto(`${baseUrl}/verify-email?token=${tokenB}`, { waitUntil: "load" });
  await pageB.waitForFunction(
    () =>
      Array.from(document.querySelectorAll("p[role=status]")).some((p) =>
        /verified|invalid|expired/i.test(p.textContent ?? ""),
      ),
    undefined,
    { timeout: 30000 },
  );
  await signInViaUi(pageB, emailB, passwordB);
  await pageB.goto(`${baseUrl}/app/logs/${today}?child=${childId}`, {
    waitUntil: "load",
  });
  const foreignEditor = (await pageB.textContent("body")) ?? "";
  check(
    "second context cannot open first owner's log editor content",
    !foreignEditor.includes("wet-heavy") && !foreignEditor.includes("after feed"),
    foreignEditor.slice(0, 160),
  );
  await pageB.goto(`${baseUrl}/app/logs/${today}/print?child=${childId}`, {
    waitUntil: "load",
  });
  const foreignPrint = (await pageB.textContent("body")) ?? "";
  check(
    "second context cannot open first owner's filled print content",
    !foreignPrint.includes("wet-heavy") && !foreignPrint.includes("after feed"),
    foreignPrint.slice(0, 160),
  );

  section("Authenticated billing 404 + no analytics hosts (AC-12/AC-17 self-host)");
  const authBilling = await page.goto(`${baseUrl}/app/billing`, {
    waitUntil: "load",
  });
  check(
    "authenticated /app/billing → 404",
    authBilling?.status() === 404,
    String(authBilling?.status()),
  );
  const forbiddenHosts = [...hosts].filter((host) =>
    /googletagmanager|google-analytics|stripe\.com|sentry/i.test(host),
  );
  check(
    "browser requests never hit GTM/analytics/Stripe/Sentry hosts",
    forbiddenHosts.length === 0,
    forbiddenHosts.join(","),
  );

  await page.screenshot({
    path: `${artifactDir}/core-flow-owner-a.png`,
    fullPage: true,
  });
  await contextB.close();
  await contextA.close();
  await browser.close();
  await pool.end();

  const report = {
    suite: "core-flow",
    issue: 36,
    baseUrl,
    artifactDir,
    browsers: {
      automated: "Google Chrome via playwright-core channel=chrome",
      chromeVersion: process.env.CHROME_VERSION ?? null,
    },
    passes,
    failures,
    checks,
  };
  writeFileSync(`${artifactDir}/core-flow-report.json`, `${JSON.stringify(report, null, 2)}\n`);
  if (reportFile) {
    writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`);
  }

  console.log(`\ncore-flow: ${passes} pass / ${failures} fail`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

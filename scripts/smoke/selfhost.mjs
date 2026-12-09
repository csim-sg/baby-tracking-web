// Self-host Compose smoke (issue #37; AC-03/AC-12/AC-13; FR-09/FR-26/
// FR-40–FR-42). Drives compose.selfhost.yaml end to end in a throwaway
// Compose project with its own volume, exactly as SELF-HOSTING.md documents
// it, with no SMTP and no Stripe configuration:
//
//   node scripts/smoke/selfhost.mjs [--port 3790] [--project toddlebook-selfhost-smoke] [--keep]
//
// Requires Docker with Compose 2.20 or later and Chrome (channel `chrome`,
// or PARITY_CHROME_EXECUTABLE) for playwright-core. The project's volume is
// removed at the start and, unless --keep, at the end.
//
// Phases and what they assert:
//   1. Migration failure: the migration job runs with a wrong database
//      password → it exits non-zero, the app still starts, `/` serves, and
//      /readyz and the digital routes fail closed (503).
//   2. Recovery: `up` without the fault → the job succeeds, /readyz turns 200
//      with only the self-host checks (database, auth; never smtp/stripe).
//   3. Image: migration runner, SQL migrations, reset and purge commands are
//      in the runtime image; the notices directory carries
//      THIRD-PARTY-LICENSES.md whenever the checkout has it; the app
//      container has no Stripe variable.
//   4. Billing/webhook 404, no GTM on `/`.
//   5. Digital workflow in a browser: sign-up without verification, sign-in,
//      child, template, day log, entry, filled print, JSON export,
//      authenticated billing 404. Every browser request host is recorded:
//      only the app and the Google Fonts hosts the stylesheet imports are
//      allowed; no tag manager or analytics host.
//   6. Restart persistence: `down` + `up` (volume kept) → the same session
//      still opens the log and the entry is there.
//   7. Backup/restore as documented: pg_dump, delete the log, pg_restore,
//      the entry is back.
//   8. Operator reset without SMTP inside the app container: sessions are
//      revoked, the old password fails, the new one signs in.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "3790" },
    project: { type: "string", default: "toddlebook-selfhost-smoke" },
    keep: { type: "boolean", default: false },
  },
  strict: true,
});

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const composeFile = join(repoRoot, "compose.selfhost.yaml");
const port = values.port;
const baseUrl = `http://127.0.0.1:${port}`;
const project = values.project;
const CHROME = process.env.PARITY_CHROME_EXECUTABLE || undefined;
const ALLOWED_THIRD_PARTY_HOSTS = new Set(["fonts.googleapis.com", "fonts.gstatic.com"]);
const ANALYTICS_MARKERS = [/googletagmanager/i, /google-analytics/i, /GTM-/, /gtag\(/];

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

function note(message) {
  console.log(`  NOTE  ${message}`);
}

function section(title) {
  console.log(`\n=== ${title} ===`);
}

// --- Compose plumbing -------------------------------------------------------

const workDir = mkdtempSync(join(tmpdir(), "toddlebook-selfhost-smoke-"));
const envFile = join(workDir, "selfhost.env");
const settings = {
  POSTGRES_PASSWORD: randomBytes(32).toString("hex"),
  AUTH_SECRET: randomBytes(48).toString("base64"),
  APP_URL: baseUrl,
  TODDLEBOOK_BIND_ADDRESS: "127.0.0.1",
  TODDLEBOOK_PORT: port,
  TRUST_PROXY_HOPS: "0",
  TODDLEBOOK_IMAGE: "toddlebook:selfhost-smoke",
  SMTP_HOST: "",
  SMTP_PORT: "",
  SMTP_USER: "",
  SMTP_PASSWORD: "",
  SMTP_FROM: "",
};
writeFileSync(
  envFile,
  Object.entries(settings)
    .map(([name, value]) => `${name}=${value}`)
    .join("\n") + "\n",
  { mode: 0o600 },
);

// Shell variables override --env-file in Compose; drop every setting name so
// the run depends on the env file alone.
const childEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !(name in settings) && !name.startsWith("STRIPE_"),
  ),
);

function compose(args, { overrides = [], input, env = {}, binary = false } = {}) {
  const files = [composeFile, ...overrides].flatMap((file) => ["-f", file]);
  const result = spawnSync(
    "docker",
    ["compose", "-p", project, ...files, "--env-file", envFile, ...args],
    {
      cwd: repoRoot,
      env: { ...childEnv, ...env },
      input,
      encoding: binary ? "buffer" : "utf8",
      maxBuffer: 256 * 1024 * 1024,
    },
  );
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function composeOrThrow(args, options) {
  const result = compose(args, options);
  if (result.status !== 0) {
    throw new Error(`docker compose ${args.join(" ")} failed:\n${result.stderr}`);
  }
  return result;
}

function psql(sql) {
  return composeOrThrow([
    "exec", "-T", "postgres",
    "psql", "-U", "toddlebook", "-d", "toddlebook", "-At", "-v", "ON_ERROR_STOP=1", "-c", sql,
  ]).stdout.trim();
}

function serviceState(service) {
  const result = composeOrThrow(["ps", "-a", "--format", "json", service]);
  const rows = result.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return rows[0] ?? null;
}

async function fetchRoute(path, init) {
  try {
    const response = await fetch(new URL(path, baseUrl), { redirect: "manual", ...init });
    const body = await response.text();
    return { status: response.status, body, contentType: response.headers.get("content-type") ?? "" };
  } catch {
    return { status: 0, body: "", contentType: "" };
  }
}

async function waitFor(label, predicate, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return true;
    }
    await new Promise((done) => setTimeout(done, 1000));
  }
  console.error(`  timed out waiting for ${label}`);
  return false;
}

async function readyz() {
  const route = await fetchRoute("/readyz");
  try {
    return { status: route.status, json: JSON.parse(route.body) };
  } catch {
    return { status: route.status, json: null };
  }
}

// --- Browser ------------------------------------------------------------------

const requestHosts = new Set();

async function openBrowser() {
  const { chromium } = await import("playwright-core");
  return chromium.launch({ channel: CHROME ? undefined : "chrome", executablePath: CHROME });
}

async function newContext(browser, storageState) {
  const context = await browser.newContext(storageState ? { storageState } : {});
  context.on("request", (request) => {
    requestHosts.add(new URL(request.url()).host);
  });
  return context;
}

async function signIn(page, email, password) {
  await page.goto(`${baseUrl}/sign-in`, { waitUntil: "load" });
  await page.fill("#email", email);
  await page.fill("#password", password);
  await page.click("button[type=submit]");
}

function todayLocal() {
  const now = new Date();
  return [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
  ].join("-");
}

async function logPageShows(page, logPath, value) {
  await page.goto(`${baseUrl}${logPath}`, { waitUntil: "load" });
  return ((await page.textContent("body")) ?? "").includes(value);
}

// --- Phases -------------------------------------------------------------------

async function migrationFailure() {
  section("1. Migration failure: the app still starts; digital routes fail closed (AC-13; FR-41)");
  const faultFile = join(workDir, "migrate-fault.yaml");
  writeFileSync(
    faultFile,
    [
      "services:",
      "  migrate:",
      "    environment:",
      "      DATABASE_URL: postgres://toddlebook:wrong-password@postgres:5432/toddlebook",
      "",
    ].join("\n"),
  );
  const up = compose(["up", "-d", "--build"], { overrides: [faultFile] });
  check("`up --build` completes even though the migration job fails", up.status === 0, up.stderr.slice(-400));
  const migrate = serviceState("migrate");
  check(
    "the migration job exited non-zero",
    migrate?.State === "exited" && migrate?.ExitCode !== 0,
    JSON.stringify({ state: migrate?.State, exit: migrate?.ExitCode }),
  );
  const migrateLogs = compose(["logs", "--no-log-prefix", "migrate"]).stdout;
  check(
    "the job logged one structured migration.failed event without the connection URL",
    migrateLogs.includes('"event":"migration.failed"') && !migrateLogs.includes("wrong-password"),
  );
  check(
    "the app container is running",
    await waitFor("app running", async () => serviceState("app")?.State === "running", 30000),
  );
  check("/healthz → 200", await waitFor("/healthz", async () => (await fetchRoute("/healthz")).status === 200));
  const root = await fetchRoute("/");
  check("`/` serves the printable sheet (200 HTML)", root.status === 200 && root.contentType.includes("text/html"));
  const ready = await readyz();
  const database = ready.json?.checks?.find((entry) => entry.name === "database");
  check(
    "/readyz → 503 with the database check failing on the missing schema",
    ready.status === 503 && database?.status === "fail" && /schema incomplete/.test(database?.detail ?? ""),
    JSON.stringify(ready.json),
  );
  for (const path of ["/app", "/sign-up", "/sign-in"]) {
    const route = await fetchRoute(path);
    check(`${path} → 503 JSON while not ready`, route.status === 503 && route.contentType.includes("application/json"), `${route.status} ${route.contentType}`);
  }
}

async function recovery() {
  section("2. Recovery: `up` re-runs the migration job; readiness turns 200 (FR-41/FR-43)");
  const up = compose(["up", "-d"]);
  check("`up` without the fault succeeds", up.status === 0, up.stderr.slice(-400));
  const migrate = serviceState("migrate");
  check("the migration job exited 0", migrate?.State === "exited" && migrate?.ExitCode === 0, JSON.stringify(migrate));
  const migrateLogs = compose(["logs", "--no-log-prefix", "migrate"]).stdout;
  check(
    "the job logged migration.completed for selfhost",
    /"event":"migration\.completed".*"mode":"selfhost"/.test(migrateLogs),
  );
  check("/readyz → 200", await waitFor("/readyz 200", async () => (await readyz()).status === 200));
  const ready = await readyz();
  const names = (ready.json?.checks ?? []).map((entry) => `${entry.name}:${entry.status}`).sort();
  check(
    "readiness evaluates only database and auth (no smtp, no stripe) in selfhost mode",
    ready.json?.mode === "selfhost" && JSON.stringify(names) === JSON.stringify(["auth:ok", "database:ok"]),
    JSON.stringify(ready.json),
  );
  const rerun = compose(["run", "--rm", "migrate"]);
  check(
    "re-running the migration job is a no-op success",
    rerun.status === 0 && rerun.stdout.includes("application schema present before run: yes"),
    rerun.stderr.slice(-400),
  );
}

function imageContents() {
  section("3. Runtime image carries the operator commands and notices (FR-09/FR-41)");
  for (const file of [
    "scripts/migrate.mjs",
    "scripts/reset-password.mjs",
    "scripts/purge-locked-accounts.mjs",
    "src/server/db/migrations/0001_initial_schema.sql",
  ]) {
    const result = compose(["exec", "-T", "app", "test", "-f", file]);
    check(`image contains ${file}`, result.status === 0);
  }
  const licences = compose(["exec", "-T", "app", "ls", "-1", "licenses"]);
  const shipped = licences.stdout.split("\n").filter(Boolean);
  check("image has the /app/licenses notices directory", licences.status === 0);
  for (const notice of ["LICENSE", "NOTICE", "THIRD-PARTY-LICENSES.md"]) {
    if (existsSync(join(repoRoot, notice))) {
      check(`image ships ${notice} from this checkout`, shipped.includes(notice), shipped.join(", "));
    } else {
      note(`${notice} is not in this checkout, so the image cannot ship it (#41 / PR #71)`);
    }
  }
  const env = compose(["exec", "-T", "app", "env"]).stdout;
  const names = env.split("\n").map((line) => line.split("=")[0]);
  check("the app container has no STRIPE_* variable", !names.some((name) => name.startsWith("STRIPE_")));
  check("the app container runs DEPLOYMENT_MODE=selfhost", env.split("\n").includes("DEPLOYMENT_MODE=selfhost"));
  check("SMTP is not configured", env.split("\n").includes("SMTP_HOST="));
}

async function billingAndGtm() {
  section("4. Billing/webhook 404 and no GTM (AC-12; FR-26/FR-45)");
  const billing = await fetchRoute("/app/billing");
  check("GET /app/billing → 404", billing.status === 404, String(billing.status));
  const webhook = await fetchRoute("/api/stripe/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=00" },
    body: "{}",
  });
  check("POST /api/stripe/webhook → 404", webhook.status === 404, String(webhook.status));
  const root = await fetchRoute("/");
  check(
    "`/` carries no tag manager or analytics snippet",
    root.status === 200 && !ANALYTICS_MARKERS.some((marker) => marker.test(root.body)),
  );
}

async function digitalWorkflow(browser, account) {
  section("5. Digital workflow without SMTP or Stripe (AC-12; FR-40)");
  const context = await newContext(browser);
  const page = await context.newPage();
  await page.goto(`${baseUrl}/`, { waitUntil: "networkidle" });
  await page.goto(`${baseUrl}/sign-up`, { waitUntil: "load" });
  await page.fill("#email", account.email);
  await page.fill("#password", account.password);
  await page.click("button[type=submit]");
  const ready = await page
    .waitForFunction(
      () => [...document.querySelectorAll("[role=status]")].some((node) => /Your account is ready/i.test(node.textContent ?? "")),
      undefined,
      { timeout: 20000 },
    )
    .then(() => true, () => false);
  check("sign-up completes without email verification", ready);
  await signIn(page, account.email, account.password);
  check("sign-in lands on /app", await page.waitForURL(`${baseUrl}/app`, { timeout: 20000 }).then(() => true, () => false), page.url());

  await page.fill("#new-nickname", "Ada");
  await page.click("form:has(#new-nickname) button[type=submit]");
  await page.waitForFunction(
    () => [...document.querySelectorAll("[role=status]")].some((node) => /Added/i.test(node.textContent ?? "")),
    undefined,
    { timeout: 20000 },
  );
  const childId = psql("SELECT id FROM child_profile ORDER BY created_at LIMIT 1");
  check("child profile created", /^[0-9a-f-]{36}$/.test(childId), childId);

  await page.goto(`${baseUrl}/app/templates`, { waitUntil: "load" });
  await page.fill("#new-template-name", "Smoke template");
  await page.click("form:has(#new-template-name) button[type=submit]");
  check(
    "sheet template created from the defaults",
    await page.waitForURL(/\/app\/templates\/[0-9a-f-]{36}$/i, { timeout: 20000 }).then(() => true, () => false),
  );

  const logPath = `/app/logs/${todayLocal()}?child=${childId}`;
  await page.goto(`${baseUrl}${logPath}`, { waitUntil: "load" });
  await page.click('button:has-text("Create log")');
  check("day log created from the template", await page.waitForSelector("#add-time-0", { timeout: 20000 }).then(() => true, () => false));
  await page.fill("#add-time-0", "08:30");
  await page.fill("#add-value-0", account.entryValue);
  await page.click("form:has(#add-time-0) button[type=submit]");
  const saved = await page
    .waitForFunction((value) => (document.body.textContent ?? "").includes(value) && document.querySelectorAll("section li").length > 0, account.entryValue, { timeout: 20000 })
    .then(() => true, () => false);
  check("care entry saved", saved);
  check("entry persisted in PostgreSQL", psql("SELECT count(*) FROM care_entry") === "1");

  await page.goto(`${baseUrl}/app/logs/${todayLocal()}/print?child=${childId}`, { waitUntil: "load" });
  check(
    "filled print view renders the entry marker",
    (await page.$$(".print-entry-marker")).length >= 1 && ((await page.textContent("body")) ?? "").includes(account.entryValue),
  );

  const exported = await page.evaluate(async () => {
    const response = await fetch("/app/settings/export", { credentials: "include" });
    return { status: response.status, body: await response.text() };
  });
  let exportJson = null;
  try {
    exportJson = JSON.parse(exported.body);
  } catch {
    // reported below
  }
  check(
    "JSON export (schema v1) carries the entry",
    exported.status === 200 && exportJson?.schema_version === 1 && exported.body.includes(account.entryValue),
    String(exported.status),
  );

  const billing = await page.goto(`${baseUrl}/app/billing`, { waitUntil: "load" });
  check("authenticated GET /app/billing → 404", billing?.status() === 404, String(billing?.status()));

  const storageState = await context.storageState();
  await context.close();
  return { childId, logPath, storageState };
}

function reportRequestHosts() {
  const appHost = new URL(baseUrl).host;
  const thirdParty = [...requestHosts].filter((host) => host !== "" && host !== appHost);
  check(
    "browser requests reach only the app and the Google Fonts hosts",
    thirdParty.every((host) => ALLOWED_THIRD_PARTY_HOSTS.has(host)),
    thirdParty.join(", "),
  );
  check(
    "no tag manager or analytics host was requested",
    !thirdParty.some((host) => /googletagmanager|google-analytics|analytics/i.test(host)),
  );
  if (thirdParty.length > 0) {
    note(`third-party hosts requested by the browser: ${thirdParty.join(", ")}`);
  }
}

async function restartPersistence(browser, state, account) {
  section("6. Restart persistence: down + up keeps the volume (AC-06/AC-12)");
  composeOrThrow(["down"]);
  check("stack stopped (containers removed, volume kept)", serviceState("app") === null);
  composeOrThrow(["up", "-d"]);
  check("/readyz → 200 after restart", await waitFor("/readyz 200", async () => (await readyz()).status === 200));
  const context = await newContext(browser, state.storageState);
  const page = await context.newPage();
  check("the pre-restart session still opens the log with its entry", await logPageShows(page, state.logPath, account.entryValue));
  await context.close();
}

async function backupRestore(browser, state, account) {
  section("7. Backup and restore as documented in SELF-HOSTING.md");
  const dump = compose(
    ["exec", "-T", "postgres", "pg_dump", "-U", "toddlebook", "-d", "toddlebook", "--format=custom"],
    { binary: true },
  );
  check("pg_dump backup written", dump.status === 0 && dump.stdout.length > 1024, `${dump.stdout?.length} bytes`);
  psql("DELETE FROM day_log");
  check("simulated data loss: the day log is gone", psql("SELECT count(*) FROM care_entry") === "0");
  composeOrThrow(["stop", "app"]);
  const restore = compose(
    ["exec", "-T", "postgres", "pg_restore", "-U", "toddlebook", "-d", "toddlebook", "--clean", "--if-exists", "--single-transaction"],
    { input: dump.stdout, binary: true },
  );
  check("pg_restore succeeds", restore.status === 0, restore.stderr?.toString().slice(-400));
  composeOrThrow(["up", "-d"]);
  check("/readyz → 200 after restore", await waitFor("/readyz 200", async () => (await readyz()).status === 200));
  check("the entry is back in PostgreSQL", psql("SELECT count(*) FROM care_entry") === "1");
  const context = await newContext(browser, state.storageState);
  const page = await context.newPage();
  check("the restored log shows the entry", await logPageShows(page, state.logPath, account.entryValue));
  await context.close();
}

async function operatorReset(browser, state, account) {
  section("8. Operator reset without SMTP (AC-03; FR-09)");
  const newPassword = `reset-${randomBytes(9).toString("hex")}`;
  const reset = compose(
    ["exec", "-T", "-e", "RESET_EMAIL", "-e", "RESET_PASSWORD", "app", "node", "scripts/reset-password.mjs"],
    { env: { RESET_EMAIL: account.email, RESET_PASSWORD: newPassword } },
  );
  const output = `${reset.stdout}${reset.stderr}`;
  check("reset command exits 0 inside the app container", reset.status === 0, output.slice(-400));
  check("reset revoked the account's sessions", /[1-9]\d* session\(s\) revoked/.test(output), output);
  check("reset output echoes neither the password nor the full email", !output.includes(newPassword) && !output.includes(account.email));

  const context = await newContext(browser, state.storageState);
  const page = await context.newPage();
  const revoked = await page.goto(`${baseUrl}${state.logPath}`, { waitUntil: "load" });
  check("the pre-reset session is signed out", page.url().includes("/sign-in"), `${revoked?.status()} ${page.url()}`);
  await signIn(page, account.email, account.password);
  const rejected = await page
    .waitForFunction(() => /Invalid email or password/.test(document.body.textContent ?? ""), undefined, { timeout: 15000 })
    .then(() => true, () => false);
  check("the old password is rejected", rejected);
  await signIn(page, account.email, newPassword);
  check("the new password signs in", await page.waitForURL(`${baseUrl}/app`, { timeout: 20000 }).then(() => true, () => false), page.url());
  await context.close();
}

// --- Main -----------------------------------------------------------------------

const account = {
  email: `selfhost-${Date.now().toString(36)}@smoke.example`,
  password: `smoke-${randomBytes(9).toString("hex")}`,
  entryValue: `smoke-${randomBytes(4).toString("hex")}`,
};

let browser;
try {
  compose(["down", "-v", "--remove-orphans"]);
  await migrationFailure();
  await recovery();
  imageContents();
  await billingAndGtm();
  browser = await openBrowser();
  const state = await digitalWorkflow(browser, account);
  reportRequestHosts();
  await restartPersistence(browser, state, account);
  await backupRestore(browser, state, account);
  await operatorReset(browser, state, account);
} catch (error) {
  failures += 1;
  console.error(`  FAIL  smoke aborted: ${error.message}`);
  console.error(compose(["logs", "--tail", "40"]).stdout);
} finally {
  await browser?.close().catch(() => {});
  if (values.keep) {
    note(`--keep: project ${project} left running; env file ${envFile}`);
  } else {
    compose(["down", "-v", "--remove-orphans"]);
    rmSync(workDir, { recursive: true, force: true });
  }
}

console.log(`\n=== self-host smoke: ${passes} pass / ${failures} fail ===`);
process.exit(failures > 0 ? 1 : 0);

// TR-01 core-path benchmark (issue #67, early slice of #35; SPEC TR-01:
// "Authenticated server operations (list/get/create/update/delete for
// templates, logs, entries, and children) MUST meet p95 ≤ 300 ms and
// p99 ≤ 1 s on the reference environment: one app instance, PostgreSQL in
// the same region, and a seeded account with 10,000 entries").
//
// Reference topology used here (recorded in the result file): ONE app
// instance (the production Nitro build) and ONE PostgreSQL 16 container on
// the SAME physical host, reached over loopback — no SSH tunnel or
// cross-machine hop in the measured path.
//
// Usage (build first; the server must already be running):
//   npm run build
//   DEPLOYMENT_MODE=selfhost DATABASE_URL=… AUTH_SECRET=… \
//     APP_URL=http://127.0.0.1:PORT PORT=PORT npm run start &
//   DATABASE_URL=… node scripts/bench/tr01-core.mjs \
//     --base-url http://127.0.0.1:PORT --out scripts/bench/results/tr01-core.json
//
// `--mode cloud` (issue #35) measures the integrated cloud path: run the
// server with DEPLOYMENT_MODE=cloud, CLOUD_APP_ENABLED=true, SMTP_* pointed
// at a local SMTP sink and STRIPE_* test values with STRIPE_API_BASE at a
// dead local port. The account signs up through the real page, its email is
// marked verified and an active, fresh subscription mirror row is attached
// via SQL (data setup), and it then signs in through the real Better Auth
// endpoint — so every measured operation also runs the entitlement
// composition (mirror read + status mapping) in front of the care service.
//
// Seeded shape: one authenticated account (real sign-up page), 9 permanent
// child profiles, 5 sheet templates, 40 day logs (unique child/date), and
// exactly 10,000 care entries (250 per log) inserted through SQL — the
// seeded rows are data setup; every MEASURED operation goes through the
// real authenticated RPC surface. `logs.update` does not exist (FR-17:
// date/layout immutable) and entries have no separate list (they are read
// through `logs.get`) — recorded as such instead of invented.
//
// Rate-limit note: only entry writes are rate-limited (30/10 min per
// account). The three entry sample groups each stay under the budget, and
// the `rate_limit` table is cleared BETWEEN groups so sampling never
// trips the policy; the limiter itself stays in every measured operation.
import { parseArgs } from "node:util";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Pool } from "pg";

import {
  launchBrowser,
  signUpAndGetSession,
  signInWithBrowser,
  extractFnIds,
  makeRpc,
  firstUuid,
  lastIsoTimestamp,
  clockSkewMs,
  pgVersion,
  stats,
  gitRev,
  toolVersions,
  redactDatabaseUrl,
} from "./lib.mjs";

const { values } = parseArgs({
  options: {
    "base-url": { type: "string", default: process.env.BASE_URL ?? "http://127.0.0.1:4790" },
    out: { type: "string", default: "scripts/bench/results/tr01-core.json" },
    reads: { type: "string", default: "50" },
    cycles: { type: "string", default: "40" },
    "entry-samples": { type: "string", default: "25" },
    mode: { type: "string", default: "selfhost" },
  },
  strict: true,
});

const baseUrl = values["base-url"].replace(/\/$/, "");
const READ_SAMPLES = Number(values.reads);
const CYCLES = Number(values.cycles);
const ENTRY_SAMPLES = Number(values["entry-samples"]);
const MODE = values.mode;
if (MODE !== "selfhost" && MODE !== "cloud") {
  console.error("--mode must be selfhost or cloud");
  process.exit(2);
}
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error("DATABASE_URL (disposable PostgreSQL 16) is required");
  process.exit(2);
}

const PASSWORD = "correct-horse-battery-1";
const SNAPSHOT = {
  version: 1,
  mainLanguage: "English",
  subLanguage: null,
  daysPerPage: 1,
  items: [
    { label: "Diaper", translation: null, icon: "Baby" },
    { label: "Formula", translation: null, icon: "Package" },
    { label: "Poop", translation: null, icon: "Toilet" },
    { label: "Breastfeeding", translation: null, icon: "Milk" },
    { label: "Temperature", translation: null, icon: "Thermometer" },
  ],
};
const LABELS = SNAPSHOT.items.map((item) => item.label);

function fail(message) {
  console.error(`FAIL ${message}`);
  process.exit(1);
}

async function main() {
  const pool = new Pool({ connectionString: DATABASE_URL });
  const pg = await pgVersion(pool);
  const skew = await clockSkewMs(pool);
  console.log(`PostgreSQL ${pg}; host↔db clock offset ${skew.toFixed(0)} ms (positive = DB ahead)`);

  const browser = await launchBrowser();
  const email = `bench-tr01-${Date.now()}@test.example`;
  const signedUp = await signUpAndGetSession(browser, baseUrl, email, PASSWORD, {
    requireSession: MODE === "selfhost",
  });
  const { rpcBase } = signedUp;
  let { cookieHeader } = signedUp;
  const { rows: userRows } = await pool.query(
    'SELECT id FROM "user" WHERE email = $1',
    [email],
  );
  const userId = userRows[0]?.id;
  if (!userId) fail("bench user row not found after sign-up");
  if (MODE === "cloud") {
    await pool.query('UPDATE "user" SET "emailVerified" = true WHERE "id" = $1', [userId]);
    await pool.query(
      `INSERT INTO "subscription" ("user_id", "stripe_customer_id", "stripe_subscription_id",
         "price_id", "status", "current_period_end", "updated_at")
       VALUES ($1, $2, $3, $4, 'active', now() + interval '30 days', now())`,
      [userId, `cus_bench_${Date.now()}`, `sub_bench_${Date.now()}`, process.env.STRIPE_PRICE_ID ?? "price_bench"],
    );
    cookieHeader = await signInWithBrowser(signedUp.context, baseUrl, email, PASSWORD);
  }

  // ---------------------------------------------------------------- seed
  const children = [];
  for (let i = 0; i < 9; i += 1) {
    const { rows } = await pool.query(
      'INSERT INTO "child_profile" ("user_id", "nickname") VALUES ($1, $2) RETURNING "id"',
      [userId, `Seed child ${String(i + 1).padStart(2, "0")}`],
    );
    children.push(rows[0].id);
  }
  for (let i = 0; i < 5; i += 1) {
    await pool.query(
      'INSERT INTO "sheet_template" ("user_id", "name", "config") VALUES ($1, $2, $3)',
      [userId, `Seed template ${i + 1}`, JSON.stringify(SNAPSHOT)],
    );
  }
  // 40 logs × 250 entries = exactly 10,000 entries; (child, log_date) stays
  // unique. Entries cycle the 5 snapshot items and the 24 hours.
  const startDate = new Date("2026-01-01T00:00:00Z");
  for (let log = 0; log < 40; log += 1) {
    const childId = children[log % children.length];
    const date = new Date(startDate.getTime() + Math.floor(log / children.length) * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const { rows } = await pool.query(
      `INSERT INTO "day_log" ("user_id", "child_id", "log_date", "config_snapshot", "config_version")
       VALUES ($1, $2, $3, $4, 1) RETURNING "id"`,
      [userId, childId, date, JSON.stringify(SNAPSHOT)],
    );
    const logId = rows[0].id;
    await pool.query(
      `INSERT INTO "care_entry"
         ("day_log_id", "item_index", "item_label", "occurred_time", "value", "client_key")
       SELECT $1,
              (g % 5)::smallint,
              ($2::text[])[1 + (g % 5)],
              make_time(((g / 60) % 24)::int, (g % 60)::int, 0),
              'seeded',
              gen_random_uuid()
       FROM generate_series(1, 250) AS g`,
      [logId, LABELS],
    );
  }
  const { rows: entryCount } = await pool.query(
    'SELECT count(*)::int AS n FROM "care_entry" ce JOIN "day_log" dl ON dl."id" = ce."day_log_id" WHERE dl."user_id" = $1',
    [userId],
  );
  if (entryCount[0].n !== 10_000) {
    fail(`seed produced ${entryCount[0].n} entries, expected exactly 10000`);
  }
  console.log(`Seeded: 9 children, 5 templates, 40 logs, 10000 entries for ${email}`);

  const fnIds = extractFnIds([
    "listChildrenFn", "createChildFn", "updateChildFn", "deleteChildFn",
    "listTemplatesFn", "getTemplateFn", "createTemplateFn", "updateTemplateFn", "deleteTemplateFn",
    "listLogsFn", "getLogFn", "createLogFn", "deleteLogFn",
    "createEntryFn", "updateEntryFn", "deleteEntryFn",
  ]);
  const rpc = makeRpc({ baseUrl, rpcBase, cookieHeader, fnIds });

  const errorCodes = ['"VALIDATION"', '"NOT_FOUND"', '"INTERNAL"', '"RATE_LIMITED"', '"UNAUTHENTICATED"', '"FORBIDDEN"', '"PAYMENT_REQUIRED"', '"CONFLICT"', '"LIMIT"'];
  function assertOk(result, label, mustContain) {
    if (result.status !== 200) fail(`${label}: HTTP ${result.status}`);
    if (errorCodes.some((code) => result.body.includes(code))) {
      fail(`${label}: error envelope in body: ${result.body.slice(0, 200)}`);
    }
    if (mustContain && !result.body.includes(mustContain)) {
      fail(`${label}: expected "${mustContain}" in body: ${result.body.slice(0, 200)}`);
    }
  }

  // ------------------------------------------------------------- canaries
  const canaryTemplate = await rpc("createTemplateFn", { name: "TR01 canary template" });
  assertOk(canaryTemplate, "canary templates.create");
  const templateId = firstUuid(canaryTemplate.body);
  const canaryChild = await rpc("createChildFn", { nickname: "TR01 canary child" });
  assertOk(canaryChild, "canary children.create");
  const canaryChildId = firstUuid(canaryChild.body);
  const canaryLog = await rpc("createLogFn", {
    childId: children[0],
    date: "2029-11-01",
    templateId,
  });
  assertOk(canaryLog, "canary logs.create");
  const canaryLogId = firstUuid(canaryLog.body);
  const canaryEntry = await rpc("createEntryFn", {
    dayLogId: canaryLogId,
    itemIndex: 0,
    occurredTime: "07:30",
    value: "canary",
    note: null,
    clientKey: crypto.randomUUID(),
  });
  assertOk(canaryEntry, "canary entries.create");
  const canaryEntryId = firstUuid(canaryEntry.body);
  console.log("Canaries passed (one authenticated call per operation).");

  // Free the 10th child slot again — the mutation cycles below need it
  // (children cap is 10 per account; 9 seed children + this one).
  const freed = await rpc("deleteChildFn", { id: canaryChildId, confirm: "TR01 canary child" });
  assertOk(freed, "canary children.delete", '"deleted"');

  // ------------------------------------------------------------ samplers
  const samples = {}; // operation name -> [ms, ...]
  async function sampleOnce(name, fnName, data, mustContain) {
    const result = await rpc(fnName, data);
    assertOk(result, name, mustContain);
    (samples[name] ??= []).push(result.ms);
    return result;
  }

  const bigLogId = (await pool.query(
    'SELECT "id" FROM "day_log" WHERE "user_id" = $1 ORDER BY "log_date" LIMIT 1',
    [userId],
  )).rows[0].id;

  console.log(`Reading: ${READ_SAMPLES} samples per read operation…`);
  for (let i = 0; i < READ_SAMPLES; i += 1) {
    await sampleOnce("children.list", "listChildrenFn", {}, "Seed child 01");
    await sampleOnce("templates.list", "listTemplatesFn", {}, "Seed template 1");
    await sampleOnce("templates.get", "getTemplateFn", { id: templateId }, "TR01 canary template");
    await sampleOnce("logs.list", "listLogsFn", {}, "nextCursor");
    await sampleOnce("logs.get", "getLogFn", { id: bigLogId }, "entries");
  }

  console.log(`Cycling: ${CYCLES} create→update→delete cycles per resource…`);
  for (let i = 0; i < CYCLES; i += 1) {
    // children: the temp child uses the last slot of the 10-child cap.
    const child = await sampleOnce("children.create", "createChildFn", { nickname: `TR01 cycle child ${i}` });
    const childId = firstUuid(child.body);
    await sampleOnce("children.update", "updateChildFn", { id: childId, nickname: `TR01 renamed ${i}` }, `TR01 renamed ${i}`);
    await sampleOnce("children.delete", "deleteChildFn", { id: childId, confirm: `TR01 renamed ${i}` }, '"deleted"');
    // templates
    const template = await sampleOnce("templates.create", "createTemplateFn", { name: `TR01 cycle template ${i}` });
    const tplId = firstUuid(template.body);
    await sampleOnce("templates.get", "getTemplateFn", { id: tplId });
    await sampleOnce("templates.update", "updateTemplateFn", { id: tplId, name: `TR01 renamed template ${i}` }, `TR01 renamed template ${i}`);
    await sampleOnce("templates.delete", "deleteTemplateFn", { id: tplId }, '"deleted"');
    // logs (date/layout immutable — no logs.update exists)
    const date = new Date(Date.UTC(2028, 0, 1 + i)).toISOString().slice(0, 10);
    const log = await sampleOnce("logs.create", "createLogFn", { childId: children[1], date, templateId });
    const logId = firstUuid(log.body);
    await sampleOnce("logs.get", "getLogFn", { id: logId }, "entries");
    await sampleOnce("logs.delete", "deleteLogFn", { id: logId, confirm: true }, '"deleted"');
  }

  console.log(`Entries: ${ENTRY_SAMPLES} samples per operation (rate_limit cleared between groups)…`);
  await pool.query('DELETE FROM "rate_limit"');
  const entryIds = [];
  for (let i = 0; i < ENTRY_SAMPLES; i += 1) {
    const created = await sampleOnce("entries.create", "createEntryFn", {
      dayLogId: canaryLogId,
      itemIndex: 1,
      occurredTime: "08:" + String(i % 60).padStart(2, "0"),
      value: "120ml",
      note: null,
      clientKey: crypto.randomUUID(),
    });
    entryIds.push({ id: firstUuid(created.body), token: lastIsoTimestamp(created.body) });
  }
  await pool.query('DELETE FROM "rate_limit"');
  for (const { id, token } of entryIds) {
    await sampleOnce("entries.update", "updateEntryFn", { id, updatedAt: token, value: "130ml" }, '"updatedAtToken"');
  }
  await pool.query('DELETE FROM "rate_limit"');
  for (const { id } of entryIds) {
    await sampleOnce("entries.delete", "deleteEntryFn", { id }, '"deleted"');
  }

  await browser.close();
  await pool.end();

  // -------------------------------------------------------------- report
  const summary = {};
  for (const [name, list] of Object.entries(samples)) summary[name] = stats(list);
  const result = {
    benchmark: `TR-01 authenticated operation latency (${MODE} mode)`,
    requirement: "SPEC TR-01: p95 ≤ 300 ms and p99 ≤ 1 s per authenticated operation",
    recordedAt: new Date().toISOString(),
    commit: gitRev(),
    toolchain: toolVersions(),
    database: { version: pg, url: redactDatabaseUrl(DATABASE_URL) },
    topology: `one app instance (production Nitro build, ${MODE} mode) and one PostgreSQL 16 container on the SAME host, loopback measured path; no tunnel`,
    mode:
      MODE === "cloud"
        ? "cloud, launch-enabled: every measured call composes entitlement (active, fresh subscription mirror; no Stripe call in the measured path)"
        : "selfhost (entitlement composes as `full` without reading billing state)",
    hostDbClockOffsetMs: Number(skew.toFixed(0)),
    seededShape: {
      account:
        MODE === "cloud"
          ? "one authenticated account (real sign-up page, email verified + active subscription mirror via SQL, real sign-in page)"
          : "one authenticated account (real sign-up page)",
      children: 9,
      templates: 5 + 1,
      logs: 40 + 1,
      entries: 10000,
      note: "seeded via SQL as data setup; every measured operation is a real authenticated RPC call",
    },
    samplesPerOperation: {
      reads: READ_SAMPLES,
      mutationCycles: CYCLES,
      entryOperations: ENTRY_SAMPLES,
      note: "children.get does not exist as a separate server function (children.list is the only children read); logs.update does not exist (FR-17 immutable snapshot); entries have no separate list read (served by logs.get)",
    },
    rateLimitNote:
      "only entry writes are rate-limited (30/10 min per account); rate_limit rows were cleared BETWEEN the three entry sample groups so sampling stays inside the policy budget; the limiter itself ran in every measured operation",
    results: summary,
    budgets: {
      p95Ms: 300,
      p99Ms: 1000,
      pass: Object.values(summary).every((s) => s.p95 <= 300 && s.p99 <= 1000),
    },
  };
  mkdirSync(dirname(values.out), { recursive: true });
  writeFileSync(values.out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`\nTR-01 results (p50/p95/p99 ms):`);
  for (const [name, s] of Object.entries(summary)) {
    console.log(`  ${name.padEnd(18)} n=${String(s.n).padStart(3)}  p50=${String(s.p50).padStart(7)}  p95=${String(s.p95).padStart(7)}  p99=${String(s.p99).padStart(7)}  max=${String(s.max).padStart(7)}`);
  }
  console.log(`\nBudget: ${result.budgets.pass ? "PASS" : "FAIL"} (p95 ≤ 300 ms, p99 ≤ 1 s) → ${values.out}`);
  if (!result.budgets.pass) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

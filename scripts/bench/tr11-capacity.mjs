// TR-11 capacity exercise (issue #67, early slice of #35; SPEC TR-11: "The
// schema and queries MUST support at least 100 accounts, 10 child profiles
// per account, 50 templates, one log per child/day, and 300 entries per
// log without redesign. No autoscaling, queue, cache, or read-replica
// requirement is introduced").
//
// What this script does (all through the real authenticated RPC surface
// for the probes, SQL for the population):
//   Phase A — one account seeded to PER-ACCOUNT MAXIMUM DENSITY via SQL:
//     10 children, 50 templates, 10 logs (one per child, unique dates),
//     300 entries per log (3,000 entries). Then the recorded application
//     caps are exercised through RPC: a 51st template → LIMIT, an 11th
//     child → LIMIT, a 301st entry in a full log → LIMIT. Read latency at
//     density is sampled before and after the population phase.
//   Phase B — 100 further accounts populated via SQL (1 child, 2
//     templates, 1 log, 3 entries each = 700 rows per account), then a
//     SECOND authenticated account (real sign-up) proves owner isolation
//     at that scale (its lists are empty) and the first account's lists
//     are unchanged and still fast.
//
// Usage (build first; the server must already be running):
//   npm run build
//   DEPLOYMENT_MODE=selfhost DATABASE_URL=… AUTH_SECRET=… \
//     APP_URL=http://127.0.0.1:PORT PORT=PORT npm run start &
//   DATABASE_URL=… node scripts/bench/tr11-capacity.mjs \
//     --base-url http://127.0.0.1:PORT --out scripts/bench/results/tr11-capacity.json
import { parseArgs } from "node:util";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Pool } from "pg";

import {
  launchBrowser,
  signUpAndGetSession,
  extractFnIds,
  makeRpc,
  firstUuid,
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
    out: { type: "string", default: "scripts/bench/results/tr11-capacity.json" },
    accounts: { type: "string", default: "100" },
    "read-samples": { type: "string", default: "20" },
  },
  strict: true,
});

const baseUrl = values["base-url"].replace(/\/$/, "");
const ACCOUNTS = Number(values.accounts);
const READ_SAMPLES = Number(values["read-samples"]);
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

async function seedAccount(pool, userId, { children, templates, logsPerChild, entriesPerLog, prefix }) {
  for (let c = 0; c < children; c += 1) {
    await pool.query(
      'INSERT INTO "child_profile" ("user_id", "nickname") VALUES ($1, $2)',
      [userId, `${prefix} child ${c + 1}`],
    );
  }
  for (let t = 0; t < templates; t += 1) {
    await pool.query(
      'INSERT INTO "sheet_template" ("user_id", "name", "config") VALUES ($1, $2, $3)',
      [userId, `${prefix} template ${t + 1}`, JSON.stringify(SNAPSHOT)],
    );
  }
  for (let l = 0; l < logsPerChild; l += 1) {
    const date = new Date(Date.UTC(2027, 0, 1 + l)).toISOString().slice(0, 10);
    const { rows } = await pool.query(
      `INSERT INTO "day_log" ("user_id", "child_id", "log_date", "config_snapshot", "config_version")
       SELECT $1, "id", $3, $4, 1 FROM "child_profile"
       WHERE "user_id" = $1 ORDER BY "created_at", "id" LIMIT 1 OFFSET $2
       RETURNING "id"`,
      [userId, l, date, JSON.stringify(SNAPSHOT)],
    );
    if (rows.length !== 1) fail(`log seed failed for account (offset ${l})`);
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
       FROM generate_series(1, $3) AS g`,
      [logId, LABELS, entriesPerLog],
    );
  }
}

async function main() {
  const pool = new Pool({ connectionString: DATABASE_URL });
  const pg = await pgVersion(pool);
  const skew = await clockSkewMs(pool);

  const browser = await launchBrowser();
  const email = `bench-tr11-${Date.now()}@test.example`;
  const { rpcBase, cookieHeader } = await signUpAndGetSession(browser, baseUrl, email, PASSWORD);
  const userId = (await pool.query('SELECT id FROM "user" WHERE email = $1', [email])).rows[0]?.id;
  if (!userId) fail("TR-11 primary account not found after sign-up");

  // --------------------------------------------- Phase A: maximum density
  await seedAccount(pool, userId, {
    children: 10,
    templates: 50,
    logsPerChild: 10,
    entriesPerLog: 300,
    prefix: "Dense",
  });
  const density = (await pool.query(
    `SELECT
       (SELECT count(*)::int FROM "child_profile" WHERE "user_id" = $1) AS children,
       (SELECT count(*)::int FROM "sheet_template" WHERE "user_id" = $1) AS templates,
       (SELECT count(*)::int FROM "day_log" WHERE "user_id" = $1) AS logs,
       (SELECT count(*)::int FROM "care_entry" ce JOIN "day_log" dl ON dl."id" = ce."day_log_id" WHERE dl."user_id" = $1) AS entries`,
    [userId],
  )).rows[0];
  if (density.children !== 10 || density.templates !== 50 || density.logs !== 10 || density.entries !== 3000) {
    fail(`density seed mismatch: ${JSON.stringify(density)}`);
  }
  console.log(`Phase A seeded to maximum density: ${JSON.stringify(density)}`);

  const fnIds = extractFnIds([
    "listChildrenFn", "createChildFn", "listTemplatesFn", "createTemplateFn",
    "listLogsFn", "getLogFn", "createEntryFn",
  ]);
  const rpc = makeRpc({ baseUrl, rpcBase, cookieHeader, fnIds });

  const fullLogId = (await pool.query(
    'SELECT "id" FROM "day_log" WHERE "user_id" = $1 LIMIT 1',
    [userId],
  )).rows[0].id;

  async function sampleList(name, fnName, data) {
    const list = [];
    for (let i = 0; i < READ_SAMPLES; i += 1) {
      const result = await rpc(fnName, data);
      if (result.status !== 200) fail(`${name}: HTTP ${result.status}`);
      if (i === 0 && /"(VALIDATION|NOT_FOUND|INTERNAL|RATE_LIMITED|UNAUTHENTICATED|FORBIDDEN|LIMIT)"/.test(result.body)) {
        fail(`${name}: error envelope in body: ${result.body.slice(0, 200)}`);
      }
      list.push(result.ms);
    }
    return list;
  }

  const beforeDensity = {
    "children.list": await sampleList("children.list", "listChildrenFn", {}),
    "templates.list": await sampleList("templates.list", "listTemplatesFn", {}),
    "logs.list": await sampleList("logs.list", "listLogsFn", {}),
    "logs.get(300-entry log)": await sampleList("logs.get(300-entry log)", "getLogFn", { id: fullLogId }),
  };

  // Recorded caps through the real RPC surface (at the cap, the next
  // create is rejected with the LIMIT envelope).
  const capTemplate = await rpc("createTemplateFn", { name: "51st template" });
  const capChild = await rpc("createChildFn", { nickname: "11th child" });
  const capEntry = await rpc("createEntryFn", {
    dayLogId: fullLogId,
    itemIndex: 0,
    occurredTime: "23:59",
    value: "over-cap",
    note: null,
    clientKey: crypto.randomUUID(),
  });
  const caps = {
    template51st: { status: capTemplate.status, limited: capTemplate.body.includes('"LIMIT"') },
    child11th: { status: capChild.status, limited: capChild.body.includes('"LIMIT"') },
    entry301st: { status: capEntry.status, limited: capEntry.body.includes('"LIMIT"') },
  };
  if (!caps.template51st.limited || !caps.child11th.limited || !caps.entry301st.limited) {
    fail(`cap probes did not return LIMIT envelopes: ${JSON.stringify(caps)}`);
  }
  console.log(`Cap probes: 51st template LIMIT ✓, 11th child LIMIT ✓, 301st entry LIMIT ✓`);

  // -------------------------------------- Phase B: 100-account population
  const accounts = [];
  for (let a = 0; a < ACCOUNTS; a += 1) {
    const id = crypto.randomUUID();
    const emailA = `bench-tr11-acct-${String(a + 1).padStart(3, "0")}-${Date.now()}@test.example`;
    const { rows } = await pool.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified") VALUES ($1, '', $2, true) RETURNING "id"`,
      [id, emailA],
    );
    accounts.push(rows[0].id);
  }
  for (const accountId of accounts) {
    await seedAccount(pool, accountId, {
      children: 1,
      templates: 2,
      logsPerChild: 1,
      entriesPerLog: 3,
      prefix: "Pop",
    });
  }
  const population = (await pool.query(
    `SELECT
       (SELECT count(*)::int FROM "user") AS users,
       (SELECT count(*)::int FROM "child_profile") AS children,
       (SELECT count(*)::int FROM "sheet_template") AS templates,
       (SELECT count(*)::int FROM "day_log") AS logs,
       (SELECT count(*)::int FROM "care_entry") AS entries`,
  )).rows[0];
  console.log(`Phase B populated ${ACCOUNTS} accounts; database totals: ${JSON.stringify(population)}`);

  // Owner isolation at scale: a SECOND real account sees none of it.
  const emailB = `bench-tr11-isolated-${Date.now()}@test.example`;
  const { cookieHeader: cookieB } = await signUpAndGetSession(browser, baseUrl, emailB, PASSWORD);
  const rpcB = makeRpc({ baseUrl, rpcBase, cookieHeader: cookieB, fnIds });
  const isolatedList = await rpcB("listChildrenFn", {});
  const isolatedTemplates = await rpcB("listTemplatesFn", {});
  const isolatedLogs = await rpcB("listLogsFn", {});
  const isolation = {
    childrenListEmpty: isolatedList.body.includes('"a":[]') || !firstUuid(isolatedList.body),
    templatesListEmpty: isolatedTemplates.body.includes('"a":[]') || !firstUuid(isolatedTemplates.body),
    logsListEmpty: isolatedLogs.body.includes('"a":[]') || !firstUuid(isolatedLogs.body),
  };
  if (!isolation.childrenListEmpty || !isolation.templatesListEmpty || !isolation.logsListEmpty) {
    fail(`owner isolation failed at population scale: ${JSON.stringify(isolation)}`);
  }
  console.log("Owner isolation at population scale: second account's lists are empty ✓");

  const afterPopulation = {
    childrenList: await sampleList("children.list(post-population)", "listChildrenFn", {}),
    templatesList: await sampleList("templates.list(post-population)", "listTemplatesFn", {}),
    logsList: await sampleList("logs.list(post-population)", "listLogsFn", {}),
  };

  await browser.close();
  await pool.end();

  const result = {
    benchmark: "TR-11 capacity exercise (issue #67, early slice of #35)",
    requirement:
      "SPEC TR-11: schema and queries support ≥100 accounts, 10 children per account, 50 templates, one log per child/day, 300 entries per log without redesign",
    recordedAt: new Date().toISOString(),
    commit: gitRev(),
    toolchain: toolVersions(),
    database: { version: pg, url: redactDatabaseUrl(DATABASE_URL) },
    topology: "one app instance (production build, self-host) + PostgreSQL 16 container on the SAME host, loopback",
    hostDbClockOffsetMs: Number(skew.toFixed(0)),
    seededShape: {
      phaseA: "one account at per-account maximum density: 10 children, 50 templates, 10 logs (one per child, unique dates), 300 entries per log (3000 entries)",
      phaseB: `${ACCOUNTS} additional accounts, each 1 child, 2 templates, 1 log, 3 entries (SQL-seeded; user rows inserted into the Better Auth user table)`,
      databaseTotals: population,
    },
    capsExercised: {
      ...caps,
      note: "LIMIT envelopes returned by the real authenticated RPC surface at the recorded caps (templates 50, children 10, entries 300 per log)",
    },
    ownerIsolationAtScale: isolation,
    readLatency: {
      atDensity: Object.fromEntries(
        Object.entries(beforeDensity).map(([name, list]) => [name, stats(list)]),
      ),
      afterPopulation: Object.fromEntries(
        Object.entries(afterPopulation).map(([name, list]) => [name, stats(list)]),
      ),
      samplesPerOperation: READ_SAMPLES,
    },
    limitations: [
      "one log per child/day is exercised at 10 logs for the density account (10 children × 1 day each) — the per-account cap combination, not every calendar day",
      "population accounts are SQL-seeded (user rows inserted directly), not signed-up through auth — capacity is a schema/query property, so seeding is representative for TR-11",
      "no autoscaling, queue, cache, or read-replica requirement is introduced or measured (per TR-11)",
      "cloud billing/entitlement overhead is unmeasured (#29 unmerged); final integrated TR-11 confirmation stays with residual #35",
    ],
    pass: true,
  };
  mkdirSync(dirname(values.out), { recursive: true });
  writeFileSync(values.out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`\nTR-11 read latency at density (p50/p95/p99 ms):`);
  for (const [name, s] of Object.entries(result.readLatency.atDensity)) {
    console.log(`  ${name.padEnd(28)} n=${s.n}  p50=${s.p50}  p95=${s.p95}  p99=${s.p99}`);
  }
  console.log(`→ ${values.out}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

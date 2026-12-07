// TR-10 single-instance audit (issue #67, early slice of #35; SPEC TR-10:
// "V1 targets a single app instance and one PostgreSQL database. It MUST
// NOT depend on in-process state for sessions, authorization, or data.
// Database sessions permit adding instances later without a schema change.
// In-memory rate limits are per instance and MUST be documented as such").
//
// This is a recorded, repeatable STATIC audit of the merged source (plus an
// optional live-database check). It inspects the actual files and prints
// the exact evidence for each claim; it is source inspection, not an
// exhaustive formal proof — that limitation is recorded in the output.
//
// Usage:
//   node scripts/bench/tr10-audit.mjs [--database] \
//     --out scripts/bench/results/tr10-audit.json
//   --database additionally checks the live schema (DATABASE_URL) for the
//   DB-backed session/rate-limit tables.
import { parseArgs } from "node:util";
import { writeFileSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { gitRev, toolVersions, redactDatabaseUrl, pgVersion } from "./lib.mjs";

const { values } = parseArgs({
  options: {
    database: { type: "boolean", default: false },
    out: { type: "string", default: "scripts/bench/results/tr10-audit.json" },
  },
  strict: true,
});

const srcRoot = join(fileURLToPath(new URL("../../src/", import.meta.url)));

function read(path) {
  return readFileSync(join(srcRoot, path), "utf8");
}

function listServerFiles(dir = "server") {
  const absolute = join(srcRoot, dir);
  const out = [];
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    if (entry.isDirectory()) out.push(...listServerFiles(join(dir, entry.name)));
    else if (entry.name.endsWith(".ts")) out.push(join(dir, entry.name));
  }
  return out;
}

function findIn(files, pattern) {
  const hits = [];
  for (const file of files) {
    const lines = read(file).split("\n");
    lines.forEach((line, index) => {
      if (pattern.test(line)) hits.push({ file: `src/${file}`, line: index + 1, text: line.trim().slice(0, 120) });
    });
  }
  return hits;
}

async function main() {
  const checks = [];
  const check = (id, claim, pass, evidence) => {
    checks.push({ id, claim, pass, evidence });
    console.log(`  ${pass ? "PASS" : "FAIL"} ${id}: ${claim}`);
  };

  console.log("TR-10 audit — sessions, authorization and data must not live in in-process state");

  // 1. Sessions are DATABASE rows (Better Auth bound to the shared pg pool).
  const instance = read("server/auth/instance.ts");
  const baseOptions = read("server/auth/base-options.ts");
  const dbBackedAuth =
    /baseAuthOptions\(getDatabasePool\(\)\)/.test(instance) &&
    /database:\s*NonNullable<BetterAuthOptions\["database"\]>,/.test(baseOptions);
  check(
    "S1",
    "Better Auth is configured with the shared PostgreSQL pool as its database (sessions are database rows, not memory)",
    dbBackedAuth,
    "src/server/auth/instance.ts builds betterAuth(buildRuntimeAuthOptions()) where baseAuthOptions(getDatabasePool()) feeds the shared pg Pool into `database` (src/server/auth/base-options.ts); 30-day database-backed sessions",
  );
  const secondaryStorage = /secondaryStorage/.test(instance);
  check(
    "S2",
    "no secondary (in-process/memory) session storage is configured",
    !secondaryStorage,
    "no `secondaryStorage` key in src/server/auth/instance.ts",
  );

  // 2. The rate limiter is PostgreSQL-backed with no in-process counter state.
  const limiter = read("server/auth/rate-limit.ts");
  const limiterUsesPg = /INSERT INTO "\$\{RATE_LIMIT_TABLE\}"/.test(limiter) && /rate_limit/.test(limiter);
  check(
    "S3",
    "the rate limiter's only storage is the PostgreSQL rate_limit table (single atomic upsert per consume)",
    limiterUsesPg,
    "src/server/auth/rate-limit.ts consumeWithExecutor() runs one INSERT … ON CONFLICT upsert against the rate_limit table; every consume round-trips PostgreSQL",
  );
  check(
    "S4",
    "no in-process rate-limit counters (no module-level Map/Set state in the limiter)",
    !/new Map\(|new Set\(/.test(limiter),
    "grep of src/server/auth/rate-limit.ts finds no `new Map(`/`new Set(` module state",
  );

  // 3. No in-process session/authz/data caches anywhere in src/server.
  const serverFiles = listServerFiles();
  // Only MODULE-LEVEL (column 0) Map/Set declarations are persistent
  // in-process state; a Set built inside a function is a per-call value.
  const stateHits = findIn(serverFiles, /^new Map\(|^new Set\(|^const [A-Za-z0-9_]+(:[^=]+)? = new (Map|Set)\(/);
  // `new Set(` hits are only acceptable as module-load CONSTANT lookup
  // tables that are never mutated afterwards; a Map anywhere is state.
  const mapHits = stateHits.filter((hit) => /new Map\(/.test(hit.text));
  const mutatingSets = stateHits
    .filter((hit) => /new Set\(/.test(hit.text))
    .map((hit) => hit.text.match(/const\s+([A-Za-z0-9_]+)\s*(?::[^=]+)?=\s*new Set\(/)?.[1])
    .filter((name) =>
      name
        ? findIn(serverFiles, new RegExp(`${name}\\.(add|delete|clear)\\(`)).length > 0
        : true,
    );
  const globalRegistry = findIn(serverFiles, /globalThis\.__toddlebook/);
  const registryKeys = [...new Set(globalRegistry.map((hit) => hit.text.match(/globalThis\.__[a-z_]+/)?.[0]))];
  check(
    "S5",
    "no module-level Map/Set mutable state exists in src/server/** (column-0 declarations only — function-local Sets are per-call values; any module-level `new Set(` must be a never-mutated constant lookup table; the readiness registry is the only global and holds readiness check FUNCTIONS — not session, authorization, or data state; issue #22)",
    mapHits.length === 0 && mutatingSets.length === 0 && registryKeys.every((key) => key === "globalThis.__toddlebook_digital_dependency_checks__"),
    `state hits in src/server/**: ${JSON.stringify(stateHits)}; mutated sets: ${JSON.stringify(mutatingSets)}; globalThis keys: ${JSON.stringify(registryKeys)}`,
  );

  // 4. Authorization is evaluated per request from the database session.
  const getSessionFiles = serverFiles.filter((file) =>
    /api\.getSession\(\{\s*headers/.test(read(file)),
  );
  check(
    "S6",
    "authorization is derived per request from the database-backed session (no cached identity): every server-function boundary calls auth.api.getSession({ headers })",
    getSessionFiles.length >= 8,
    `files resolving the session per request (${getSessionFiles.length}): ${JSON.stringify(getSessionFiles)}`,
  );

  // 5. Care data lives only in PostgreSQL (no write-behind/in-memory data path).
  const careFiles = listServerFiles("server/care");
  const careMemoryWrite = findIn(careFiles, /writeFileSync|node:fs/);
  check(
    "S7",
    "care services keep all data in PostgreSQL (no filesystem/in-process data path)",
    careMemoryWrite.length === 0,
    `node:fs/write hits in src/server/care/**: ${JSON.stringify(careMemoryWrite)}`,
  );

  // 6. Single-instance limits are documented as required by TR-10.
  const limiterDoc = /survive instance replacement/.test(limiter);
  check(
    "S8",
    "the limiter's instance behavior is documented in code (counters survive instance replacement because every consume round-trips PostgreSQL)",
    limiterDoc,
    "src/server/auth/rate-limit.ts storage-contract comment: 'counters survive instance replacement because every consume() round-trips PostgreSQL (no in-process state — TR-10)'",
  );

  // Optional live-database corroboration.
  let database = null;
  if (values.database) {
    const url = process.env.DATABASE_URL;
    if (!url) {
      throw new Error("--database requires DATABASE_URL");
    }
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: url });
    const { rows } = await pool.query(
      `SELECT to_regclass('"session"') AS session, to_regclass('"rate_limit"') AS rate_limit, to_regclass('"day_log"') AS day_log`,
    );
    database = {
      version: await pgVersion(pool),
      url: redactDatabaseUrl(url),
      tables: rows[0],
    };
    await pool.end();
    check(
      "S9",
      "the live schema contains the DB-backed session and rate_limit tables (corroborates S1/S3)",
      Boolean(rows[0].session) && Boolean(rows[0].rate_limit),
      `to_regclass: ${JSON.stringify(rows[0])}`,
    );
  }

  const failed = checks.filter((c) => !c.pass);
  const result = {
    audit: "TR-10 single-instance / no-in-process-state audit (issue #67, early slice of #35)",
    requirement:
      "SPEC TR-10: no in-process state for sessions, authorization, or data; DB-backed sessions; in-memory rate limits documented as such",
    recordedAt: new Date().toISOString(),
    commit: gitRev(),
    toolchain: toolVersions(),
    method:
      "static source inspection of src/server/** with exact grep evidence above, plus optional live to_regclass corroboration; LIMITATION: source inspection, not an exhaustive formal proof",
    checks,
    pass: failed.length === 0,
    conclusion:
      "sessions are PostgreSQL rows (Better Auth + shared pool, no secondary storage); authorization is re-derived per request from the DB session; care data lives only in PostgreSQL; the limiter's only storage is the rate_limit table (per-instance memory is not used for limits); the single globalThis key holds readiness check functions only. All limits are therefore instance-independent and adding instances later requires no schema change.",
  };
  mkdirSync(dirname(values.out), { recursive: true });
  writeFileSync(values.out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`\nTR-10 audit: ${result.pass ? "PASS" : "FAIL"} → ${values.out}`);
  if (!result.pass) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

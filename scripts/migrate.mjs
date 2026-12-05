#!/usr/bin/env node
/**
 * One-shot migration command — `npm run migrate` (SPEC-002 FR-41/TR-09;
 * ADR-002 §6; issue #23).
 *
 * Fixed order, fail-fast, forward-only:
 *   1. Auth-owned tables (`user`, `session`, `account`, `verification`) via
 *      Better Auth 1.7.28's own package-internal migration runner
 *      (`better-auth/db/migration` → `getMigrations(...)` → `runMigrations()`).
 *      The public @better-auth/cli is deprecated at 1.4.x and cannot drive
 *      1.7.x (issue #18 finding). The runner is idempotent by construction:
 *      it re-introspects the catalog each run and emits only the missing
 *      DDL; it executes statement-per-statement (no enclosing transaction)
 *      and keeps no migration-state table. Recorded per FR-41 in
 *      src/server/db/README.md.
 *   2. Application tables via the committed SQL migrations in
 *      src/server/db/migrations/, applied in filename order, each file in
 *      ONE explicit transaction (atomic; a failure rolls back that file and
 *      exits non-zero). Files are idempotent (IF NOT EXISTS / guarded
 *      constraints), so a re-run is a safe no-op and no migration-state
 *      table exists.
 *
 * The application NEVER calls this: migrations run as a separate one-shot
 * step before a new version is exposed. Never run it from the app process.
 *
 * Observability (issue #33; SPEC §Observability "Logs"): besides the
 * operator lines, the run writes exactly one structured JSON event to
 * stdout — `migration.completed` (how many application migrations are
 * verified applied, and the latest one: the migration-version signal) or
 * `migration.failed` with a stable code. The event never carries the raw
 * error text (a driver error can name the host or the database user), and
 * the connection URL is never logged at all — not even masked.
 *
 * Env: DATABASE_URL (required). APP_URL (optional; auth runner baseURL).
 * Exit codes: 0 success (including idempotent re-run), 1 any failure.
 */
import { getMigrations } from "better-auth/db/migration";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { authMigrationOptions } from "../src/server/db/auth-migration-config.ts";
// Same type-stripped loading as the config above (issue #33).
import { logEvent } from "../src/server/observability/logger.ts";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const migrationsDir = join(scriptDir, "..", "src", "server", "db", "migrations");

/**
 * Ends the run with a failure: the operator line on stderr (the #23
 * convention) plus ONE structured `migration.failed` event carrying the
 * stable `code` (and the migration file stem when one is at fault). stdout
 * is synchronous on Linux, so the event is out before the exit.
 */
function fail(code, message, file) {
  console.error(`migrate: FAILED: ${message}`);
  logEvent("migration.failed", file ? { code, file } : { code });
  process.exit(1);
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl || databaseUrl.trim() === "") {
  fail("DATABASE_URL_NOT_SET", "DATABASE_URL is not set; refusing to migrate");
}
// The connection URL is never logged — not even masked (SPEC §Observability
// "Logs"; issue #33): a host or database name is still part of the URL.
console.log("migrate: target database set (connection URL is never logged)");

const pool = new Pool({
  connectionString: databaseUrl,
  connectionTimeoutMillis: 10000,
});

// Which stable failure code the outer catch reports (narrowed as the run
// progresses, so the structured event names the phase that actually failed).
let phase = "AUTH_RUNNER_FAILED";
try {
  // --- Phase 1: auth-owned tables (library runner) ---
  const plan = await getMigrations(authMigrationOptions(pool), {
    throwOnUnsafe: false,
  });
  console.log(
    "migrate: auth runner plan: " +
      JSON.stringify({
        tablesToCreate: plan.toBeCreated.map((t) => t.table),
        tablesToAlter: plan.toBeAdded.map((t) => t.table),
        indexesToAdd: plan.toBeAddedIndexes.map(
          (i) => `${i.table}:${i.name}`,
        ),
        unsafeChanges: plan.unsafeChanges,
      }),
  );
  await plan.runMigrations();
  console.log(
    "migrate: auth runner applied (idempotent catalog diff; statement-per-statement; no state table)",
  );

  // --- Phase 2: application tables (committed SQL, ordered, transactional) ---
  const files = readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  if (files.length === 0) {
    fail("NO_MIGRATION_FILES", `no application migration files found in ${migrationsDir}`);
  }

  phase = "CONNECT_FAILED";
  const client = await pool.connect();
  phase = "APPLICATION_MIGRATION_FAILED";
  try {
    const before = await client.query(
      "SELECT to_regclass($1)::text AS present",
      ["public.child_profile"],
    );
    console.log(
      `migrate: application schema present before run: ${
        before.rows[0]?.present ? "yes" : "no"
      } (idempotent re-run expected when yes)`,
    );

    for (const file of files) {
      const sql = readFileSync(join(migrationsDir, file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("COMMIT");
        console.log(`migrate: applied ${file} (one transaction, idempotent)`);
      } catch (error) {
        await client.query("ROLLBACK");
        fail(
          "APPLICATION_MIGRATION_FAILED",
          `application migration ${file} failed; rolled back: ${error.message}`,
          file.replace(/\.sql$/, ""),
        );
      }
    }
  } finally {
    client.release();
  }

  console.log(
    `migrate: OK — ${files.length} application migration file(s) verified applied; forward-only; re-run is a no-op`,
  );
  logEvent("migration.completed", {
    migrations: files.length,
    latest: files.at(-1).replace(/\.sql$/, ""),
  });
} catch (error) {
  fail(phase, `migration failed: ${error.message}`);
} finally {
  await pool.end().catch(() => {});
}

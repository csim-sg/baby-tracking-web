#!/usr/bin/env node
/**
 * One-shot locked/non-paying account retention purge command (issue #31;
 * FR-36; TR-08; AC-10/AC-12/AC-14/AC-16; OD-02).
 *
 * Follows the existing operator-command pattern (`scripts/migrate.mjs`,
 * `scripts/reset-password.mjs`): NOT an HTTP endpoint, no in-process
 * scheduler, no job framework. Idempotent, dry-runnable, and batch-bounded.
 *
 * Usage:
 *   npm run purge-locked-accounts -- [--dry-run] [--limit <1..1000>] [--now <ISO-8601-UTC>]
 *   node --experimental-strip-types /app/scripts/purge-locked-accounts.mjs [--dry-run] [--limit <1..1000>]
 *
 * Environment:
 *   DEPLOYMENT_MODE   Required ("cloud" executes purge; "selfhost" is a safe
 *                     no-op; missing/unknown fails closed).
 *   DATABASE_URL      Required for cloud mode. Never echoed to stdout/stderr.
 *   STRIPE_SECRET_KEY Required for cloud non-dry-run mode so non-terminal
 *                     subscriptions are cancelled before local deletion.
 *
 * Output hygiene (FR-38; AC-14/AC-16):
 *   Emits structured JSON containing counts and command outcomes ONLY — never
 *   child data, emails, user IDs, tokens, database URLs, or Stripe payloads.
 *
 * Exit codes:
 *   0 — completed, dry_run_ok, or noop_selfhost
 *   1 — invalid arguments, missing/invalid config, database error, or one or
 *       more users failed cancellation/deletion (retried on the next run)
 */

import { Pool } from "pg";
import {
  DEFAULT_PURGE_BATCH_LIMIT,
  formatPurgeLogRecord,
  parsePurgeBatchLimit,
  parsePurgeNow,
  runRetentionPurge,
} from "../src/server/billing/retention-purge.ts";
import { parseRuntimeConfig } from "../src/server/runtime-config.ts";

function emitError(outcome, detail) {
  console.error(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "error",
      event: "retention.purge",
      outcome,
      detail,
    }),
  );
}

function printUsage() {
  console.log(
    "usage: node --experimental-strip-types scripts/purge-locked-accounts.mjs [--dry-run] [--limit <1..1000>] [--now <YYYY-MM-DDTHH:mm:ssZ>]",
  );
}

let dryRun = false;
let limit = DEFAULT_PURGE_BATCH_LIMIT;
let now = new Date();

const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--help" || arg === "-h") {
    printUsage();
    process.exit(0);
  }
  if (arg === "--dry-run") {
    dryRun = true;
    continue;
  }
  if (arg === "--limit" || arg.startsWith("--limit=")) {
    const raw = arg === "--limit" ? args[++i] : arg.slice("--limit=".length);
    const parsed = parsePurgeBatchLimit(raw);
    if (!parsed.ok) {
      emitError("invalid_arguments", parsed.message);
      process.exit(1);
    }
    limit = parsed.value;
    continue;
  }
  if (arg === "--now" || arg.startsWith("--now=")) {
    const raw = arg === "--now" ? args[++i] : arg.slice("--now=".length);
    if (typeof raw !== "string" || raw.trim() === "") {
      emitError("invalid_arguments", "--now requires an ISO-8601 UTC instant");
      process.exit(1);
    }
    const parsed = parsePurgeNow(raw);
    if (!parsed.ok) {
      emitError("invalid_arguments", parsed.message);
      process.exit(1);
    }
    now = parsed.value;
    continue;
  }
  emitError("invalid_arguments", `unrecognized argument: ${arg}`);
  process.exit(1);
}

const runtime = parseRuntimeConfig(process.env);
if (!runtime.mode.known) {
  const summary = await runRetentionPurge({
    pool: null,
    now,
    dryRun,
    limit,
    env: process.env,
  });
  console.log(formatPurgeLogRecord(summary));
  process.exit(1);
}

if (runtime.mode.value === "selfhost") {
  // Self-host has no Toddlebook subscription and is never purged (FR-26/OD-02).
  // Needs neither DATABASE_URL nor Stripe configuration.
  const summary = await runRetentionPurge({
    pool: null,
    now,
    dryRun,
    limit,
    env: process.env,
  });
  console.log(formatPurgeLogRecord(summary));
  process.exit(0);
}

if (!dryRun && (process.env.STRIPE_SECRET_KEY ?? "").trim() === "") {
  const summary = await runRetentionPurge({
    pool: null,
    now,
    dryRun,
    limit,
    env: process.env,
  });
  console.log(formatPurgeLogRecord(summary));
  process.exit(1);
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl || databaseUrl.trim() === "") {
  emitError("aborted_missing_database_url", "DATABASE_URL is not set");
  process.exit(1);
}

const pool = new Pool({
  connectionString: databaseUrl,
  max: 2,
  connectionTimeoutMillis: 10000,
});

try {
  const summary = await runRetentionPurge({
    pool,
    now,
    dryRun,
    limit,
    env: process.env,
  });
  console.log(formatPurgeLogRecord(summary));
  process.exit(summary.ok ? 0 : 1);
} catch {
  emitError("database_error", "purge batch failed before completion");
  process.exit(1);
} finally {
  await pool.end().catch(() => {});
}

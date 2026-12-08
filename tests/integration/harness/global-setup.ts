// Integration-project global setup (issue #35; SPEC-002 §Testing Strategy
// "Integration", TR-13). Turns the disposable PostgreSQL 16 server at
// TEST_DATABASE_URL into one freshly migrated TEMPLATE database per run;
// `per-file-database.ts` then clones it so every test file owns an isolated
// database. Global operations (the retention purge, "exactly N tables"
// catalog checks) therefore never observe another file's rows, and nothing
// accumulates between runs.
//
// The role in TEST_DATABASE_URL must be allowed to CREATE/DROP DATABASE
// (the postgres:16 image's POSTGRES_USER is). Its credentials must not be
// substrings of ordinary migrate output (avoid e.g. `test`, which occurs in
// `"latest"`): `tests/integration/observability.test.ts` asserts the URL
// parts never appear in that output.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import type { TestProject } from "vitest/node";

import { adminPool, databaseUrl } from "./database-url";

declare module "vitest" {
  export interface ProvidedContext {
    integrationTemplateDatabase: string | null;
  }
}

let runPrefix: string | null = null;

export async function setup(project: TestProject): Promise<void> {
  const base = process.env.TEST_DATABASE_URL;
  if (!base) {
    if (process.env.INTEGRATION_REQUIRED === "1") {
      throw new Error(
        "TEST_DATABASE_URL is required for the integration run (disposable PostgreSQL 16).",
      );
    }
    project.provide("integrationTemplateDatabase", null);
    return;
  }

  runPrefix = `tb_it_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
  const template = `${runPrefix}_tmpl`;
  const admin = adminPool(base);
  try {
    const version = await admin.query<{ server_version_num: string }>(
      "SHOW server_version_num",
    );
    const major = Math.floor(
      Number(version.rows[0]?.server_version_num) / 10000,
    );
    if (major !== 16) {
      throw new Error(
        `Integration tests require PostgreSQL 16; TEST_DATABASE_URL reports major version ${major}.`,
      );
    }
    await admin.query(`CREATE DATABASE "${template}"`);
  } finally {
    await admin.end();
  }

  // The real one-shot command against an EMPTY database: every run re-proves
  // the empty-database apply before any test file executes.
  const migrate = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "scripts/migrate.mjs"],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: { ...process.env, DATABASE_URL: databaseUrl(base, template) },
    },
  );
  if (migrate.status !== 0) {
    throw new Error(
      `npm run migrate failed on the template database (exit ${migrate.status}):\n${migrate.stdout}\n${migrate.stderr}`,
    );
  }
  if (!migrate.stdout.includes("application schema present before run: no")) {
    throw new Error("The template database was not empty before migration.");
  }

  project.provide("integrationTemplateDatabase", template);
}

export async function teardown(): Promise<void> {
  const base = process.env.TEST_DATABASE_URL;
  if (!base || !runPrefix) {
    return;
  }
  const admin: Pool = adminPool(base);
  try {
    const { rows } = await admin.query<{ datname: string }>(
      "SELECT datname FROM pg_database WHERE starts_with(datname, $1)",
      [runPrefix],
    );
    for (const { datname } of rows) {
      await admin.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
    }
  } finally {
    await admin.end();
  }
}

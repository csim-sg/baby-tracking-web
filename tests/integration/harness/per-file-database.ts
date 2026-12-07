// Integration-project setup file: runs in each test file's worker before the
// file is imported, clones the run's migrated template into a database owned
// by this file alone, and points TEST_DATABASE_URL at it. Test files keep
// reading TEST_DATABASE_URL at import time, unchanged.
import { randomBytes } from "node:crypto";
import { inject } from "vitest";

import { adminPool, databaseUrl } from "./database-url";

const template = inject("integrationTemplateDatabase");
const base = process.env.TEST_DATABASE_URL;

if (template && base) {
  const clone = `${template.replace(/_tmpl$/, "")}_f_${randomBytes(4).toString("hex")}`;
  const admin = adminPool(base);
  try {
    // CREATE DATABASE … TEMPLATE fails if another session is using the
    // template; serialize the clones of concurrently starting files.
    await admin.query("SELECT pg_advisory_lock(hashtext($1))", [template]);
    try {
      await admin.query(`CREATE DATABASE "${clone}" TEMPLATE "${template}"`);
    } finally {
      await admin.query("SELECT pg_advisory_unlock(hashtext($1))", [template]);
    }
  } finally {
    await admin.end();
  }
  process.env.TEST_DATABASE_URL = databaseUrl(base, clone);
}

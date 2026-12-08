#!/usr/bin/env node
// Gated Vitest run (issue #35; SPEC-002 §Testing "CI and ownership": a
// skipped, partial or flaky run is not a pass). Runs the requested projects
// with a JSON report and exits non-zero when Vitest fails OR when the report
// shows zero tests, any skipped/todo test, or any non-passing file — so a
// missing TEST_DATABASE_URL can never turn the integration gate green.
//
//   node scripts/test/gated-run.mjs --project integration
//   node scripts/test/gated-run.mjs --project unit --project integration --coverage
//
// Reports land in $TEST_REPORT_DIR (default `test-results/`).
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const projects = [];
let coverage = false;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--project" && args[i + 1]) {
    projects.push(args[i + 1]);
    i += 1;
  } else if (args[i] === "--coverage") {
    coverage = true;
  } else {
    console.error(`gated-run: unknown argument ${args[i]}`);
    process.exit(2);
  }
}
if (projects.length === 0) {
  console.error("gated-run: at least one --project is required");
  process.exit(2);
}
if (projects.includes("integration") && !process.env.TEST_DATABASE_URL) {
  console.error(
    "gated-run: TEST_DATABASE_URL must point at a disposable PostgreSQL 16 for the integration project",
  );
  process.exit(1);
}

const reportDir = resolve(process.env.TEST_REPORT_DIR ?? "test-results");
mkdirSync(reportDir, { recursive: true });
const reportFile = join(reportDir, `vitest-${projects.join("-")}.json`);

const vitestArgs = [
  "vitest",
  "run",
  ...projects.flatMap((name) => ["--project", name]),
  "--reporter=default",
  "--reporter=json",
  `--outputFile.json=${reportFile}`,
  ...(coverage ? ["--coverage"] : []),
];
const run = spawnSync("npx", vitestArgs, {
  stdio: "inherit",
  env: { ...process.env, INTEGRATION_REQUIRED: "1" },
});

let report;
try {
  report = JSON.parse(readFileSync(reportFile, "utf8"));
} catch (error) {
  console.error(
    `gated-run: no readable JSON report at ${reportFile}: ${error}`,
  );
  process.exit(1);
}

const nonPassingFiles = report.testResults
  .filter((file) => file.status !== "passed")
  .map((file) => `${file.name} (${file.status})`);
const problems = [];
if (run.status !== 0)
  problems.push(`vitest exited ${run.status ?? run.signal}`);
if (report.numTotalTests === 0) problems.push("no tests ran");
if (report.numPendingTests > 0)
  problems.push(`${report.numPendingTests} skipped test(s)`);
if (report.numTodoTests > 0)
  problems.push(`${report.numTodoTests} todo test(s)`);
if (report.numFailedTests > 0)
  problems.push(`${report.numFailedTests} failed test(s)`);
if (nonPassingFiles.length > 0)
  problems.push(`non-passing files: ${nonPassingFiles.join(", ")}`);

console.log(
  `gated-run: projects=${projects.join(",")} files=${report.testResults.length} tests=${report.numTotalTests} passed=${report.numPassedTests} report=${reportFile}`,
);
if (problems.length > 0) {
  console.error(`gated-run: FAIL — ${problems.join("; ")}`);
  process.exit(1);
}
console.log("gated-run: PASS — no skipped, todo or failed tests");

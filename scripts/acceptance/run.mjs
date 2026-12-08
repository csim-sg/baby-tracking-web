#!/usr/bin/env node
// Self-host/core acceptance orchestrator (issue #36).
//
// Spins disposable PostgreSQL 16 (+ Mailpit when needed), migrates, starts
// the production build as required, and drives the named evidence suites.
// Writes scripts/acceptance/results/matrix.json (+ MATRIX.md) with an
// AC → evidence map. Skipped/partial/flaky runs are recorded as fail/not-run
// — never as pass.
//
//   npm run build
//   node scripts/acceptance/run.mjs [--suite all|core-flow|logs|log-print|…]
//
// Suites (comma-separated via --suite):
//   core-flow, auth-identity, auth-nosmtp, templates, logs, logs-restart,
//   log-print, export, responsive-a11y, security, selfhost-compose,
//   dependency-stop, runtime-modes, observability, observability-events,
//   parity, tr01, tr02-bundle, tr10, tr11, unit, typecheck
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import {
  authSecret,
  chromeVersion,
  ensureBuild,
  ensureDir,
  freePort,
  gitRev,
  migrateDatabase,
  repoRoot,
  runNodeScript,
  startMailpit,
  startPostgres,
  startServer,
  writeJson,
} from "./lib.mjs";

const ALL_SUITES = [
  "typecheck",
  "unit",
  "core-flow",
  "auth-identity",
  "auth-nosmtp",
  "templates",
  "logs",
  "logs-restart",
  "log-print",
  "export",
  "responsive-a11y",
  "security",
  "selfhost-compose",
  "dependency-stop",
  "runtime-modes",
  "observability",
  "observability-events",
  "parity",
  "tr01",
  "tr02-bundle",
  "tr10",
  "tr11",
];

const { values } = parseArgs({
  options: {
    suite: { type: "string", default: "all" },
    "results-dir": {
      type: "string",
      default: join(repoRoot, "scripts/acceptance/results"),
    },
    keep: { type: "boolean", default: false },
  },
  strict: true,
});

const requested =
  values.suite === "all"
    ? ALL_SUITES
    : values.suite.split(",").map((s) => s.trim()).filter(Boolean);

for (const name of requested) {
  if (!ALL_SUITES.includes(name)) {
    console.error(`unknown suite: ${name}`);
    process.exit(2);
  }
}

const resultsDir = ensureDir(values["results-dir"]);
const artifactRoot = ensureDir(join(resultsDir, "artifacts"));
const commit = gitRev();
const browser = chromeVersion();

const matrix = {
  issue: 36,
  title: "T19 — Self-host/core E2E, smoke and acceptance evidence",
  recordedAt: new Date().toISOString(),
  commit,
  toolchain: {
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    chrome: browser,
  },
  browsersDevices: {
    automated: `Google Chrome via playwright-core (${browser})`,
    viewportsCssPx: [320, 390, 768, 1024, 1366],
    notClaimed: [
      "iOS Safari (manual device evidence not run in this harness)",
      "iPadOS Safari (manual device evidence not run in this harness)",
      "Android Chrome on a physical device (manual device evidence not run in this harness)",
      "desktop Edge / Firefox / WebKit (not exercised here)",
    ],
    note: "ADR-001 browser floor is a support promise, not a claim that this run covered every listed browser/device.",
  },
  suites: {},
  acceptanceCriteria: {},
};

function recordSuite(name, outcome) {
  matrix.suites[name] = outcome;
  const line = `${outcome.pass ? "PASS" : outcome.status === "not-run" ? "SKIP" : "FAIL"}  ${name}${
    outcome.detail ? ` — ${outcome.detail}` : ""
  }`;
  console.log(line);
}

async function withFreshDatabase(label, fn) {
  const pg = await startPostgres({ namePrefix: `tb36-${label}` });
  try {
    migrateDatabase(pg.url);
    return await fn(pg);
  } finally {
    pg.stop();
  }
}

async function withSelfhostServer(pg, { smtp = null } = {}, fn) {
  const port = await freePort();
  const env = {
    DEPLOYMENT_MODE: "selfhost",
    DATABASE_URL: pg.url,
    AUTH_SECRET: authSecret(),
    APP_URL: `http://127.0.0.1:${port}`,
    PORT: String(port),
    TRUST_PROXY_HOPS: "0",
  };
  if (smtp) {
    Object.assign(env, {
      SMTP_HOST: smtp.smtpHost,
      SMTP_PORT: smtp.smtpPort,
      SMTP_USER: "acceptance",
      SMTP_PASSWORD: "acceptance",
      SMTP_FROM: "noreply@test.example",
    });
  }
  const server = await startServer(env);
  try {
    return await fn({ server, env, port });
  } finally {
    await server.stop();
  }
}

function captureScript(name, result, extra = {}) {
  const logPath = join(artifactRoot, `${name}.log`);
  writeFileSync(
    logPath,
    [`# status ${result.status}`, result.stdout, result.stderr].join("\n"),
  );
  recordSuite(name, {
    pass: result.pass,
    status: result.pass ? "pass" : "fail",
    exitCode: result.status,
    durationMs: result.durationMs,
    log: logPath,
    detail: result.pass ? undefined : `exit ${result.status}`,
    ...extra,
  });
  return result.pass;
}

async function runTypecheck() {
  const { spawnSync } = await import("node:child_process");
  const started = Date.now();
  const run = spawnSync("npm", ["run", "typecheck"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  captureScript("typecheck", {
    pass: run.status === 0,
    status: run.status ?? 1,
    stdout: run.stdout ?? "",
    stderr: run.stderr ?? "",
    durationMs: Date.now() - started,
  });
}

async function runUnit() {
  const { spawnSync } = await import("node:child_process");
  const started = Date.now();
  const run = spawnSync("npx", ["vitest", "run", "--project", "unit"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  captureScript("unit", {
    pass: run.status === 0,
    status: run.status ?? 1,
    stdout: run.stdout ?? "",
    stderr: run.stderr ?? "",
    durationMs: Date.now() - started,
  });
}

async function runCoreFlow() {
  const mail = await startMailpit({ namePrefix: "tb36-core" });
  try {
    await withFreshDatabase("core", async (pg) => {
      await withSelfhostServer(pg, { smtp: mail }, async ({ server }) => {
        const report = join(artifactRoot, "core-flow-report.json");
        const result = runNodeScript(
          "scripts/e2e/core-flow.mjs",
          [
            "--base-url",
            server.baseUrl,
            "--artifact-dir",
            join(artifactRoot, "core-flow"),
            "--report-file",
            report,
          ],
          {
            DATABASE_URL: pg.url,
            MAILPIT_HTTP_URL: mail.httpUrl,
            CHROME_VERSION: browser,
          },
        );
        captureScript("core-flow", result, { report });
      });
    });
  } finally {
    mail.stop();
  }
}

async function runAuthIdentity() {
  const mail = await startMailpit({ namePrefix: "tb36-auth" });
  try {
    await withFreshDatabase("auth", async (pg) => {
      await withSelfhostServer(pg, { smtp: mail }, async ({ server }) => {
        const result = runNodeScript(
          "scripts/e2e/auth-lifecycle.mjs",
          ["--phase", "identity", "--base-url", server.baseUrl],
          {
            DATABASE_URL: pg.url,
            MAILPIT_HTTP_URL: mail.httpUrl,
          },
        );
        captureScript("auth-identity", result);
      });
    });
  } finally {
    mail.stop();
  }
}

async function runAuthNosmtp() {
  await withFreshDatabase("nosmtp", async (pg) => {
    await withSelfhostServer(pg, {}, async ({ server }) => {
      const result = runNodeScript(
        "scripts/e2e/auth-lifecycle.mjs",
        ["--phase", "nosmtp", "--base-url", server.baseUrl],
        { DATABASE_URL: pg.url },
      );
      captureScript("auth-nosmtp", result);
    });
  });
}

async function runTemplates() {
  await withFreshDatabase("tmpl", async (pg) => {
    await withSelfhostServer(pg, {}, async ({ server }) => {
      const result = runNodeScript(
        "scripts/e2e/templates.mjs",
        [
          "--base-url",
          server.baseUrl,
          "--screenshot-dir",
          join(artifactRoot, "templates"),
        ],
        { DATABASE_URL: pg.url },
      );
      captureScript("templates", result);
    });
  });
}

async function runLogs() {
  const stateFile = join(artifactRoot, "logs-state.json");
  await withFreshDatabase("logs", async (pg) => {
    await withSelfhostServer(pg, {}, async ({ server }) => {
      const main = runNodeScript(
        "scripts/e2e/logs.mjs",
        [
          "--phase",
          "main",
          "--base-url",
          server.baseUrl,
          "--state-file",
          stateFile,
          "--screenshot-dir",
          join(artifactRoot, "logs"),
        ],
        { DATABASE_URL: pg.url },
      );
      captureScript("logs", main);
      if (!main.pass) return;

      // Restart persistence against the same database.
      await server.stop();
      const port = await freePort();
      const restarted = await startServer({
        DEPLOYMENT_MODE: "selfhost",
        DATABASE_URL: pg.url,
        AUTH_SECRET: authSecret(),
        APP_URL: `http://127.0.0.1:${port}`,
        PORT: String(port),
        TRUST_PROXY_HOPS: "0",
      });
      try {
        // Rewrite state file base URL if present.
        if (existsSync(stateFile)) {
          const state = JSON.parse(readFileSync(stateFile, "utf8"));
          state.baseUrl = restarted.baseUrl;
          writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
        }
        const after = runNodeScript(
          "scripts/e2e/logs.mjs",
          [
            "--phase",
            "after-restart",
            "--base-url",
            restarted.baseUrl,
            "--state-file",
            stateFile,
            "--screenshot-dir",
            join(artifactRoot, "logs"),
          ],
          { DATABASE_URL: pg.url },
        );
        captureScript("logs-restart", after);
      } finally {
        await restarted.stop();
      }
    });
  });
}

async function runLogPrint() {
  await withFreshDatabase("print", async (pg) => {
    await withSelfhostServer(pg, {}, async ({ server }) => {
      const result = runNodeScript(
        "scripts/e2e/log-print.mjs",
        [
          "--base-url",
          server.baseUrl,
          "--artifact-dir",
          join(artifactRoot, "log-print"),
        ],
        { DATABASE_URL: pg.url },
      );
      captureScript("log-print", result);
    });
  });
}

async function runExport() {
  await withFreshDatabase("export", async (pg) => {
    await withSelfhostServer(pg, {}, async ({ server }) => {
      const result = runNodeScript(
        "scripts/e2e/export.mjs",
        [
          "--base-url",
          server.baseUrl,
          "--screenshot-dir",
          join(artifactRoot, "export"),
        ],
        { DATABASE_URL: pg.url },
      );
      captureScript("export", result);
    });
  });
}

async function runResponsive() {
  await withFreshDatabase("a11y", async (pg) => {
    await withSelfhostServer(pg, {}, async ({ server }) => {
      const report = join(artifactRoot, "responsive-a11y-report.json");
      const result = runNodeScript(
        "scripts/e2e/responsive-a11y.mjs",
        [
          "--base-url",
          server.baseUrl,
          "--screenshot-dir",
          join(artifactRoot, "responsive-a11y"),
          "--report-file",
          report,
        ],
        { DATABASE_URL: pg.url },
      );
      captureScript("responsive-a11y", result, {
        credit: "#32",
        report,
      });
    });
  });
}

async function runSecurity() {
  await withFreshDatabase("sec", async (pg) => {
    const result = runNodeScript(
      "scripts/e2e/security.mjs",
      [
        "--database-url",
        pg.url,
        "--screenshot-dir",
        join(artifactRoot, "security"),
      ],
      { TEST_DATABASE_URL: pg.url },
    );
    captureScript("security", result, { credit: "#34" });
  });
}

async function runSelfhostCompose() {
  const result = runNodeScript(
    "scripts/smoke/selfhost.mjs",
    ["--port", String(3790 + Math.floor(Math.random() * 200)), "--project", `tb36-sh-${Date.now().toString(36)}`],
  );
  captureScript("selfhost-compose", result, { credit: "#37" });
}

async function runDependencyStop() {
  const report = join(artifactRoot, "dependency-stop-report.json");
  const result = runNodeScript("scripts/smoke/dependency-stop.mjs", [
    "--report-file",
    report,
  ]);
  captureScript("dependency-stop", result, { report });
}

async function runRuntimeModes() {
  // Boot-time matrix scenarios that prove mode/config safety without a DB.
  const scenarios = [
    "mode-missing",
    "mode-unknown",
    "cloud-launch-disabled",
    "selfhost-unready",
  ];
  const results = [];
  for (const scenario of scenarios) {
    const port = await freePort();
    const env = { PORT: String(port) };
    if (scenario === "mode-unknown") env.DEPLOYMENT_MODE = "nonsense";
    if (scenario === "cloud-launch-disabled") env.DEPLOYMENT_MODE = "cloud";
    if (scenario === "selfhost-unready") env.DEPLOYMENT_MODE = "selfhost";
    // mode-missing: leave DEPLOYMENT_MODE unset
    const server = await startServer(env);
    try {
      const result = runNodeScript("scripts/smoke/runtime-modes.mjs", [
        "--base-url",
        server.baseUrl,
        "--scenario",
        scenario,
      ]);
      results.push({ scenario, pass: result.pass, status: result.status });
      writeFileSync(
        join(artifactRoot, `runtime-modes-${scenario}.log`),
        `${result.stdout}\n${result.stderr}`,
      );
    } finally {
      await server.stop();
    }
  }
  const pass = results.every((r) => r.pass);
  recordSuite("runtime-modes", {
    pass,
    status: pass ? "pass" : "fail",
    detail: results.map((r) => `${r.scenario}:${r.pass ? "pass" : "fail"}`).join(","),
    scenarios: results,
  });
}

async function runObservability() {
  const result = runNodeScript("scripts/smoke/observability.mjs", [
    "--scenario",
    "selfhost",
  ]);
  captureScript("observability", result, { credit: "#33" });
}

async function runObservabilityEvents() {
  await withFreshDatabase("obs-ev", async (pg) => {
    const result = runNodeScript(
      "scripts/smoke/observability-events.mjs",
      ["--scenario", "selfhost", "--database-url", pg.url],
      { TEST_DATABASE_URL: pg.url },
    );
    captureScript("observability-events", result, { credit: "#33" });
  });
}

async function runParity() {
  const port = await freePort();
  const server = await startServer({
    DEPLOYMENT_MODE: "selfhost",
    PORT: String(port),
  });
  try {
    const { spawnSync } = await import("node:child_process");
    const started = Date.now();
    const run = spawnSync("npm", ["run", "parity:verify"], {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, BASE_URL: server.baseUrl },
    });
    captureScript("parity", {
      pass: run.status === 0,
      status: run.status ?? 1,
      stdout: run.stdout ?? "",
      stderr: run.stderr ?? "",
      durationMs: Date.now() - started,
    });
  } finally {
    await server.stop();
  }
}

async function runTr01() {
  await withFreshDatabase("tr01", async (pg) => {
    await withSelfhostServer(pg, {}, async ({ server }) => {
      const out = join(repoRoot, "scripts/bench/results/tr01-acceptance-36.json");
      const result = runNodeScript(
        "scripts/bench/tr01-core.mjs",
        ["--base-url", server.baseUrl, "--out", out, "--mode", "selfhost"],
        { DATABASE_URL: pg.url },
      );
      captureScript("tr01", result, { out });
    });
  });
}

async function runTr02Bundle() {
  await withFreshDatabase("tr02", async (pg) => {
    await withSelfhostServer(pg, {}, async ({ server }) => {
      const out = join(
        repoRoot,
        "scripts/bench/results/tr02-bundle-acceptance-36.json",
      );
      const result = runNodeScript(
        "scripts/bench/tr02-bundle.mjs",
        ["--base-url", server.baseUrl, "--out", out],
        { DATABASE_URL: pg.url },
      );
      captureScript("tr02-bundle", result, { out });
    });
  });
}

async function runTr10() {
  const out = join(repoRoot, "scripts/bench/results/tr10-audit-acceptance-36.json");
  const result = runNodeScript("scripts/bench/tr10-audit.mjs", ["--out", out]);
  captureScript("tr10", result, { out });
}

async function runTr11() {
  await withFreshDatabase("tr11", async (pg) => {
    await withSelfhostServer(pg, {}, async ({ server }) => {
      const out = join(repoRoot, "scripts/bench/results/tr11-capacity-acceptance-36.json");
      const result = runNodeScript(
        "scripts/bench/tr11-capacity.mjs",
        ["--base-url", server.baseUrl, "--out", out],
        { DATABASE_URL: pg.url },
      );
      captureScript("tr11", result, { out });
    });
  });
}

const RUNNERS = {
  typecheck: runTypecheck,
  unit: runUnit,
  "core-flow": runCoreFlow,
  "auth-identity": runAuthIdentity,
  "auth-nosmtp": runAuthNosmtp,
  templates: runTemplates,
  logs: runLogs,
  "logs-restart": async () => {
    // Produced as a side effect of the logs suite (main → restart server → after-restart).
    if (matrix.suites["logs-restart"]?.status === "pass" || matrix.suites["logs-restart"]?.status === "fail") {
      return;
    }
    recordSuite("logs-restart", {
      pass: false,
      status: "not-run",
      detail: "request the logs suite (it runs after-restart after main)",
    });
  },
  "log-print": runLogPrint,
  export: runExport,
  "responsive-a11y": runResponsive,
  security: runSecurity,
  "selfhost-compose": runSelfhostCompose,
  "dependency-stop": runDependencyStop,
  "runtime-modes": runRuntimeModes,
  observability: runObservability,
  "observability-events": runObservabilityEvents,
  parity: runParity,
  tr01: runTr01,
  "tr02-bundle": runTr02Bundle,
  tr10: runTr10,
  tr11: runTr11,
};

function suitePass(name) {
  return matrix.suites[name]?.pass === true;
}

function buildAcceptanceMatrix() {
  const credit = (issues) => issues;
  matrix.acceptanceCriteria = {
    "AC-01": {
      title: "Free product preserved",
      status:
        suitePass("parity") && suitePass("dependency-stop") && suitePass("runtime-modes")
          ? "pass"
          : "fail",
      evidence: [
        "scripts/smoke/dependency-stop.mjs",
        "scripts/smoke/runtime-modes.mjs (boot scenarios)",
        "npm run parity:verify (no baseline recapture)",
      ],
      suites: ["parity", "dependency-stop", "runtime-modes"],
    },
    "AC-02": {
      title: "Identity lifecycle",
      status: suitePass("auth-identity") && suitePass("core-flow") ? "pass" : "fail",
      evidence: ["scripts/e2e/auth-lifecycle.mjs --phase identity", "scripts/e2e/core-flow.mjs"],
      suites: ["auth-identity", "core-flow"],
    },
    "AC-03": {
      title: "Self-host recovery without SMTP",
      status: suitePass("auth-nosmtp") && suitePass("selfhost-compose") ? "pass" : "fail",
      evidence: [
        "scripts/e2e/auth-lifecycle.mjs --phase nosmtp",
        "scripts/smoke/selfhost.mjs (operator reset)",
      ],
      suites: ["auth-nosmtp", "selfhost-compose"],
      credit: credit(["#37"]),
    },
    "AC-04": {
      title: "Owner isolation",
      status:
        suitePass("core-flow") && suitePass("logs") && suitePass("export") && suitePass("security")
          ? "pass"
          : "fail",
      evidence: [
        "scripts/e2e/core-flow.mjs (second browser context)",
        "scripts/e2e/logs.mjs / export.mjs isolation checks",
        "scripts/e2e/security.mjs + tests/integration/security-isolation.test.ts (#34/#35)",
      ],
      suites: ["core-flow", "logs", "export", "security"],
      credit: credit(["#34", "#35"]),
    },
    "AC-05": {
      title: "Templates and history integrity",
      status: suitePass("templates") && suitePass("logs") ? "pass" : "fail",
      evidence: ["scripts/e2e/templates.mjs", "scripts/e2e/logs.mjs (snapshot preserved)"],
      suites: ["templates", "logs"],
    },
    "AC-06": {
      title: "Editable logs and history",
      status: suitePass("logs") && suitePass("logs-restart") && suitePass("core-flow") ? "pass" : "fail",
      evidence: [
        "scripts/e2e/logs.mjs --phase main",
        "scripts/e2e/logs.mjs --phase after-restart",
        "scripts/e2e/core-flow.mjs (reload)",
      ],
      suites: ["logs", "logs-restart", "core-flow"],
    },
    "AC-07": {
      title: "Filled print",
      status: suitePass("log-print") && suitePass("core-flow") ? "pass" : "fail",
      evidence: [
        "scripts/e2e/log-print.mjs (PDF page/MediaBox/no-clip)",
        "scripts/e2e/core-flow.mjs (PDF artifact)",
      ],
      suites: ["log-print", "core-flow"],
      note: "Cloud grace/locked print behaviour is #29/#30 — not claimed here.",
    },
    "AC-08": {
      title: "Responsive and accessible entry",
      status: suitePass("responsive-a11y") ? "pass" : "fail",
      evidence: ["scripts/e2e/responsive-a11y.mjs"],
      suites: ["responsive-a11y"],
      credit: credit(["#32"]),
      browsersDevices: matrix.browsersDevices,
    },
    "AC-12": {
      title: "Self-host equivalence",
      status:
        suitePass("selfhost-compose") && suitePass("core-flow") && suitePass("auth-nosmtp")
          ? "pass"
          : "fail",
      evidence: [
        "scripts/smoke/selfhost.mjs",
        "scripts/e2e/core-flow.mjs (billing 404, no Stripe/GTM hosts)",
      ],
      suites: ["selfhost-compose", "core-flow", "auth-nosmtp"],
      credit: credit(["#37"]),
    },
    "AC-13": {
      title: "Mode and configuration safety",
      status: suitePass("dependency-stop") && suitePass("runtime-modes") ? "pass" : "fail",
      evidence: ["scripts/smoke/dependency-stop.mjs", "scripts/smoke/runtime-modes.mjs"],
      suites: ["dependency-stop", "runtime-modes"],
    },
    "AC-14": {
      title: "Portability, deletion and retention",
      status: suitePass("export") ? "pass" : "fail",
      evidence: [
        "scripts/e2e/export.mjs (JSON export round-trip / isolation)",
        "Account deletion/retention credited to #31; not re-owned here",
      ],
      suites: ["export"],
      credit: credit(["#31"]),
      note: "Cloud backup geography / restore drill are #39/#42 — not claimed.",
    },
    "AC-16": {
      title: "Observability and failure behavior",
      status:
        suitePass("observability") &&
        suitePass("observability-events") &&
        suitePass("security") &&
        suitePass("dependency-stop")
          ? "pass"
          : "fail",
      evidence: [
        "scripts/smoke/observability.mjs",
        "scripts/smoke/observability-events.mjs",
        "scripts/e2e/security.mjs",
        "scripts/smoke/dependency-stop.mjs",
      ],
      suites: ["observability", "observability-events", "security", "dependency-stop"],
      credit: credit(["#33", "#34"]),
    },
    "AC-17-selfhost": {
      title: "Privacy/processor boundary — self-host portion (no GTM/telemetry)",
      status:
        suitePass("selfhost-compose") &&
        suitePass("core-flow") &&
        suitePass("responsive-a11y") &&
        suitePass("observability")
          ? "pass"
          : "fail",
      evidence: [
        "self-host Compose + core-flow host allowlists (no GTM/analytics)",
        "responsive-a11y no-analytics assertions (#32)",
        "observability selfhost scenario (#33)",
      ],
      suites: ["selfhost-compose", "core-flow", "responsive-a11y", "observability"],
      credit: credit(["#32", "#33"]),
      note: "Cloud privacy/processor disclosure is #40 — not claimed.",
    },
    "TR-01": {
      title: "Authenticated operation latency",
      status: suitePass("tr01") ? "pass" : "fail",
      evidence: ["scripts/bench/results/tr01-acceptance-36.json"],
      suites: ["tr01"],
    },
    "TR-02": {
      title: "/app SSR size + 300-entry print",
      status: suitePass("tr02-bundle") && suitePass("log-print") ? "pass" : "fail",
      evidence: [
        "scripts/bench/results/tr02-bundle-acceptance-36.json",
        "scripts/e2e/log-print.mjs (print leg)",
      ],
      suites: ["tr02-bundle", "log-print"],
    },
    "TR-03": {
      title: "Pending save feedback < 100 ms",
      status: suitePass("logs") && suitePass("core-flow") ? "pass" : "fail",
      evidence: ["scripts/e2e/logs.mjs", "scripts/e2e/core-flow.mjs"],
      suites: ["logs", "core-flow"],
    },
    "TR-10": {
      title: "No in-process session/authz state",
      status: suitePass("tr10") ? "pass" : "fail",
      evidence: ["scripts/bench/results/tr10-audit-acceptance-36.json"],
      suites: ["tr10"],
    },
    "TR-11": {
      title: "Capacity shape",
      status: suitePass("tr11") ? "pass" : "fail",
      evidence: ["scripts/bench/results/tr11-capacity-acceptance-36.json"],
      suites: ["tr11"],
    },
  };

  // Mark ACs whose required suites were not requested as not-run rather than fail.
  for (const [id, row] of Object.entries(matrix.acceptanceCriteria)) {
    const missing = (row.suites || []).filter((s) => !matrix.suites[s]);
    const notRun = (row.suites || []).filter((s) => matrix.suites[s]?.status === "not-run");
    if (missing.length || notRun.length) {
      row.status = "not-run";
      row.detail = `missing/not-run suites: ${[...missing, ...notRun].join(", ")}`;
    }
  }
}

function writeMatrixMarkdown() {
  const lines = [
    `# Issue #36 acceptance matrix`,
    ``,
    `- Commit: \`${matrix.commit}\``,
    `- Recorded: ${matrix.recordedAt}`,
    `- Node: ${matrix.toolchain.node}`,
    `- Chrome: ${matrix.toolchain.chrome}`,
    ``,
    `## Browsers / devices actually exercised`,
    ``,
    `- Automated: ${matrix.browsersDevices.automated}`,
    `- Viewports (CSS px): ${matrix.browsersDevices.viewportsCssPx.join(", ")}`,
    `- Not claimed: ${matrix.browsersDevices.notClaimed.join("; ")}`,
    ``,
    `## Suites`,
    ``,
    `| Suite | Status | Detail |`,
    `|---|---|---|`,
  ];
  for (const [name, row] of Object.entries(matrix.suites)) {
    lines.push(
      `| ${name} | ${row.status} | ${(row.detail || row.credit || "").toString().replace(/\|/g, "/")} |`,
    );
  }
  lines.push(``, `## Acceptance criteria`, ``, `| ID | Status | Evidence |`, `|---|---|---|`);
  for (const [id, row] of Object.entries(matrix.acceptanceCriteria)) {
    lines.push(
      `| ${id} | ${row.status} | ${(row.evidence || []).join("; ").replace(/\|/g, "/")} |`,
    );
  }
  lines.push(
    ``,
    `## Explicitly not claimed`,
    ``,
    `- AC-09 / AC-10 / AC-11 cloud billing — #29 / #30`,
    `- AC-15 restore drill — #42`,
    `- AC-17 cloud privacy/processor publication — #40`,
    `- AC-18 release/licence — #41`,
    `- Production deployment`,
    ``,
  );
  writeFileSync(join(resultsDir, "MATRIX.md"), lines.join("\n"));
}

async function main() {
  console.log(`#36 acceptance runner — commit ${commit}`);
  console.log(`suites: ${requested.join(", ")}`);
  ensureBuild();

  // Mark not-requested suites explicitly.
  for (const name of ALL_SUITES) {
    if (!requested.includes(name)) {
      matrix.suites[name] = {
        pass: false,
        status: "not-run",
        detail: "not requested in this invocation",
      };
    }
  }

  for (const name of requested) {
    console.log(`\n----- suite: ${name} -----`);
    try {
      await RUNNERS[name]();
      await delay(100);
    } catch (error) {
      recordSuite(name, {
        pass: false,
        status: "fail",
        detail: error?.stack || String(error),
      });
    }
  }

  buildAcceptanceMatrix();
  writeJson(join(resultsDir, "matrix.json"), matrix);
  writeMatrixMarkdown();

  const failedSuites = Object.entries(matrix.suites).filter(
    ([name, row]) => requested.includes(name) && row.status === "fail",
  );
  console.log(`\nWrote ${join(resultsDir, "matrix.json")}`);
  console.log(`Wrote ${join(resultsDir, "MATRIX.md")}`);
  console.log(
    `Requested suites: ${requested.length}; failed: ${failedSuites.length}`,
  );
  process.exit(failedSuites.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

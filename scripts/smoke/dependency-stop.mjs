// Dependency-stop smoke (issue #36; AC-01/AC-13; FR-40/FR-43).
//
// Proves `/` and `/healthz` stay up when digital dependencies are removed
// at boot or stopped after readiness, while `/readyz` and digital routes
// fail closed. Complements scripts/smoke/runtime-modes.mjs (boot-time
// scenario matrix) with an explicit mid-run PostgreSQL stop.
//
//   npm run build
//   node scripts/smoke/dependency-stop.mjs
//
// Spawns its own disposable postgres:16 container and production Nitro
// servers. Exit 0 only on a clean pass.
import { parseArgs } from "node:util";
import {
  authSecret,
  ensureBuild,
  freePort,
  migrateDatabase,
  startPostgres,
  startServer,
} from "../acceptance/lib.mjs";

const { values } = parseArgs({
  options: {
    "report-file": { type: "string", default: "" },
  },
  strict: true,
});

let failures = 0;
let passes = 0;
const checks = [];

function check(label, ok, detail) {
  checks.push({ label, ok: Boolean(ok), detail: detail ?? null });
  if (ok) {
    passes += 1;
    console.log(`  PASS  ${label}`);
  } else {
    failures += 1;
    console.error(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

function section(title) {
  console.log(`\n=== ${title} ===`);
}

async function fetchRoute(baseUrl, path, init) {
  const response = await fetch(new URL(path, baseUrl), {
    redirect: "manual",
    ...init,
  });
  const body = await response.text();
  return {
    status: response.status,
    contentType: response.headers.get("content-type") ?? "",
    body,
  };
}

async function assertFreeSurface(baseUrl, label) {
  const root = await fetchRoute(baseUrl, "/");
  check(
    `${label}: GET / → 200 text/html printable sheet`,
    root.status === 200 &&
      root.contentType.includes("text/html") &&
      root.body.includes("Toddlebook") &&
      !root.body.includes("googletagmanager"),
    `status ${root.status} type ${root.contentType}`,
  );
  const health = await fetchRoute(baseUrl, "/healthz");
  check(
    `${label}: GET /healthz → 200`,
    health.status === 200,
    String(health.status),
  );
}

async function assertDigitalClosed(baseUrl, label, readyzStatus = 503) {
  const ready = await fetchRoute(baseUrl, "/readyz");
  check(
    `${label}: GET /readyz → ${readyzStatus}`,
    ready.status === readyzStatus,
    `status ${ready.status} body ${ready.body.slice(0, 160)}`,
  );
  for (const path of ["/app", "/sign-up", "/api/stripe/webhook"]) {
    const response = await fetchRoute(baseUrl, path, {
      method: path.includes("webhook") ? "POST" : "GET",
      headers: path.includes("webhook")
        ? { "content-type": "application/json" }
        : undefined,
      body: path.includes("webhook") ? "{}" : undefined,
    });
    const closed =
      response.status === 503 ||
      response.status === 404 ||
      response.status === 302;
    check(
      `${label}: digital path ${path} → 503/404/302 (not a leaked 200 HTML app)`,
      closed &&
        !(
          response.status === 200 &&
          response.contentType.includes("text/html") &&
          response.body.includes("/app/logs")
        ),
      `status ${response.status} type ${response.contentType}`,
    );
  }
}

async function main() {
  ensureBuild();
  const pg = await startPostgres({ namePrefix: "tb-depstop" });
  console.log(`postgres ${pg.name} on ${pg.port} (v${pg.version})`);
  migrateDatabase(pg.url);

  try {
    section("Boot without digital configuration (AC-01/AC-13)");
    const portMissing = await freePort();
    const missing = await startServer(
      {
        DEPLOYMENT_MODE: "selfhost",
        PORT: String(portMissing),
        // deliberately omit DATABASE_URL / AUTH_SECRET / APP_URL
      },
      { readyPath: "/healthz" },
    );
    await assertFreeSurface(missing.baseUrl, "unconfigured boot");
    await assertDigitalClosed(missing.baseUrl, "unconfigured boot");
    await missing.stop();

    section("Ready self-host, then stop PostgreSQL mid-run (AC-01/AC-13)");
    const portReady = await freePort();
    const secret = authSecret();
    const ready = await startServer(
      {
        DEPLOYMENT_MODE: "selfhost",
        DATABASE_URL: pg.url,
        AUTH_SECRET: secret,
        APP_URL: `http://127.0.0.1:${portReady}`,
        PORT: String(portReady),
        TRUST_PROXY_HOPS: "0",
      },
      { readyPath: "/healthz" },
    );
    await assertFreeSurface(ready.baseUrl, "ready");
    const readyBefore = await fetchRoute(ready.baseUrl, "/readyz");
    check(
      "ready: GET /readyz → 200 before dependency stop",
      readyBefore.status === 200 &&
        (readyBefore.body.includes('"status":"ok"') ||
          readyBefore.body.includes('"ready":true')),
      readyBefore.body.slice(0, 200),
    );

    pg.stop();
    // Give the pool a moment to observe the dead backend.
    await new Promise((r) => setTimeout(r, 1500));

    await assertFreeSurface(ready.baseUrl, "after DB stop");
    const readyAfter = await fetchRoute(ready.baseUrl, "/readyz");
    check(
      "after DB stop: GET /readyz → 503",
      readyAfter.status === 503,
      `status ${readyAfter.status} body ${readyAfter.body.slice(0, 200)}`,
    );
    for (const path of ["/app", "/sign-up"]) {
      const response = await fetchRoute(ready.baseUrl, path);
      check(
        `after DB stop: ${path} fails closed`,
        response.status === 503 || response.status === 302 || response.status === 404,
        `status ${response.status}`,
      );
    }
    await ready.stop();
  } finally {
    try {
      pg.stop();
    } catch {
      // already stopped
    }
  }

  if (values["report-file"]) {
    const { writeFileSync, mkdirSync } = await import("node:fs");
    const { dirname } = await import("node:path");
    mkdirSync(dirname(values["report-file"]), { recursive: true });
    writeFileSync(
      values["report-file"],
      `${JSON.stringify({ suite: "dependency-stop", passes, failures, checks }, null, 2)}\n`,
    );
  }

  console.log(`\ndependency-stop: ${passes} pass / ${failures} fail`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

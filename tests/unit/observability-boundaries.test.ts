// Observability boundaries (issue #33; AC-12/AC-16/AC-17; FR-02/FR-03/FR-38/
// FR-42; SPEC §Observability "Metrics": "No metrics vendor is approved. A
// self-host instance includes no telemetry, GTM, or analytics"; §Tracing:
// "Distributed tracing is not applicable to the v1"). Static guards, in the
// spirit of tests/unit/import-boundary.test.ts, plus the behavioural matrix
// of the analytics boundary:
//
// - one logging call site: nothing in src/ writes to the console or to the
//   process streams, so every line the application produces goes through
//   the structured, redacting logger;
// - no telemetry/tracing/analytics vendor — as a dependency or as code;
// - GTM exists in exactly one place, behind the route-aware flag, and the
//   flag is false for every route in self-host and for a missing/unknown
//   mode;
// - the `/` request path stays free of digital imports: the request-logging
//   middleware and the observability modules import no database, auth,
//   billing or care module.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative as relativePath, sep } from "node:path";
import { describe, expect, it } from "vitest";

import { gtmEnabledForPath } from "../../src/server/analytics-boundary";
import { parseRuntimeConfig } from "../../src/server/runtime-config";

const ROOT = join(process.cwd(), "src");

function sourceFiles(dir: string, into: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      sourceFiles(full, into);
    } else if (/\.(ts|tsx)$/.test(entry)) {
      into.push(full);
    }
  }
  return into;
}

const relative = (file: string): string =>
  relativePath(process.cwd(), file).split(sep).join("/");

/** Every file under `dir`, whatever its type, minus dependency/build trees. */
function allFiles(dir: string, into: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".output" || entry === ".git") {
      continue;
    }
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      allFiles(full, into);
    } else {
      into.push(full);
    }
  }
  return into;
}

/** Removes block and line comments so prose cannot trip a code guard. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\\])\/\/.*$/gm, "$1");
}

function importSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  for (const match of source.matchAll(
    /(?:^|\n)\s*import\s+(type\s+)?[^;]*?from\s+["']([^"']+)["']/g,
  )) {
    if (match[1] === undefined) {
      specifiers.push(match[2] as string);
    }
  }
  for (const match of source.matchAll(
    /(?:^|\n)\s*import\s+["']([^"']+)["']/g,
  )) {
    specifiers.push(match[1] as string);
  }
  return specifiers;
}

const DIGITAL_IMPORT =
  /server\/(db|auth|billing|care|marketing)|routes\/app|better-auth|stripe|drizzle-orm|["']pg["']|nodemailer/;

describe("one logging call site", () => {
  it("nothing under src/ writes to the console — every line goes through the structured logger", () => {
    const consoleCall =
      /(?:^|[^.\w$])console\s*\.\s*(?:log|info|warn|error|debug|trace|dir|table)\s*\(/;
    const offenders = sourceFiles(ROOT)
      .map(
        (file) =>
          [relative(file), stripComments(readFileSync(file, "utf8"))] as const,
      )
      .filter(([, code]) => consoleCall.test(code))
      .map(([file]) => file);
    // No allow-list: #29's "[billing-clock]" boot line, the last plain-text
    // line, became the `billing_clock.*` events.
    expect(offenders).toEqual([]);
  });

  it("no module writes to the process streams itself — only the logger does", () => {
    const streamWrite = /process\s*\.\s*(?:stdout|stderr)\s*\??\.\s*write/;
    const writers = sourceFiles(ROOT)
      .map(
        (file) =>
          [relative(file), stripComments(readFileSync(file, "utf8"))] as const,
      )
      .filter(([, code]) => streamWrite.test(code))
      .map(([file]) => file);
    expect(writers).toEqual(["src/server/observability/logger.ts"]);
  });

  it("the structured logger's only output is the single stdout write", () => {
    const logger = stripComments(
      readFileSync(join(ROOT, "server/observability/logger.ts"), "utf8"),
    );
    expect(logger.match(/process\.std(?:out|err)\.write/g)).toEqual([
      "process.stdout.write",
    ]);
    expect(logger).not.toMatch(
      /\bfetch\s*\(|\bhttps?:\/\/|\bnet\b|node:dns|node:http/,
    );
  });
});

describe("no telemetry, tracing or analytics vendor", () => {
  it("package.json declares no telemetry, tracing or analytics dependency", () => {
    const pkg = JSON.parse(
      readFileSync(join(process.cwd(), "package.json"), "utf8"),
    ) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const names = Object.keys({
      ...pkg.dependencies,
      ...pkg.devDependencies,
    });
    const vendor =
      /opentelemetry|otel|sentry|bugsnag|rollbar|datadog|newrelic|posthog|mixpanel|amplitude|segment|hotjar|fullstory|heap|intercom|clarity|google-analytics|gtag|jaeger|zipkin|honeycomb|prom-client|prometheus|statsd|launchdarkly|splitio/i;
    expect(names.filter((name) => vendor.test(name))).toEqual([]);
  });

  it("no repository file switches the auth library's own telemetry on", () => {
    // Better Auth 1.7.28 carries a telemetry hook. It stays inert unless an
    // operator BOTH names an endpoint (BETTER_AUTH_TELEMETRY_ENDPOINT) and
    // opts in (BETTER_AUTH_TELEMETRY, or telemetry.enabled in the options);
    // the auth options keep it off (tests/unit/auth-options.test.ts), and
    // that this hook never fires is proven against the real library by
    // tests/integration/observability.test.ts. Nothing the repository ships
    // may do either half.
    const switchOn =
      /BETTER_AUTH_TELEMETRY|telemetry\s*:\s*\{\s*enabled\s*:\s*true/;
    const root = process.cwd();
    const shipped = [
      ...sourceFiles(ROOT),
      ...allFiles(join(root, "scripts")),
      ...readdirSync(root).filter((entry) =>
        /^(Dockerfile|compose.*\.ya?ml|\.env.*|\.sops\.yaml)$/.test(entry),
      ),
    ];
    const textFile =
      /\.(ts|tsx|mjs|cjs|js|json|ya?ml|sh)$|^Dockerfile|^\.env|^\.sops\.yaml$/;
    const offenders = shipped
      .filter((file) => textFile.test(file.replace(/^.*\//, "")))
      .filter((file) => switchOn.test(readFileSync(file, "utf8")));
    expect(offenders.map(relative)).toEqual([]);
  });

  it("src/ contains vendor tag/SDK code in exactly one place — the GTM snippet of the root document", () => {
    const vendorCode =
      /googletagmanager\.com|google-analytics\.com|gtag\s*\(|fbq\s*\(|connect\.facebook\.net|@sentry|sentry\.io|posthog|mixpanel|amplitude\.com|hotjar|clarity\.ms|opentelemetry/i;
    const carriers = sourceFiles(ROOT)
      .map(
        (file) =>
          [relative(file), stripComments(readFileSync(file, "utf8"))] as const,
      )
      .filter(([, code]) => vendorCode.test(code))
      .map(([file]) => file);
    expect(carriers).toEqual(["src/routes/__root.tsx"]);
  });

  it("the GTM snippet is rendered behind the route-aware flag only", () => {
    const root = readFileSync(join(ROOT, "routes/__root.tsx"), "utf8");
    const flag = root.indexOf("{gtmEnabled && (");
    const tag = root.indexOf("googletagmanager.com");
    expect(flag).toBeGreaterThan(-1);
    expect(tag).toBeGreaterThan(flag);
    // Everything between the flag and the tag is the snippet's own JSX; the
    // conditional closes right after it, before the next sibling element.
    const closes = root.indexOf(")}", tag);
    expect(closes).toBeGreaterThan(tag);
    expect(root.slice(closes, closes + 40)).toContain("<HeadContent");
    expect(root).toContain("const { gtmEnabled } = Route.useLoaderData();");
  });
});

describe("analytics boundary (FR-03/FR-42; AC-12/AC-17)", () => {
  const ROUTES = [
    "/",
    "/app",
    "/app/settings",
    "/app/logs",
    "/app/logs/2019-07-15",
    "/app/logs/2019-07-15/print",
    "/app/templates",
    "/sign-in",
    "/sign-up",
    "/forgot-password",
    "/reset-password",
    "/verify-email",
    "/marketing/withdraw",
    "/api/stripe/webhook",
    "/healthz",
    "/readyz",
    "/pricing",
  ];

  const configured = {
    DATABASE_URL: "postgres://app:not-a-real-password@db.invalid/toddlebook",
    AUTH_SECRET: "not-a-real-secret-0123456789abcdef",
    APP_URL: "https://toddlebook.example",
  };

  it("self-host loads GTM on NO route — including `/`", () => {
    const config = parseRuntimeConfig({
      ...configured,
      DEPLOYMENT_MODE: "selfhost",
    });
    expect(config.mode).toEqual({ known: true, value: "selfhost" });
    for (const pathname of ROUTES) {
      expect(gtmEnabledForPath(config, pathname), pathname).toBe(false);
    }
  });

  it("a missing or unknown mode loads GTM on NO route", () => {
    const cases: Array<Record<string, string | undefined>> = [
      { ...configured },
      { ...configured, DEPLOYMENT_MODE: "" },
      { ...configured, DEPLOYMENT_MODE: "onprem" },
      { ...configured, DEPLOYMENT_MODE: "cloud,selfhost" },
    ];
    for (const env of cases) {
      const config = parseRuntimeConfig(env);
      expect(config.mode.known).toBe(false);
      for (const pathname of ROUTES) {
        expect(
          gtmEnabledForPath(config, pathname),
          `${JSON.stringify(env["DEPLOYMENT_MODE"] ?? "(unset)")} ${pathname}`,
        ).toBe(false);
      }
    }
  });

  it("cloud loads GTM on the exact root document and nowhere else", () => {
    for (const CLOUD_APP_ENABLED of [undefined, "false", "true"]) {
      const config = parseRuntimeConfig({
        ...configured,
        DEPLOYMENT_MODE: "cloud",
        ...(CLOUD_APP_ENABLED === undefined ? {} : { CLOUD_APP_ENABLED }),
      });
      const enabled = ROUTES.filter((pathname) =>
        gtmEnabledForPath(config, pathname),
      );
      expect(enabled).toEqual(["/"]);
    }
  });

  it("never enables GTM for a path that merely starts like the root", () => {
    const config = parseRuntimeConfig({
      ...configured,
      DEPLOYMENT_MODE: "cloud",
    });
    for (const pathname of [
      "//evil.example",
      "/app",
      "/api",
      "/apps",
      "/?utm_source=x",
      "https://evil.example/",
    ]) {
      expect(gtmEnabledForPath(config, pathname), pathname).toBe(false);
    }
  });
});

describe("the `/` request path stays free of digital imports (FR-02)", () => {
  const OBSERVABILITY = [
    "server/handlers/request-log-middleware.ts",
    "server/observability/redact.ts",
    "server/observability/events.ts",
    "server/observability/logger.ts",
    "server/observability/request-log.ts",
    "server/observability/signals.ts",
  ];

  it.each(OBSERVABILITY)(
    "%s imports no database, auth, billing, care or marketing module",
    (file) => {
      const specifiers = importSpecifiers(
        readFileSync(join(ROOT, file), "utf8"),
      );
      expect(
        specifiers.filter((specifier) => DIGITAL_IMPORT.test(specifier)),
      ).toEqual([]);
    },
  );

  it("the redactor is a pure leaf: it imports nothing at all", () => {
    expect(
      importSpecifiers(
        readFileSync(join(ROOT, "server/observability/redact.ts"), "utf8"),
      ),
    ).toEqual([]);
  });

  it("the request-logging middleware reaches the server only through the observability modules and h3", () => {
    const specifiers = importSpecifiers(
      readFileSync(
        join(ROOT, "server/handlers/request-log-middleware.ts"),
        "utf8",
      ),
    );
    expect(
      specifiers
        .filter((specifier) => /\.\.\//.test(specifier))
        .every((specifier) => specifier.startsWith("../observability/")),
    ).toBe(true);
  });

  it("care services gained no logging, billing or mode import (ARCH-002 boundary)", () => {
    const careDir = join(ROOT, "server/care");
    for (const entry of readdirSync(careDir)) {
      // The *-fns modules are the boundary composition; the services are not.
      if (!entry.endsWith(".ts") || entry.endsWith("-fns.ts")) {
        continue;
      }
      const specifiers = importSpecifiers(
        readFileSync(join(careDir, entry), "utf8"),
      );
      expect(
        specifiers.filter((specifier) =>
          /\/(billing|observability|runtime-config)$/.test(specifier),
        ),
        entry,
      ).toEqual([]);
    }
  });
});

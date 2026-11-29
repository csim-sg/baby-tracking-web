// Automated production-disallowance guards for the billing clock seam
// (issue #29 — "Accelerated AC-10 evidence plan", production-disallowance
// section). Committed as ordinary unit tests so the existing CI `unit`
// job runs them; no workflow/deployment file is edited or added here.
//
// Guard A: `BILLING_CLOCK_TEST_MODE` / `BILLING_CLOCK_TEST_NOW` must
// never appear in deployment/runtime configuration — `Dockerfile`,
// `compose*.y*ml`, `.sops.yaml` or anything under `.github/**`.
//
// Guard B: `src/server/billing/billing-clock.ts` must not be imported
// outside `src/server/billing/**`, with exactly one allowlisted caller:
// `src/server/handlers/stripe-webhook.ts` (one of the six approved call
// sites; the other five live inside `src/server/billing/**`). Test files
// under `tests/**` are outside the production tree and are not scanned.
//
// Both guards self-validate the scanned set, so they fail loudly (rather
// than silently passing) if the deployment files move or disappear.
import { describe, expect, it } from "vitest";

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, sep } from "node:path";

const FORBIDDEN_VARIABLES = [
  "BILLING_CLOCK_TEST_MODE",
  "BILLING_CLOCK_TEST_NOW",
] as const;

/** Recursively lists files under `root` (relative, POSIX-style). */
function listFilesRecursive(root: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(root)) {
    const path = join(root, entry);
    if (statSync(path).isDirectory()) {
      found.push(...listFilesRecursive(path));
    } else {
      found.push(path.split(sep).join("/"));
    }
  }
  return found;
}

/** Deployment/runtime configuration files the variable guard scans. */
function deploymentConfigFiles(): string[] {
  const rootEntries = readdirSync(".");
  const rootMatches = rootEntries.filter(
    (entry) =>
      /^Dockerfile/.test(entry) ||
      /^compose.*\.ya?ml$/.test(entry) ||
      entry === ".sops.yaml",
  );
  return [...rootMatches, ...listFilesRecursive(".github")].sort();
}

/** Every TypeScript file in the production tree, POSIX-style relative. */
function productionSourceFiles(): string[] {
  return listFilesRecursive("src").filter((file) => /\.tsx?$/.test(file));
}

/** Static import specifiers of a source file (static + dynamic). */
function importSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const patterns = [
    /from\s+["']([^"']+)["']/g,
    /^\s*import\s+["']([^"']+)["']/gm,
    /import\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      specifiers.push(match[1] as string);
    }
  }
  return specifiers;
}

/** True when the specifier names the billing clock module. */
function namesBillingClock(specifier: string): boolean {
  const withoutQuery = specifier.split("?")[0] ?? "";
  const withoutExtension = withoutQuery.replace(/\.js$/, "");
  const segments = withoutExtension.split("/");
  return segments[segments.length - 1] === "billing-clock";
}

describe("billing clock forbidden-configuration guard (#29)", () => {
  it("scans the deployment/runtime configuration set", () => {
    const scanned = deploymentConfigFiles();
    for (const required of [
      "Dockerfile",
      "compose.yaml",
      "compose.prod.yaml",
      ".sops.yaml",
      ".github/workflows/ci.yaml",
      ".github/workflows/deploy.yaml",
    ]) {
      expect(scanned, `missing expected config file: ${required}`).toContain(
        required,
      );
    }
  });

  it("no deployment/workflow config mentions the billing clock test variables", () => {
    const offenders: Array<{ file: string; variable: string }> = [];
    for (const file of deploymentConfigFiles()) {
      const content = readFileSync(file, "utf8");
      for (const variable of FORBIDDEN_VARIABLES) {
        if (content.includes(variable)) {
          offenders.push({ file, variable });
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("billing clock import allowlist (#29)", () => {
  it("only billing modules and the allowlisted webhook handler import the clock", () => {
    const offenders: string[] = [];
    const importers: string[] = [];
    for (const file of productionSourceFiles()) {
      const specs = importSpecifiers(readFileSync(file, "utf8"));
      if (!specs.some(namesBillingClock)) {
        continue;
      }
      importers.push(file);
      const inBillingModule = file.startsWith("src/server/billing/");
      const allowlistedHandler =
        file === "src/server/handlers/stripe-webhook.ts";
      if (!inBillingModule && !allowlistedHandler) {
        offenders.push(file);
      }
    }
    // Self-validation: the six approved call sites live in exactly these
    // three files, so the guard fails loudly if the clock stops being
    // imported where the plan requires it.
    for (const required of [
      "src/server/billing/entitlement.ts",
      "src/server/billing/reconcile.ts",
      "src/server/handlers/stripe-webhook.ts",
    ]) {
      expect(importers, `expected importer missing: ${required}`).toContain(
        required,
      );
    }
    expect(offenders).toEqual([]);
  });
});

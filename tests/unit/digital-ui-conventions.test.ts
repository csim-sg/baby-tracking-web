// Source-level guardrails for the responsive/accessible digital UI
// (issue #32; AC-08, AC-17; FR-04, FR-38, FR-46). The browser-level proof is
// scripts/e2e/responsive-a11y.mjs; these checks are the cheap DB-less guard
// that the conventions it relies on cannot silently regress.
import { describe, expect, it } from "vitest";

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

function collect(directory: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) {
      files.push(...collect(path));
    } else if (path.endsWith(".tsx")) {
      files.push(path);
    }
  }
  return files;
}

// Digital surfaces for #32: authenticated `/app/*` plus the auth lifecycle
// pages. Public marketing pages (SPEC-003: pricing/privacy/terms/support and
// the shared `-public-*` helpers) are not part of this convention — they may
// reuse the free-sheet `control-green` token. The catch-all, document root
// and free sheet stay excluded.
const DIGITAL_FILES = collect(join("src", "routes")).filter(
  (path) =>
    path.startsWith(join("src", "routes", "app")) ||
    path.startsWith(join("src", "routes", "sign-in")) ||
    path.startsWith(join("src", "routes", "sign-up")) ||
    path.startsWith(join("src", "routes", "forgot-password")) ||
    path.startsWith(join("src", "routes", "reset-password")) ||
    path.startsWith(join("src", "routes", "verify-email")) ||
    path === join("src", "routes", "-auth-ui.tsx"),
);

describe("digital UI conventions (issue #32)", () => {
  it("finds the digital route files", () => {
    expect(DIGITAL_FILES.length).toBeGreaterThan(10);
  });

  it("uses the AA-contrast ui-green token, never the sheet's control-green", () => {
    // control-green (#5f805d) is 4.4:1 on white and belongs to `/`.
    const offenders = DIGITAL_FILES.filter((path) =>
      /control-green/.test(readFileSync(path, "utf8")),
    );
    expect(offenders).toEqual([]);
  });

  it("never removes the focus indicator without a replacement", () => {
    const offenders = DIGITAL_FILES.filter((path) => {
      const source = readFileSync(path, "utf8");
      // `focus:outline-none` on a <main tabIndex={-1}> skip-link target is
      // the one allowed use (a programmatic, non-interactive focus target).
      return source
        .split("\n")
        .some(
          (line) =>
            /\boutline-none\b/.test(line) &&
            !/focus:outline-none/.test(line) &&
            !/focus-visible:outline/.test(line),
        );
    });
    expect(offenders).toEqual([]);
  });

  it("loads no client analytics/GTM/Sentry in any digital route", () => {
    const offenders = DIGITAL_FILES.filter((path) =>
      /googletagmanager|gtag\(|dataLayer|@sentry|sentry\.io/i.test(
        readFileSync(path, "utf8"),
      ),
    );
    expect(offenders).toEqual([]);
  });

  it("gives every digital route a page title", () => {
    const routed = DIGITAL_FILES.filter((path) =>
      /createFileRoute\(/.test(readFileSync(path, "utf8")),
    ).filter(
      // The /app layout (route.tsx) only wraps child routes that set titles.
      (path) => !path.endsWith(join("app", "route.tsx")),
    );
    const untitled = routed.filter(
      (path) => !/title:\s*"/.test(readFileSync(path, "utf8")),
    );
    expect(untitled).toEqual([]);
  });

  it("the entry editor keeps the notes/not-medical-advice copy (FR-39)", () => {
    const editor = readFileSync(
      join("src", "routes", "app", "logs", "$date.tsx"),
      "utf8",
    );
    expect(editor).toMatch(/Notes are optional/);
    expect(editor).toMatch(/not\s+medical advice/);
  });

  it("the app shell offers a skip link to the main landmark", () => {
    const shell = readFileSync(
      join("src", "routes", "app", "route.tsx"),
      "utf8",
    );
    expect(shell).toMatch(/href="#main-content"/);
    expect(shell).toMatch(/id="main-content"/);
  });
});

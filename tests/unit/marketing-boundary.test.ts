// Module-boundary guardrails for the marketing slice (issue #53; ADR-003
// §8; ARCH-002 allowed-dependency update). Structural checks over source:
//
// - the `/` render graph imports no marketing module (marketing may never
//   enter the free product's render path);
// - `src/server/care/**` imports no marketing module (care must not depend
//   on marketing; the S4 care aggregate will be imported BY marketing, in
//   S4 only);
// - `src/server/marketing/**` imports no Stripe/billing, no care module,
//   no server-flags/runtime-config render graph, and reads no care free
//   text (S3 has NO care read at all — selection is S4);
// - the digital-gate enumeration is unchanged: `/marketing/**` is NOT a
//   gated digital path (ADR-003 condition 6 — login-free by design);
// - the FR-35 export module never references the marketing tables
//   (condition 3 — consent/suppression stay out of the care export).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function importSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  for (const match of source.matchAll(/from\s+["']([^"']+)["']/g)) {
    specifiers.push(match[1] as string);
  }
  for (const match of source.matchAll(/^\s*import\s+["']([^"']+)["']/gm)) {
    specifiers.push(match[1] as string);
  }
  return specifiers;
}

function tsFilesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...tsFilesUnder(full));
    } else if (entry.endsWith(".ts") || entry.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out;
}

describe("marketing module boundary (issue #53; ADR-003 §8)", () => {
  it("the / render graph imports no marketing module", () => {
    for (const file of [
      join("src", "routes", "index.tsx"),
      join("src", "routes", "__root.tsx"),
    ]) {
      const specifiers = importSpecifiers(readFileSync(file, "utf8"));
      expect(
        specifiers.filter((specifier) => specifier.includes("marketing")),
        `${file} must not import marketing`,
      ).toEqual([]);
    }
  });

  it("care modules import no marketing module", () => {
    for (const file of tsFilesUnder(join("src", "server", "care"))) {
      const specifiers = importSpecifiers(readFileSync(file, "utf8"));
      expect(
        specifiers.filter((specifier) => specifier.includes("marketing")),
        `${file} must not import marketing`,
      ).toEqual([]);
    }
  });

  it("marketing modules import no billing/Stripe, no care, and no render-flag graph", () => {
    for (const file of tsFilesUnder(join("src", "server", "marketing"))) {
      const specifiers = importSpecifiers(readFileSync(file, "utf8"));
      const offending = specifiers.filter((specifier) =>
        /stripe|billing|server\/care|server-flags|runtime-config/.test(
          specifier,
        ),
      );
      expect(offending, `${file} must not import ${offending.join(", ")}`).toEqual(
        [],
      );
    }
  });

  it("marketing modules perform no care free-text read in S3 (no care import at all)", () => {
    // S3 stores consent only; the owner-scoped care aggregate
    // (countRoutineDays) arrives with S4. Until then any care import in the
    // marketing module would be out of scope.
    for (const file of tsFilesUnder(join("src", "server", "marketing"))) {
      const specifiers = importSpecifiers(readFileSync(file, "utf8"));
      expect(
        specifiers.filter((specifier) => specifier.includes("care")),
        `${file} must not import care in S3`,
      ).toEqual([]);
    }
  });

  it("the digital-gate enumeration does not mention /marketing", () => {
    const source = readFileSync(
      join("src", "server", "handlers", "digital-gate-middleware.ts"),
      "utf8",
    );
    expect(source.includes("/marketing")).toBe(false);
  });

  it("the FR-35 export module never references the marketing tables", () => {
    const source = readFileSync(join("src", "server", "care", "export.ts"), "utf8");
    expect(source.includes("marketing_consent_event")).toBe(false);
    expect(source.includes("marketing_suppression")).toBe(false);
  });
});

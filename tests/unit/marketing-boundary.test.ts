// Module-boundary guardrails for the marketing slice (issues #53/#61;
// ADR-003 §5/§8; ARCH-002 allowed-dependency update). Structural checks
// over source:
//
// - the `/` render graph imports no marketing module (marketing may never
//   enter the free product's render path);
// - `src/server/care/**` imports no marketing module (care must not depend
//   on marketing; the S4 care aggregate is imported BY marketing, in S4
//   only);
// - `src/server/marketing/**` imports no Stripe/billing, no render-flag
//   graph, and — among care modules — ONLY the narrow routine-days
//   aggregate (S4, issue #61; ADR-003 §8);
// - the care aggregate itself reads only `item_label` + `log_date`: its
//   source never references the free-text columns (query-audit behavior
//   evidence lives in tests/integration/marketing-selection.test.ts);
// - the digital-gate enumeration is unchanged: `/marketing/**` is NOT a
//   gated digital path (ADR-003 condition 6 — login-free by design);
// - the FR-35 export module never references the marketing tables
//   (condition 3 — consent/suppression stay out of the care export);
// - the settings server function maps the internal suggestion match
//   through `toSuggestionPayload`: the internal matched-rule id never
//   crosses the client boundary (reviewer pass 1 on PR #70; FR-13a's
//   rule match is a boolean signal, ADR-003 §5/§6 payload keys are
//   exactly {category, sample} — runtime proof in
//   tests/unit/marketing-suggestion-copy.test.ts).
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

  it("marketing modules import no billing/Stripe and no render-flag graph", () => {
    for (const file of tsFilesUnder(join("src", "server", "marketing"))) {
      const specifiers = importSpecifiers(readFileSync(file, "utf8"));
      const offending = specifiers.filter((specifier) =>
        /stripe|billing|server-flags|runtime-config/.test(specifier),
      );
      expect(
        offending,
        `${file} must not import ${offending.join(", ")}`,
      ).toEqual([]);
    }
  });

  it("marketing imports only the narrow routine-days care aggregate (S4)", () => {
    // S4 (issue #61) adds the owner-scoped care aggregate. The ONLY care
    // module `src/server/marketing` may import is the routine-days
    // aggregate (ADR-003 §8); every other care import stays out of bounds.
    for (const file of tsFilesUnder(join("src", "server", "marketing"))) {
      const specifiers = importSpecifiers(readFileSync(file, "utf8"));
      const careImports = specifiers.filter((specifier) =>
        specifier.includes("care"),
      );
      expect(
        careImports.filter((specifier) => !specifier.includes("routine-days")),
        `${file} may import only the routine-days aggregate from care`,
      ).toEqual([]);
    }
  });

  it("the routine-days aggregate reads only item_label and log_date (no free text)", () => {
    // Structural query audit: the aggregate's source never references the
    // free-text columns (or any other care column) — the executed-SQL
    // audit in tests/integration/marketing-selection.test.ts proves the
    // runtime behavior against a real database.
    const source = readFileSync(
      join("src", "server", "care", "routine-days.ts"),
      "utf8",
    );
    for (const column of ["note", "value", "nickname"]) {
      expect(
        source.includes(column),
        `the care aggregate must not reference "${column}"`,
      ).toBe(false);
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
    const source = readFileSync(
      join("src", "server", "care", "export.ts"),
      "utf8",
    );
    expect(source.includes("marketing_consent_event")).toBe(false);
    expect(source.includes("marketing_suppression")).toBe(false);
  });

  it("getMarketingSettings maps the internal match through toSuggestionPayload (rule id never reaches the client)", () => {
    // The selection result is INTERNAL (it carries the matched rule id
    // for rule-order coverage). The server-function boundary must apply
    // the stripping mapper — a structural guard, because RuleMatch is
    // structurally assignable to the payload type. Exact payload keys
    // are proven in tests/unit/marketing-suggestion-copy.test.ts.
    const source = readFileSync(
      join("src", "server", "marketing", "settings-fns.ts"),
      "utf8",
    );
    expect(source.includes("toSuggestionPayload(match)")).toBe(true);
    // The raw internal match is never assigned into the client view
    // directly (neither shorthand nor property pass-through).
    expect(/\bsuggestion\s*,/.test(source)).toBe(false);
    expect(/suggestion:\s*match\s*,/.test(source)).toBe(false);
  });
});

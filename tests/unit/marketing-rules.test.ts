// Unit tests for MARKETING_RULE_SET_V1 and the pure evaluation (SPEC-003
// S4, issue #61; FR-13/FR-13a; ADR-003 §5). DB-less: covers the rule-set
// shape (five founder-approved rules, order, freeze), normalization
// (trim + lowercase ONLY), the distinct-day threshold boundary, rule
// order (first match wins, at most one suggestion), and the negative
// space (unlisted/medical/poop/renamed labels and unnormalized keys
// never match; empty/failed counts produce no suggestion).
import { describe, expect, it } from "vitest";

import {
  evaluateRuleSet,
  MARKETING_RULE_SET_V1,
  normalizeItemLabel,
  RULE_WINDOW_DAYS,
  ruleWindow,
  type MarketingRule,
} from "../../src/server/marketing/rules";

function counts(entries: Record<string, number>): Map<string, number> {
  return new Map(Object.entries(entries));
}

describe("MARKETING_RULE_SET_V1 (FR-13a rule set)", () => {
  it("is the five founder-approved rules in R1→R5 order", () => {
    expect(MARKETING_RULE_SET_V1.map((rule) => rule.ruleId)).toEqual([
      "R1",
      "R2",
      "R3",
      "R4",
      "R5",
    ]);
    expect(MARKETING_RULE_SET_V1.map((rule) => rule.label)).toEqual([
      "diaper",
      "formula",
      "breastfeeding",
      "food",
      "sleep",
    ]);
  });

  it("carries the approved thresholds, categories and generic samples", () => {
    const expected: Array<[string, string, string]> = [
      ["Diapering accessories", "A washable changing mat", "diaper"],
      ["Feeding accessories", "A bottle drying rack", "formula"],
      ["Feeding accessories", "A nursing pillow", "breastfeeding"],
      ["Feeding accessories", "A silicone suction plate", "food"],
      ["Sleep-environment accessories", "A cot sheet set", "sleep"],
    ];
    MARKETING_RULE_SET_V1.forEach((rule, index) => {
      const [category, sample, label] = expected[index] as [
        string,
        string,
        string,
      ];
      expect(rule.minDistinctDays).toBe(3);
      expect(rule.category).toBe(category);
      expect(rule.sample).toBe(sample);
      expect(rule.label).toBe(label);
    });
  });

  it("is deeply frozen — a code constant nothing can mutate at runtime", () => {
    expect(Object.isFrozen(MARKETING_RULE_SET_V1)).toBe(true);
    for (const rule of MARKETING_RULE_SET_V1) {
      expect(Object.isFrozen(rule)).toBe(true);
    }
    expect(() => {
      (MARKETING_RULE_SET_V1 as unknown as MarketingRule[]).push({
        ruleId: "R5",
        label: "x",
        minDistinctDays: 3,
        category: "x",
        sample: "x",
      });
    }).toThrow();
  });
});

describe("normalizeItemLabel (FR-13a exact normalized match)", () => {
  it("trims and lower-cases — and does nothing else", () => {
    expect(normalizeItemLabel("Diaper")).toBe("diaper");
    expect(normalizeItemLabel("  FORMULA ")).toBe("formula");
    expect(normalizeItemLabel("Breastfeeding")).toBe("breastfeeding");
    expect(normalizeItemLabel("\tFood\n")).toBe("food");
    expect(normalizeItemLabel("SLEEP")).toBe("sleep");
  });

  it("keeps non-allowlisted words unmatchable (no stemming or fuzz)", () => {
    expect(normalizeItemLabel("Nappy")).toBe("nappy");
    expect(normalizeItemLabel("diapers")).toBe("diapers");
    expect(normalizeItemLabel("diaper changing")).toBe("diaper changing");
  });
});

describe("ruleWindow (trailing 14-day window)", () => {
  it("is inclusive on both ends and covers exactly 14 calendar dates", () => {
    const { from, to } = ruleWindow(new Date("2026-12-02T10:30:00Z"));
    expect(to).toBe("2026-12-02");
    expect(from).toBe("2026-11-19");
    expect(RULE_WINDOW_DAYS).toBe(14);
  });

  it("moves day by day with UTC calendar dates", () => {
    expect(ruleWindow(new Date("2026-03-01T00:00:00Z")).from).toBe(
      "2026-02-16",
    );
  });
});

describe("evaluateRuleSet (threshold, order, at most one)", () => {
  it("matches at exactly three distinct days and not below", () => {
    expect(evaluateRuleSet(counts({ diaper: 2 }))).toBeNull();
    expect(evaluateRuleSet(counts({ diaper: 3 }))).toEqual({
      ruleId: "R1",
      category: "Diapering accessories",
      sample: "A washable changing mat",
    });
    expect(evaluateRuleSet(counts({ diaper: 20 }))).toMatchObject({
      ruleId: "R1",
    });
  });

  it("evaluates in rule order and returns AT MOST ONE suggestion", () => {
    // Everything satisfied: R1 wins, never a list.
    const all = counts({
      diaper: 5,
      formula: 5,
      breastfeeding: 5,
      food: 5,
      sleep: 5,
    });
    expect(evaluateRuleSet(all)).toMatchObject({ ruleId: "R1" });
    // R3 and R4 satisfied: the earlier rule (R3) wins.
    expect(
      evaluateRuleSet(counts({ food: 4, breastfeeding: 3 })),
    ).toMatchObject({ ruleId: "R3" });
    // Only a later rule satisfied: it is returned alone.
    expect(evaluateRuleSet(counts({ sleep: 3 }))).toMatchObject({
      ruleId: "R5",
    });
  });

  it("ignores unlisted, medical, poop and renamed labels entirely", () => {
    expect(evaluateRuleSet(counts({ poop: 100 }))).toBeNull();
    expect(
      evaluateRuleSet(counts({ medicine: 30, temperature: 30 })),
    ).toBeNull();
    expect(evaluateRuleSet(counts({ rash: 30, fever: 30 }))).toBeNull();
    expect(
      evaluateRuleSet(counts({ nappy: 30, "diaper changing": 30 })),
    ).toBeNull();
    expect(evaluateRuleSet(counts({}))).toBeNull();
  });

  it("requires EXACT normalized count keys (unnormalized variants never match)", () => {
    // The aggregate normalizes in SQL; a key that skips that step is not a
    // rule label and must never match (defense against normalization drift).
    expect(evaluateRuleSet(counts({ Diaper: 9 }))).toBeNull();
    expect(evaluateRuleSet(counts({ " diaper ": 9 }))).toBeNull();
  });

  it("accepts any ReadonlyMap and tolerates non-numeric entries", () => {
    expect(evaluateRuleSet(counts({ diaper: 3, formula: 1 }))).toMatchObject({
      ruleId: "R1",
    });
    // A NaN count is not ≥ threshold: no match, no crash.
    expect(evaluateRuleSet(counts({ diaper: Number.NaN }))).toBeNull();
  });

  it("the default set is the shipped constant; overrides stay local to tests", () => {
    const custom: MarketingRule[] = [
      {
        ruleId: "R1",
        label: "custom",
        minDistinctDays: 1,
        category: "c",
        sample: "s",
      },
    ];
    expect(evaluateRuleSet(counts({ custom: 1 }), custom)).toMatchObject({
      ruleId: "R1",
    });
    expect(evaluateRuleSet(counts({ diaper: 9 }), custom)).toBeNull();
  });
});

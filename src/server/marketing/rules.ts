/**
 * `MARKETING_RULE_SET_V1` — the founder-approved FR-13a allowlist
 * (SPEC-003 S4, issue #61; founder approval 29 Nov 2026; ADR-003 §5).
 *
 * Contract (binding):
 * - A CODE CONSTANT, not a database table and not an admin-editable
 *   surface (SPEC-003 "Rule set"). Any change requires review and a
 *   version bump (V1 → V2); nothing mutates this set at runtime (deeply
 *   frozen below).
 * - A rule matches only when the trimmed, lower-cased `item_label`
 *   EXACTLY equals the rule's input AND it appears on at least
 *   `minDistinctDays` DISTINCT `log_date` dates in the trailing 14-day
 *   window. There is no fuzzy, substring, regex, embedding or free-text
 *   matching; unlisted input never matches (fail closed).
 * - Medical inputs (`medicine`, `temperature`, symptom/illness labels),
 *   `poop` (conservative founder-approved initial exclusion) and every
 *   renamed/custom label are excluded BY CONSTRUCTION: they are not in
 *   this list, and `evaluateRuleSet` ignores unknown count keys.
 * - At most ONE suggestion per evaluation, in rule order (R1 → R5).
 * - The suggestion payload carries the generic category and sample ONLY —
 *   never the matched care label, a count, a child id, a timestamp or any
 *   account identifier (ADR-003 §5/§6). The internal matched-rule id is
 *   stripped at the server-function/client boundary (`toSuggestionPayload`);
 *   FR-13a's rule match is a boolean signal, not a client-visible field.
 */

export type MarketingRule = {
  readonly ruleId: "R1" | "R2" | "R3" | "R4" | "R5";
  /** The exact normalized (`trim().toLowerCase()`) input label. */
  readonly label: string;
  /** Minimum number of DISTINCT `log_date` dates in the window. */
  readonly minDistinctDays: number;
  /** Generic product category shown on the card (no brand, no claim). */
  readonly category: string;
  /** Generic sample shown on the card (no brand, no claim). */
  readonly sample: string;
};

/**
 * The five FR-13a rules, in the founder-approved evaluation order.
 * Categories/samples are verbatim from SPEC-003 FR-13a.
 */
export const MARKETING_RULE_SET_V1: readonly MarketingRule[] = Object.freeze([
  Object.freeze({
    ruleId: "R1",
    label: "diaper",
    minDistinctDays: 3,
    category: "Diapering accessories",
    sample: "A washable changing mat",
  }),
  Object.freeze({
    ruleId: "R2",
    label: "formula",
    minDistinctDays: 3,
    category: "Feeding accessories",
    sample: "A bottle drying rack",
  }),
  Object.freeze({
    ruleId: "R3",
    label: "breastfeeding",
    minDistinctDays: 3,
    category: "Feeding accessories",
    sample: "A nursing pillow",
  }),
  Object.freeze({
    ruleId: "R4",
    label: "food",
    minDistinctDays: 3,
    category: "Feeding accessories",
    sample: "A silicone suction plate",
  }),
  Object.freeze({
    ruleId: "R5",
    label: "sleep",
    minDistinctDays: 3,
    category: "Sleep-environment accessories",
    sample: "A cot sheet set",
  }),
]);

/** The trailing evaluation window: 14 calendar dates, inclusive both ends. */
export const RULE_WINDOW_DAYS = 14;

/** `trim().toLowerCase()` — the ONLY normalization FR-13a permits. */
export function normalizeItemLabel(raw: string): string {
  return raw.trim().toLowerCase();
}

/** The at-most-one suggestion payload: generic metadata only. */
export type Suggestion = {
  readonly category: string;
  readonly sample: string;
};

/**
 * INTERNAL evaluator result: the payload plus the matched rule id. The
 * rule id exists only so the pure evaluator's R1→R5 order can be tested
 * (and for selection diagnostics); it is part of the internal boolean
 * rule-match signal (SPEC-003 FR-13a) and must NEVER cross the
 * server-function/client boundary — map through `toSuggestionPayload`.
 */
export type RuleMatch = Suggestion & { readonly ruleId: string };

/**
 * The ONLY internal→client mapping (ADR-003 §5/§6): strips the internal
 * rule id so the response/card payload carries exactly `{category,
 * sample}` — never the matched care label, a count, a child id, a
 * timestamp or any account identifier.
 */
export function toSuggestionPayload(match: RuleMatch): Suggestion {
  return { category: match.category, sample: match.sample };
}

/**
 * Inclusive `[from, to]` `YYYY-MM-DD` bounds for the trailing 14-day
 * window ending at `now` (UTC calendar dates — deterministic and
 * testable; `log_date` is a plain calendar date column). Pure function.
 */
export function ruleWindow(now: Date): { from: string; to: string } {
  const dayMs = 24 * 60 * 60 * 1000;
  const toUtc = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  const fromUtc = toUtc - (RULE_WINDOW_DAYS - 1) * dayMs;
  return {
    from: new Date(fromUtc).toISOString().slice(0, 10),
    to: new Date(toUtc).toISOString().slice(0, 10),
  };
}

/**
 * Pure evaluation over per-label distinct-day counts. Count keys must
 * already be normalized (the care aggregate normalizes in SQL); a key
 * that is not exactly a rule label — an unnormalized variant or an
 * unlisted label — is ignored. Returns the FIRST rule (set order) whose
 * threshold is met, or null: at most one suggestion, R1 → R5. The
 * returned match is INTERNAL (it carries the matched rule id); client-
 * facing code maps it through `toSuggestionPayload`.
 */
export function evaluateRuleSet(
  dayCounts: ReadonlyMap<string, number>,
  rules: readonly MarketingRule[] = MARKETING_RULE_SET_V1,
): RuleMatch | null {
  for (const rule of rules) {
    const days = dayCounts.get(rule.label);
    if (days !== undefined && days >= rule.minDistinctDays) {
      return {
        ruleId: rule.ruleId,
        category: rule.category,
        sample: rule.sample,
      };
    }
  }
  return null;
}

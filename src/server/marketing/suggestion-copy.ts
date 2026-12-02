/**
 * Suggestion-card copy (SPEC-003 S4, issue #61; FR-15; ADR-003 §6).
 *
 * TEXT STATUS: implementation draft. S6 qualified legal/privacy review
 * owns the final wording (issue #58) and is an ACTIVATION gate; while
 * `MARKETING_ENABLED` is absent/false the card is never rendered and this
 * text reaches no user.
 *
 * Copy rules (FR-15; guarded by tests/unit/marketing-suggestion-copy.ts):
 * - Informational and non-clinical ONLY: no diagnosis, no interpretation
 *   of care records, no clinical recommendation, no safety/suitability or
 *   medical claim about any product.
 * - Generic category and sample only — no brand, no vendor name, no URL,
 *   no sponsorship or paid-placement wording (none is approved; AC-10).
 * - No care data, child nickname, routine count or account identifier.
 * - The only clinical-adjacent word is the NEGATED disclosure "not care
 *   or medical advice"; the copy-review test enforces exactly that.
 */

export const SUGGESTION_CARD_TITLE = "Optional product idea";

export const SUGGESTION_CARD_DISCLAIMER =
  "A general idea only — not care or medical advice, and no claim about " +
  "any product. Suggestions stop when you withdraw consent on this page.";

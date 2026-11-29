/**
 * Consent text and the active text-version constant (SPEC-003 S3, issue #53;
 * ADR-003 acceptance condition 5).
 *
 * The ACTIVE consent-text version is a CODE CONSTANT, bumped only with
 * review (S6/legal). A grant whose recorded `text_version` differs from
 * `MARKETING_CONSENT_TEXT_VERSION` is not consent and fails closed.
 *
 * TEXT STATUS: the wording below is the implementation draft. S6 qualified
 * legal/privacy review owns the FINAL text (issue #58) and is an ACTIVATION
 * gate: while `MARKETING_ENABLED` is absent/false this section is never
 * rendered and no unreviewed text is presented to any user. The claims here
 * are bounded to the S3/S4 data flow (exact allowlisted routine labels +
 * log dates, internal-only processing, no vendor data transfer) and make no
 * compliance, processor or legal-basis statement.
 */

export const MARKETING_CONSENT_TEXT_VERSION = "2026-11-29.s3-draft.1";

export const MARKETING_CONSENT_TEXT = [
  "You can allow Toddlebook to occasionally show you optional, generic",
  "product suggestions based on simple care routines you already log —",
  "for example diaper changes, formula feeds, breastfeeding, meals or",
  "sleep. Only exact routine labels and their log dates are used, and the",
  "matching happens inside Toddlebook. Notes, free-text details, medical",
  "entries and your child's nickname are never used. Product sellers never",
  "receive your data, your account information or anything about your",
  "child. Suggestions are optional: saying no changes nothing about your",
  "logging, you can withdraw at any time from this page, and your separate",
  "analytics choice is not affected.",
].join(" ");

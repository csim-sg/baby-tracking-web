-- Subscription-mirror access-end timestamp (issue #29; ADR-002 §6
-- "Access-end timestamp"; FR-33/FR-36; AC-10/AC-14).
--
-- ADR-002: the mirror carries the timestamp at which subscription access
-- ended because the Stripe status alone does not preserve WHEN access
-- ended. The locked/non-paying two-month retention window (#31) is
-- computed from this column and must be testable with a controlled clock.
--
-- Semantics enforced by src/server/billing/:
-- - set ONCE per transition to locked/non-paying (guarded
--   `WHERE access_end_at IS NULL`), on any path that observes the locked
--   state (webhook snapshot apply or local access evaluation);
-- - cleared when the mirror returns to an access-granting state
--   (active/trialing within period, past_due within grace, incomplete
--   onboarding);
-- - NEVER interpreted as a read-only state: a set timestamp means the
--   account is locked/non-paying (no sign-in, no data access) and the
--   value exists only so #31 can compute the retention window.
--
-- Conventions preserved from 0001/0002: idempotent (IF NOT EXISTS),
-- forward-only, transactional as a whole (scripts/migrate.mjs wraps the
-- file in one transaction), no seed rows, no migration-state bookkeeping.
-- ADDITIVE ONLY: no existing column or constraint is rewritten.

ALTER TABLE "subscription"
  ADD COLUMN IF NOT EXISTS "access_end_at" timestamptz;

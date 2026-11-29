-- Marketing consent foundation (SPEC-003 S3, issue #53; ADR-003 §2/§4/§9).
--
-- Two tables, exactly as ADR-003 specifies:
-- - `marketing_consent_event`: append-only consent events. There is
--   deliberately NO mutable consent-state table: the latest event per
--   (user_id, purpose) is authoritative, and a grant whose recorded
--   `text_version` differs from the active code constant is not consent.
-- - `marketing_suppression`: minimal durable suppression keyed by a hashed
--   subject (HKDF-derived HMAC-SHA-256 of the normalized email — the raw
--   email is never stored). It has NO foreign key to `user`, so a
--   suppression survives account purge by design (ADR-003 §4); the
--   lifecycle around it is S5 (#62).
--
-- ADR-003 acceptance conditions honored here:
-- - Additive and idempotent (IF NOT EXISTS), forward-only; no existing
--   table is altered. Applied by the operator via `npm run migrate` — the
--   deploy workflow never migrates, and no code path queries these tables
--   while `MARKETING_ENABLED` is absent/false (S3 keeps the flag false).
-- - NOT added to `REQUIRED_SCHEMA_TABLES` (condition 1): readiness gates
--   auth, care logging and billing; these optional tables must never be
--   able to disable the digital surface.
-- - Consent/suppression rows are excluded from the FR-35 care-data export
--   (condition 3); the export keeps its explicit care column allowlists.
-- - Consent events cascade on user deletion (§2); suppression rows
--   intentionally do not (§4).
--
-- `token_jti` is unique when present: a UNIQUE constraint over a nullable
-- column admits multiple NULLs, so grants (no token) coexist with the
-- single-use withdrawal/unsubscribe token semantics (§7) without a token
-- table. A concurrent duplicate withdrawal is rejected by this constraint
-- without changing the outcome (§2).
--
-- Conventions preserved from 0001/0002: idempotent (IF NOT EXISTS),
-- forward-only, transactional as a whole (scripts/migrate.mjs wraps the
-- file in one transaction), no seed rows, no migration-state bookkeeping.

CREATE TABLE IF NOT EXISTS "marketing_consent_event" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "user_id" text NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "purpose" text NOT NULL CHECK ("purpose" IN ('marketing_data', 'marketing_email')),
  "action" text NOT NULL CHECK ("action" IN ('granted', 'withdrawn')),
  -- The displayed consent-text version at event time. The ACTIVE version is
  -- a code constant (src/server/marketing/consent-text.ts), bumped only with
  -- review; a stored grant under any other version is not consent.
  "text_version" text NOT NULL,
  "source" text NOT NULL CHECK ("source" IN ('account_settings', 'email_link')),
  "occurred_at" timestamptz NOT NULL DEFAULT now(),
  "token_jti" uuid UNIQUE
);

-- Latest-event reads for (user_id, purpose): ordered latest-first (ADR-003 §2).
CREATE INDEX IF NOT EXISTS "marketing_consent_event_user_purpose_idx"
  ON "marketing_consent_event" ("user_id", "purpose", "occurred_at" DESC, "id" DESC);

CREATE TABLE IF NOT EXISTS "marketing_suppression" (
  -- HMAC-SHA-256 (HKDF-derived key) of the normalized email, hex. Stable
  -- across deployments, never reversible; the raw email is never stored.
  "subject_hash" text PRIMARY KEY,
  "reason" text NOT NULL CHECK ("reason" IN ('unsubscribe', 'withdrawal', 'complaint')),
  "source" text NOT NULL CHECK ("source" IN ('email_link', 'account_settings', 'operator')),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

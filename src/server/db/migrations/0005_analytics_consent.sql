-- Analytics consent (issue #63). Separate from marketing consent.
--
-- One row per account. No row means not granted: analytics stays off until
-- an explicit opt-in. Withdrawal updates the same row; it never blocks
-- sign-in, logging, settings, export, or print.
--
-- Cloud-only product data. The table exists in both modes so they share one
-- schema; self-host never reads or writes it for a tag (there is no GTM
-- there). NOT added to REQUIRED_SCHEMA_TABLES: a missing table fails the
-- analytics gate closed and must not take the digital surface down.
-- Excluded from the care-data export — that serializer keeps its explicit
-- column allowlists and never queries this table.
--
-- Cascades with the owner (`user.id`). Idempotent, forward-only, no seed
-- rows. scripts/migrate.mjs wraps the file in one transaction.

CREATE TABLE IF NOT EXISTS "analytics_consent" (
  "user_id" text PRIMARY KEY REFERENCES "user" ("id") ON DELETE CASCADE,
  "granted" boolean NOT NULL,
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

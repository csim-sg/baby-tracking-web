/**
 * Append-only marketing consent events (SPEC-003 S3, issue #53; ADR-003 §2).
 *
 * Contract (ADR-003, binding):
 * - Events only — there is NO mutable consent-state table. The latest event
 *   per (user_id, purpose) is authoritative (ordered `occurred_at DESC,
 *   id DESC`; the id breaks same-timestamp ties deterministically).
 * - A grant whose recorded `text_version` differs from the ACTIVE code
 *   constant is NOT consent (`stale_version` fails closed).
 * - Every store failure resolves to `unavailable` ("no consent") — the
 *   marketing surface fails closed and the digital surface is unaffected
 *   (acceptance condition 1). Missing tables (operator has not run
 *   `npm run migrate` yet) surface as `unavailable`, never as an error page.
 * - Withdrawal events carry the unique `token_jti`; re-inserting the same
 *   jti is a no-op (`ON CONFLICT DO NOTHING`), so token replay cannot
 *   re-withdraw and a concurrent duplicate cannot change the outcome.
 *   The single-use guarantee lives in the unique constraint — no token
 *   table exists.
 *
 * S3 boundary: this module owns consent events ONLY — no care reads, no
 * selection, no suppression lifecycle (S4/S5). It queries the two marketing
 * tables and nothing else; it must never import `src/server/care` or
 * billing. Raw parameterized SQL through the shared pool (the rate-limit
 * precedent): the committed migration SQL is the schema of record for these
 * tables, and no Drizzle mirror exists (none is needed until a later slice
 * wants typed queries).
 */

import type { MarketingEnv } from "./flags";
import { marketingEnabled } from "./flags";

export type MarketingPurpose = "marketing_data" | "marketing_email";

export type ConsentAction = "granted" | "withdrawn";

export type ConsentEventSource = "account_settings" | "email_link";

export type ConsentEventRow = {
  action: ConsentAction;
  textVersion: string;
  occurredAt: Date;
  tokenJti: string | null;
};

/**
 * Derived consent state for one (user, purpose). `stale_version` and
 * `unavailable` both mean "no consent" to every consumer — the kinds exist
 * so the settings UI can explain honestly without ever processing on a
 * stale or unknown basis.
 */
export type ConsentState =
  | { kind: "none" }
  | { kind: "granted" }
  | { kind: "withdrawn" }
  | { kind: "stale_version" }
  | { kind: "unavailable" };

/** Executor surface (satisfied by a pg Pool/PoolClient). */
export type MarketingExecutor = {
  query(
    sql: string,
    values?: unknown[],
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
};

/** Pure derivation over events already ordered LATEST-FIRST. */
export function deriveConsentState(
  latestFirstEvents: ConsentEventRow[],
  activeTextVersion: string,
): Exclude<ConsentState, "unavailable"> {
  const latest = latestFirstEvents[0];
  if (!latest) {
    return { kind: "none" };
  }
  if (latest.action === "withdrawn") {
    return { kind: "withdrawn" };
  }
  // Latest event is a grant: valid consent only under the active text.
  // A stale version is never silently upgraded — re-consent is required.
  return latest.textVersion === activeTextVersion
    ? { kind: "granted" }
    : { kind: "stale_version" };
}

/**
 * Inserts one consent event. With `tokenJti` set, a duplicate insert is a
 * NO-OP (unique constraint + ON CONFLICT DO NOTHING) and the result reports
 * `inserted: false` — the replay-safe withdrawal primitive. Grants pass no
 * jti (null; the unique constraint admits many nulls).
 */
export async function recordConsentEvent(
  executor: MarketingExecutor,
  input: {
    userId: string;
    purpose: MarketingPurpose;
    action: ConsentAction;
    textVersion: string;
    source: ConsentEventSource;
    tokenJti?: string | null;
  },
): Promise<{ inserted: boolean }> {
  const result = await executor.query(
    `INSERT INTO "marketing_consent_event"
       ("user_id", "purpose", "action", "text_version", "source", "token_jti")
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT ("token_jti") DO NOTHING
     RETURNING "id"`,
    [
      input.userId,
      input.purpose,
      input.action,
      input.textVersion,
      input.source,
      input.tokenJti ?? null,
    ],
  );
  return { inserted: result.rows.length > 0 };
}

/**
 * The latest events for (userId, purpose), LATEST-FIRST (bounded read: the
 * pure derivation only needs the newest row, but a small limit keeps room
 * for future audit reads without an unbounded scan).
 */
export async function latestConsentEvents(
  executor: MarketingExecutor,
  userId: string,
  purpose: MarketingPurpose,
  limit = 1,
): Promise<ConsentEventRow[]> {
  const result = await executor.query(
    `SELECT "action", "text_version", "occurred_at", "token_jti"
       FROM "marketing_consent_event"
      WHERE "user_id" = $1 AND "purpose" = $2
      ORDER BY "occurred_at" DESC, "id" DESC
      LIMIT $3`,
    [userId, purpose, limit],
  );
  return result.rows.map((row) => ({
    action: row.action === "withdrawn" ? "withdrawn" : "granted",
    textVersion: String(row.text_version ?? ""),
    occurredAt:
      row.occurred_at instanceof Date
        ? row.occurred_at
        : new Date(String(row.occurred_at)),
    tokenJti:
      row.token_jti === null || row.token_jti === undefined
        ? null
        : String(row.token_jti),
  }));
}

/**
 * Consent state with the store failure folded into `unavailable` (fail
 * closed — callers must treat every non-`granted` kind as "no consent").
 */
export async function consentStateForUser(
  executor: MarketingExecutor,
  userId: string,
  purpose: MarketingPurpose,
  activeTextVersion: string,
): Promise<ConsentState> {
  try {
    const events = await latestConsentEvents(executor, userId, purpose);
    return deriveConsentState(events, activeTextVersion);
  } catch {
    // Store unavailable (missing migration, database down): no consent.
    return { kind: "unavailable" };
  }
}

/**
 * The fail-closed flag check every consent-writing path runs FIRST: while
 * `MARKETING_ENABLED` is absent/false (or the mode is not cloud), consent
 * functions return a non-committal no-op and never touch the database
 * (ADR-003 acceptance condition 2).
 */
export function consentWritesAllowed(env: MarketingEnv = process.env): boolean {
  return marketingEnabled(env);
}

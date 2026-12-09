/**
 * Local transactional hard-delete service for an account (issue #31; FR-10,
 * FR-36, FR-37; TR-08; AC-14; ADR-002 §1 control 3 & §6; ARCH-002
 * `src/server/care` local-deletion service).
 *
 * One hard-delete path shared by BOTH deletion flows:
 * - user-initiated immediate account deletion (orchestrated at the auth/route
 *   boundary after re-authentication and, in cloud mode, Stripe cancellation);
 * - the cloud locked/non-paying two-month retention purge (orchestrated by
 *   `src/server/billing/retention-purge.ts` after checking eligibility and,
 *   for non-terminal subscriptions, Stripe cancellation).
 *
 * Boundary discipline (ARCH-002 / ADR-002 §5):
 * - Imports NO Stripe, NO billing state, NO deployment mode, and NO marketing
 *   module.
 * - Uses explicit `.ts` relative extensions so Node `--experimental-strip-types`
 *   can load it directly from the one-shot maintenance CLI.
 * - Never logs emails, child data, tokens, or row contents (FR-38).
 *
 * Atomicity and lock order (TR-08 / ADR-002 §1 control 3):
 * Runs in ONE PostgreSQL transaction (`BEGIN` … `COMMIT`):
 *   1. Optional caller guard (`beforeDelete`) — the FIRST thing the
 *      transaction does, before any local row is locked or deleted, so it
 *      establishes the lock order for every caller. Both cloud deletion paths
 *      use it to lock the owner's subscription mirror row `FOR UPDATE`,
 *      re-read it, and cancel the non-terminal Stripe subscription the LOCKED
 *      row names (ARCH-002 §6: Stripe is canceled before any local row is
 *      deleted). A `false` verdict rolls the transaction back with no local
 *      change.
 *   2. Lock and read the `"user"` row (`FOR UPDATE`) — always AFTER the guard
 *      and never before it, so no caller can take these locks in the opposite
 *      order. Missing user is an idempotent no-op (`not_found`).
 *   3. Delete `"verification"` tokens owned by this user (`value = userId`
 *      for password reset / account tokens, or `identifier = email`) — the
 *      library-owned `"verification"` table has no FK to `"user"`.
 *   4. Explicitly delete every `"session"` row for the user inside the
 *      transaction (ADR-002 §1 control 3).
 *   5. Hard-delete `"user"`, cascading `"account"`, `"child_profile"`,
 *      `"sheet_template"`, `"day_log"`, `"care_entry"`, `"subscription"`,
 *      `"marketing_consent_event"`, and `"analytics_consent"` in the same
 *      transaction.
 *      `"marketing_suppression"` (no user FK, ADR-003 §4) and global
 *      `"stripe_event"` idempotency records intentionally survive.
 *
 * Any failure rolls the entire transaction back so no partial owner data can
 * remain.
 */

import type { Pool, PoolClient } from "pg";
// Explicit .ts extension: loaded directly under Node's --experimental-strip-types
// from scripts/purge-locked-accounts.mjs (mirrors auth-migration-config.ts).
import { getDatabasePool } from "../db/pool.ts";

export type HardDeleteAccountOptions = {
  /** Optional database pool override (used by the maintenance CLI and tests). */
  pool?: Pool;
  /**
   * Optional transactional guard: the first statement group of the deletion
   * transaction. Callers lock the rows the deletion depends on here — before
   * this function takes the `"user"` row lock — and may perform the bounded
   * work that must precede deletion. Returning `false` rolls back cleanly
   * with no local change and aborts with `precondition_failed`.
   */
  beforeDelete?: (client: PoolClient) => Promise<boolean>;
};

export type HardDeleteAccountResult =
  | { deleted: true }
  | { deleted: false; reason: "not_found" | "precondition_failed" };

/**
 * Atomically hard-deletes one owner's auth and care rows in one PostgreSQL
 * transaction. Idempotent when the user is already absent.
 */
export async function hardDeleteUserAccount(
  userId: string,
  options: HardDeleteAccountOptions = {},
): Promise<HardDeleteAccountResult> {
  if (typeof userId !== "string" || userId.trim() === "") {
    return { deleted: false, reason: "not_found" };
  }

  const pool = options.pool ?? getDatabasePool();
  const client = await pool.connect();
  let inTransaction = false;

  try {
    await client.query("BEGIN");
    inTransaction = true;

    if (options.beforeDelete) {
      const allowed = await options.beforeDelete(client);
      if (!allowed) {
        await client.query("ROLLBACK");
        inTransaction = false;
        return { deleted: false, reason: "precondition_failed" };
      }
    }

    const userResult = await client.query<{ id: string; email: string }>(
      `SELECT "id", "email" FROM "user" WHERE "id" = $1 FOR UPDATE`,
      [userId],
    );
    const userRow = userResult.rows[0];
    if (!userRow) {
      await client.query("ROLLBACK");
      inTransaction = false;
      return { deleted: false, reason: "not_found" };
    }

    // Better Auth's `verification` table has no FK to `user`: password-reset
    // rows store `value = userId` and other verification rows may key on the
    // normalized email in `identifier`. Remove both in the same transaction so
    // no auth token row for this owner survives deletion.
    await client.query(
      `DELETE FROM "verification" WHERE "value" = $1 OR "identifier" = $2`,
      [userRow.id, userRow.email],
    );

    // Explicit session revocation inside the deletion transaction
    // (ADR-002 §1 control 3).
    await client.query(`DELETE FROM "session" WHERE "userId" = $1`, [
      userRow.id,
    ]);

    // Hard-delete the owner root row: PostgreSQL cascades `account`,
    // `child_profile` -> `day_log` -> `care_entry`, `sheet_template`,
    // `subscription`, `marketing_consent_event`, and `analytics_consent`
    // atomically.
    const deleted = await client.query(`DELETE FROM "user" WHERE "id" = $1`, [
      userRow.id,
    ]);
    if ((deleted.rowCount ?? 0) === 0) {
      await client.query("ROLLBACK");
      inTransaction = false;
      return { deleted: false, reason: "not_found" };
    }

    await client.query("COMMIT");
    inTransaction = false;
    return { deleted: true };
  } catch (error) {
    if (inTransaction) {
      await client.query("ROLLBACK").catch(() => {});
    }
    throw error;
  } finally {
    client.release();
  }
}

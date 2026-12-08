/**
 * User-initiated immediate account deletion orchestration (issue #31;
 * FR-10/FR-11/FR-37; TR-08; AC-12/AC-14; ADR-002 §1 control 3 & §5;
 * ARCH-002 account-deletion flow).
 *
 * Server-only module — kept separate from `account-delete-fns.ts` so every
 * runtime export of the `-fns` module remains a `createServerFn` (TanStack
 * Start client transform requirement, mirroring `password-change.ts`).
 *
 * Order of operations (FR-10; ARCH-002 §6 "Account-deletion flow"):
 *   1. Explicit confirmation (`confirm === "DELETE"`, unknown fields rejected).
 *   2. Recent re-authentication: either password entry verified via Better
 *      Auth's scrypt `verifyPassword`, OR a session authenticated within the
 *      previous 15 minutes (`session.createdAt`). If a password IS supplied,
 *      it is always verified (never silently ignored when wrong).
 *   3. Mode-aware billing boundary:
 *      - Cloud: the FIRST step of the deletion transaction locks the owner's
 *        subscription mirror row, re-reads it, and cancels the non-terminal
 *        Stripe subscription the LOCKED row names — the same
 *        `lockMirrorAndCancelSubscription` sequence the retention purge uses,
 *        never a pre-lock read. If cancellation fails, the transaction ABORTS
 *        with ZERO local deletions and an honest support message.
 *      - Self-host: billing no-op — Stripe is never imported or called.
 *      - Unknown mode: fail closed with no deletion.
 *   4. Local atomic hard-delete (`hardDeleteUserAccount`): that same
 *      transaction then deletes verification rows, every session row, and
 *      `"user"` (cascading account, children, templates, logs, entries,
 *      subscription mirror, and marketing consent events; keeping marketing
 *      suppression intact). The mirror lock is still held, so no webhook can
 *      change the subscription between the cancellation and the deletion.
 *
 * Never logs emails, child data, passwords, tokens, or Stripe payloads (FR-38).
 */

import { verifyPassword } from "better-auth/crypto";
import type { Pool } from "pg";
import type {
  LockedMirrorCancelOutcome,
  StripeSubscriptionCanceller,
} from "../billing/cancel-subscription";
import {
  hardDeleteUserAccount,
  type HardDeleteAccountOptions,
} from "../care/account-delete";
import { getDatabasePool } from "../db/pool";
import {
  internalError,
  unauthenticatedError,
  validationError,
  type Envelope,
} from "../envelope";
import { logEvent } from "../observability/logger";
import { parseRuntimeConfig } from "../runtime-config";

/** FR-10: maximum age of a session that satisfies recent re-auth without password. */
export const RECENT_AUTH_WINDOW_MS = 15 * 60 * 1000;

/** Explicit confirmation phrase required to delete an account. */
export const ACCOUNT_DELETE_CONFIRMATION = "DELETE";

/** FR-10: honest message shown when Stripe cancellation fails and deletion aborts. */
export const ACCOUNT_DELETE_STRIPE_FAILURE_MESSAGE =
  "We could not cancel your subscription right now, so your account and data were not deleted. Please try again or contact support@antpolis.com.";

const ALLOWED_DELETE_KEYS = new Set(["confirm", "password"]);

/**
 * True when the session was authenticated within the previous 15 minutes
 * (FR-10). Uses `session.createdAt` (authentication time), NOT `updatedAt` or
 * `expiresAt` (which refresh on activity).
 */
export function isSessionRecentlyAuthenticated(
  sessionCreatedAt: Date,
  now: Date = new Date(),
): boolean {
  const createdMs = sessionCreatedAt.getTime();
  const nowMs = now.getTime();
  if (!Number.isFinite(createdMs) || !Number.isFinite(nowMs)) {
    return false;
  }
  const elapsed = nowMs - createdMs;
  return elapsed >= 0 && elapsed <= RECENT_AUTH_WINDOW_MS;
}

export type ParsedAccountDeleteInput = {
  confirm: string;
  password: string | undefined;
};

/**
 * Strictly validates the account-deletion payload and rejects unknown fields
 * (SPEC §Server operations: "validates input with a schema that rejects
 * unknown fields").
 */
export function parseAccountDeleteInput(
  raw: unknown,
): { ok: true; value: ParsedAccountDeleteInput } | { ok: false; error: Envelope<never> } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      error: validationError(
        { confirm: `Type "${ACCOUNT_DELETE_CONFIRMATION}" to confirm account deletion.` },
        "Invalid account deletion request.",
      ),
    };
  }

  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_DELETE_KEYS.has(key)) {
      return {
        ok: false,
        error: validationError({}, "Unexpected field in account deletion request."),
      };
    }
  }

  const confirm = typeof record.confirm === "string" ? record.confirm.trim() : "";
  if (confirm !== ACCOUNT_DELETE_CONFIRMATION) {
    return {
      ok: false,
      error: validationError(
        { confirm: `Type "${ACCOUNT_DELETE_CONFIRMATION}" to confirm account deletion.` },
        `Type "${ACCOUNT_DELETE_CONFIRMATION}" to confirm account deletion.`,
      ),
    };
  }

  if (record.password !== undefined && typeof record.password !== "string") {
    return {
      ok: false,
      error: validationError({ password: "Enter your current password." }),
    };
  }

  return {
    ok: true,
    value: {
      confirm,
      password: record.password,
    },
  };
}

/**
 * Verifies a plaintext password against the user's Better Auth credential hash
 * using the library's own `verifyPassword` (no custom cryptography).
 */
export async function verifyUserCredentialPassword(
  userId: string,
  password: string,
  pool: Pool = getDatabasePool(),
): Promise<boolean> {
  if (password.length === 0) {
    return false;
  }
  const result = await pool.query<{ password: string | null }>(
    `SELECT "password" FROM "account" WHERE "userId" = $1 AND "providerId" = 'credential' LIMIT 1`,
    [userId],
  );
  const hash = result.rows[0]?.password;
  if (typeof hash !== "string" || hash.length === 0) {
    return false;
  }
  return verifyPassword({ hash, password });
}

export type DeleteOwnedAccountParams = {
  userId: string;
  sessionCreatedAt: Date;
  confirm: string;
  password?: string;
  now?: Date;
  env?: Record<string, string | undefined>;
  pool?: Pool;
  /** Test seam for Stripe cancellation (never exposed over HTTP). */
  cancelSubscription?: StripeSubscriptionCanceller;
};

/**
 * Executes the complete user-initiated account deletion flow (re-auth ->
 * cloud-only Stripe cancel -> single-transaction local hard delete).
 * Exported so integration tests drive this exact production path.
 */
export async function deleteOwnedAccount(
  params: DeleteOwnedAccountParams,
): Promise<Envelope<{ deleted: true }>> {
  const now = params.now ?? new Date();
  const pool = params.pool ?? getDatabasePool();
  const env = params.env ?? process.env;

  if (params.confirm.trim() !== ACCOUNT_DELETE_CONFIRMATION) {
    return validationError(
      { confirm: `Type "${ACCOUNT_DELETE_CONFIRMATION}" to confirm account deletion.` },
      `Type "${ACCOUNT_DELETE_CONFIRMATION}" to confirm account deletion.`,
    );
  }

  // FR-10: recent re-authentication — password in the same request OR session
  // authenticated within the previous 15 minutes. If a password IS provided,
  // always verify it (never silently ignore a wrong password).
  const suppliedPassword = params.password ?? "";
  if (suppliedPassword.length > 0) {
    const valid = await verifyUserCredentialPassword(
      params.userId,
      suppliedPassword,
      pool,
    );
    if (!valid) {
      return validationError(
        { password: "Current password is incorrect." },
        "Current password is incorrect.",
      );
    }
  } else if (!isSessionRecentlyAuthenticated(params.sessionCreatedAt, now)) {
    return validationError(
      {
        password:
          "Enter your current password to confirm deletion (your session is older than 15 minutes).",
      },
      "Recent re-authentication is required to delete your account.",
    );
  }

  const runtime = parseRuntimeConfig(env);
  if (!runtime.mode.known) {
    return {
      ok: false,
      error: {
        code: "DEPENDENCY_UNAVAILABLE",
        message: "Account deletion is currently unavailable.",
      },
    };
  }

  // The deletion transaction's guard. In cloud mode it is the same
  // lock → re-read → cancel sequence the retention purge uses, so both flows
  // take the mirror row lock FIRST and always before the `"user"` row lock.
  // The dynamic import keeps Stripe out of the self-host path entirely.
  let beforeDelete: HardDeleteAccountOptions["beforeDelete"];
  const guard: { outcome?: LockedMirrorCancelOutcome } = {};
  if (runtime.mode.value === "cloud") {
    const { lockMirrorAndCancelSubscription } = await import(
      "../billing/cancel-subscription"
    );
    beforeDelete = async (client) => {
      guard.outcome = await lockMirrorAndCancelSubscription(
        client,
        params.userId,
        { cancelSubscription: params.cancelSubscription },
      );
      return guard.outcome.ok;
    };
  }

  try {
    const outcome = await hardDeleteUserAccount(params.userId, {
      pool,
      beforeDelete,
    });
    if (!outcome.deleted) {
      const refused = guard.outcome;
      if (refused && !refused.ok) {
        // The guard refused, so nothing local was touched. This flow passes
        // no eligibility rule, so a refusal means the Stripe cancellation
        // failed: abort with the honest support message (FR-10).
        return refused.reason === "cancel_failed"
          ? {
              ok: false,
              error: {
                code: "DEPENDENCY_UNAVAILABLE",
                message: ACCOUNT_DELETE_STRIPE_FAILURE_MESSAGE,
              },
            }
          : internalError("Could not delete your account. Try again.");
      }
      return unauthenticatedError("Sign in to continue.");
    }
  } catch {
    return internalError("Could not delete your account. Try again.");
  }

  // One structured counter line, now that the deletion has COMMITTED (issue
  // #33; SPEC §Logs `account.deleted`; §Metrics "account deletions"). The
  // event name is the whole outcome: the line carries no email, user id,
  // child data, token or Stripe payload, and nothing is written when the
  // deletion was refused or rolled back (FR-38; AC-16).
  logEvent("account.deleted", {});

  return { ok: true, data: { deleted: true } };
}

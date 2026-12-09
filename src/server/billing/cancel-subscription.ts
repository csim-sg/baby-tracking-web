/**
 * Cloud-only Stripe subscription cancellation before account deletion or
 * retention purge (issue #31; FR-10; TR-08; AC-14; ADR-002 §5; ARCH-002
 * `src/server/billing` boundary).
 *
 * Both cloud deletion paths share this helper so an active or non-terminal
 * Stripe subscription is NEVER left billing after local owner rows are
 * hard-deleted:
 * - user-initiated immediate account deletion (must abort with no local
 *   deletion and a support message on cancellation failure);
 * - the locked/non-paying two-month retention purge (must skip the user,
 *   leave every row intact, record a retryable failure count, and retry on
 *   the next run).
 *
 * Both paths cancel through `lockMirrorAndCancelSubscription`, the FIRST
 * statement of the caller's deletion transaction: lock the mirror row,
 * re-read it, revalidate it, and cancel the subscription the LOCKED row
 * names. The selection snapshot the purge reads is only a hint — a webhook
 * may have recovered the subscription or re-pointed the mirror since — so
 * cancelling from it could cancel a paying customer's subscription or leave
 * a different current subscription billing after deletion (PR #72 review).
 *
 * This is deliberately the ONE place a Stripe call runs inside an open
 * database transaction. Everywhere else (#29 webhook/reconcile) fetches a
 * snapshot first so no pool connection is held across a network call; here
 * the mirror row lock is what makes the decision safe, and it is held only
 * across the client's bounded call (3-second timeout, no retries).
 *
 * Self-host callers never invoke this module (FR-26/AC-12).
 * Uses explicit `.ts` relative extensions so Node `--experimental-strip-types`
 * can load it directly from `scripts/purge-locked-accounts.mjs`.
 * Never logs Stripe payloads, identifiers, emails, or raw error bodies (FR-38).
 */

import type { PoolClient } from "pg";
import { getStripeClient } from "./stripe-client.ts";

/**
 * Stripe subscription statuses that are permanently terminal and require no
 * cancellation API call. Every other status (including unknown future
 * statuses) is treated as non-terminal (fail closed) and must be cancelled
 * before local rows may be deleted.
 */
export const TERMINAL_SUBSCRIPTION_STATUSES = new Set([
  "canceled",
  "incomplete_expired",
]);

/** True when a mirror status requires Stripe cancellation before deletion. */
export function isNonTerminalSubscriptionStatus(status: string): boolean {
  return !TERMINAL_SUBSCRIPTION_STATUSES.has(status);
}

/** Injectable cancellation seam (unit/integration tests; never exposed over HTTP). */
export type StripeSubscriptionCanceller = (
  subscriptionId: string,
) => Promise<void>;

export type CancelSubscriptionInput = {
  status: string;
  stripeSubscriptionId: string | null;
};

export type CancelSubscriptionAction =
  | "no_subscription"
  | "already_terminal"
  | "canceled"
  | "already_canceled_in_stripe";

export type CancelBeforeDeleteResult =
  | { ok: true; action: CancelSubscriptionAction }
  | { ok: false; reason: "cancel_failed" };

/**
 * The mirror columns a locked deletion decision reads — the same set for the
 * purge's selection and the locked re-read, so both feed one predicate.
 */
export const SUBSCRIPTION_MIRROR_COLUMNS =
  `"stripe_subscription_id", "status", "current_period_end", ` +
  `"payment_failed_at", "access_end_at", "updated_at"`;

export type LockedSubscriptionMirror = {
  stripeSubscriptionId: string | null;
  status: string;
  currentPeriodEnd: Date | null;
  paymentFailedAt: Date | null;
  accessEndAt: Date | null;
  updatedAt: Date;
};

export type RawSubscriptionMirrorRow = {
  stripe_subscription_id: string | null;
  status: string;
  current_period_end: Date | string | null;
  payment_failed_at: Date | string | null;
  access_end_at: Date | string | null;
  updated_at: Date | string;
};

function toDateOrNull(value: Date | string | null): Date | null {
  if (value === null || value === undefined) {
    return null;
  }
  return value instanceof Date ? value : new Date(value);
}

export function toSubscriptionMirror(
  raw: RawSubscriptionMirrorRow,
): LockedSubscriptionMirror {
  return {
    stripeSubscriptionId: raw.stripe_subscription_id,
    status: raw.status,
    currentPeriodEnd: toDateOrNull(raw.current_period_end),
    paymentFailedAt: toDateOrNull(raw.payment_failed_at),
    accessEndAt: toDateOrNull(raw.access_end_at),
    updatedAt:
      raw.updated_at instanceof Date
        ? raw.updated_at
        : new Date(raw.updated_at),
  };
}

export type LockedMirrorCancelOutcome =
  | { ok: true; action: CancelSubscriptionAction }
  | { ok: false; reason: "not_eligible" | "cancel_failed" };

/**
 * True when Stripe rejected `subscriptions.cancel` ONLY because the
 * subscription is already canceled or absent in Stripe (makes retries
 * idempotent when a prior attempt canceled Stripe but failed before local
 * commit, or when Stripe already terminated the subscription before the
 * local mirror received the webhook).
 *
 * Authentication errors (401), permissions (403), rate limits (429),
 * timeouts, network errors, and 5xx errors return false and MUST abort/skip
 * deletion.
 */
export function isAlreadyCanceledStripeError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const e = error as {
    type?: unknown;
    rawType?: unknown;
    code?: unknown;
    statusCode?: unknown;
    message?: unknown;
  };
  const isInvalidRequest =
    e.type === "StripeInvalidRequestError" ||
    e.rawType === "invalid_request_error";
  if (!isInvalidRequest) {
    return false;
  }
  if (e.code === "resource_missing" || e.statusCode === 404) {
    return true;
  }
  if (typeof e.message === "string" && /already\s+cancel/i.test(e.message)) {
    return true;
  }
  return false;
}

async function defaultCancelSubscription(subscriptionId: string): Promise<void> {
  const client = getStripeClient();
  // Immediate cancellation (not cancel_at_period_end) so billing stops before
  // local rows are hard-deleted (FR-10; AC-14).
  await client.subscriptions.cancel(subscriptionId);
}

/**
 * Cancels a non-terminal Stripe subscription before local deletion.
 * - No mirror or no Stripe subscription id → `no_subscription`.
 * - Terminal mirror status (`canceled`, `incomplete_expired`) → `already_terminal`.
 * - Non-terminal status → calls Stripe cancel (or injected seam); succeeds
 *   with `canceled` / `already_canceled_in_stripe`, or fails closed with
 *   `{ ok: false, reason: "cancel_failed" }`.
 */
export async function cancelSubscriptionBeforeDelete(
  mirror: CancelSubscriptionInput | null,
  cancelSubscription: StripeSubscriptionCanceller = defaultCancelSubscription,
): Promise<CancelBeforeDeleteResult> {
  if (
    !mirror ||
    mirror.stripeSubscriptionId === null ||
    mirror.stripeSubscriptionId.trim() === ""
  ) {
    return { ok: true, action: "no_subscription" };
  }
  if (!isNonTerminalSubscriptionStatus(mirror.status)) {
    return { ok: true, action: "already_terminal" };
  }
  try {
    await cancelSubscription(mirror.stripeSubscriptionId);
    return { ok: true, action: "canceled" };
  } catch (error) {
    if (isAlreadyCanceledStripeError(error)) {
      return { ok: true, action: "already_canceled_in_stripe" };
    }
    return { ok: false, reason: "cancel_failed" };
  }
}

/**
 * The per-account transactional deletion sequence shared by BOTH cloud
 * deletion paths (user-initiated deletion and the retention purge). Runs on
 * the CALLER'S open deletion transaction as its first statement, so the
 * mirror row is the first lock the deletion takes — always before the
 * `"user"` row lock `hardDeleteUserAccount` takes next:
 *
 *   1. Lock the owner's mirror row (`SELECT … FOR UPDATE`) and re-read it.
 *   2. Revalidate it: the caller's `isEligible` rule is evaluated on the
 *      LOCKED row (null when the owner has no mirror row), never on the
 *      snapshot that selected the account.
 *   3. Cancel the non-terminal Stripe subscription the LOCKED row names.
 *
 * The row lock is held until the caller's transaction commits or rolls back,
 * so no webhook can change the mirror between the revalidation, the cancel
 * and the local deletion: a recovery that committed first makes the account
 * ineligible and nothing is canceled; one that arrives later waits for the
 * lock. Never opens, commits, or rolls back a transaction itself.
 */
export async function lockMirrorAndCancelSubscription(
  client: PoolClient,
  userId: string,
  options: {
    /**
     * Eligibility rule evaluated on the locked mirror. Omit for
     * user-initiated deletion, which deletes regardless of status.
     */
    isEligible?: (mirror: LockedSubscriptionMirror | null) => boolean;
    cancelSubscription?: StripeSubscriptionCanceller;
  } = {},
): Promise<LockedMirrorCancelOutcome> {
  const locked = await client.query<RawSubscriptionMirrorRow>(
    `SELECT ${SUBSCRIPTION_MIRROR_COLUMNS} FROM "subscription" WHERE "user_id" = $1 FOR UPDATE`,
    [userId],
  );
  const raw = locked.rows[0];
  const mirror = raw ? toSubscriptionMirror(raw) : null;
  if (options.isEligible && !options.isEligible(mirror)) {
    return { ok: false, reason: "not_eligible" };
  }
  const result = await cancelSubscriptionBeforeDelete(
    mirror,
    options.cancelSubscription,
  );
  return result.ok
    ? { ok: true, action: result.action }
    : { ok: false, reason: "cancel_failed" };
}

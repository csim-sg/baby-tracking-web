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
 * Self-host callers never invoke this module (FR-26/AC-12).
 * Uses explicit `.ts` relative extensions so Node `--experimental-strip-types`
 * can load it directly from `scripts/purge-locked-accounts.mjs`.
 * Never logs Stripe payloads, identifiers, emails, or raw error bodies (FR-38).
 */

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

export type CancelBeforeDeleteResult =
  | {
      ok: true;
      action:
        | "no_subscription"
        | "already_terminal"
        | "canceled"
        | "already_canceled_in_stripe";
    }
  | { ok: false; reason: "cancel_failed" };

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

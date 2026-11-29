/**
 * The one server-side status-to-access mapping (issue #29; FR-33; OD-01;
 * AC-10; ADR-002 §5; ARCH-002 "Entitlement Composition and Stripe
 * Boundary").
 *
 * PURE: no database, no Stripe, no deployment mode, no clock reads — every
 * time input arrives as a parameter so controlled-clock tests can prove
 * the seven-day grace boundary and the period-end boundary exactly
 * (AC-10/AC-14). Callers are `billing/entitlement.ts` (live evaluation)
 * and `billing/subscription-service.ts` (mirror transitions).
 *
 * Mapping (FR-33, as revised by the founder OD-01/OD-02 decisions):
 * - `active`/`trialing` = full — through `current_period_end`; after the
 *   paid period ends without an active subscription, access is over
 *   (an expired mirror NEVER grants access; FR-31). `cancel_at_period_end`
 *   is informational: the period-end rule already implements "full access
 *   through current_period_end, then locked".
 * - `past_due` within seven days of the FIRST failed renewal payment
 *   (`payment_failed_at`) = full; after that grace = locked.
 * - `unpaid`/`canceled`/`incomplete_expired`/`paused` = locked.
 * - `incomplete` = billing-only onboarding (checkout started, subscription
 *   never activated). This is NOT available to a previously subscribed
 *   account whose access ended — those rows carry locked-kind statuses.
 * - Any other status value = locked (fail closed against future Stripe
 *   statuses).
 *
 * There is deliberately NO read-only kind: after access ends the account
 * is locked/non-paying — sign-in refused, sessions revoked, no settings,
 * export, print or write path survives (OD-01; the revised SPEC removed
 * the post-subscription read-only experience).
 */

/** FR-33: failed renewals keep full access for this long. */
export const FAILED_RENEWAL_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

/** FR-31: a mirror older than this is stale and must reconcile on access. */
export const MIRROR_STALENESS_MS = 24 * 60 * 60 * 1000;

/** Stripe statuses that grant full access while the paid period is live. */
const ACTIVE_STATUSES = new Set(["active", "trialing"]);

/** Stripe statuses that mean the account is locked/non-paying. */
const LOCKED_STATUSES = new Set([
  "unpaid",
  "canceled",
  "incomplete_expired",
  "paused",
]);

/** The access kind an account currently holds. */
export type AccessKind = "full" | "billing_only" | "locked";

/** The persisted subscription-mirror fields the mapping reads. */
export type MirrorAccessInput = {
  status: string;
  currentPeriodEnd: Date | null;
  paymentFailedAt: Date | null;
  updatedAt: Date;
};

/**
 * Maps one mirror row to the access kind. `billing_only` is returned for
 * the `incomplete` onboarding status; the no-mirror case is decided by the
 * caller (an account without a subscription row is billing-only
 * onboarding, FR-27/FR-33).
 */
export function mapMirrorAccess(row: MirrorAccessInput, now: Date): AccessKind {
  if (ACTIVE_STATUSES.has(row.status)) {
    // Full access through the paid period; once the period ends without a
    // renewed subscription, the (expired) mirror never grants access.
    if (
      row.currentPeriodEnd !== null &&
      row.currentPeriodEnd.getTime() <= now.getTime()
    ) {
      return "locked";
    }
    return "full";
  }
  if (row.status === "past_due") {
    // Seven-day grace from the FIRST failed renewal payment. A null
    // payment_failed_at is defensive (upserts always set it when entering
    // past_due): the grace starts now rather than granting nothing.
    const failedAt = row.paymentFailedAt ?? now;
    if (now.getTime() - failedAt.getTime() < FAILED_RENEWAL_GRACE_MS) {
      return "full";
    }
    return "locked";
  }
  if (row.status === "incomplete") {
    return "billing_only";
  }
  if (LOCKED_STATUSES.has(row.status)) {
    return "locked";
  }
  // Unknown future Stripe status: fail closed for an existing subscription
  // row (never grant, never invent).
  return "locked";
}

/** FR-31: true when the mirror must reconcile on the next access check. */
export function mirrorIsStale(row: MirrorAccessInput, now: Date): boolean {
  return now.getTime() - row.updatedAt.getTime() >= MIRROR_STALENESS_MS;
}

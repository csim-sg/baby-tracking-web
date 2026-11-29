/**
 * Bounded mirror reconciliation (issue #29; FR-31; AC-11; TR-07).
 *
 * Stripe is the source of truth; the local row is a mirror. Reconciliation
 * runs after Checkout return and when `/app` access finds the mirror stale
 * (older than 24 hours) or `past_due` — with a bounded 3-second Stripe
 * call (the client is configured with `timeout: 3000` and no retries).
 *
 * Failure semantics (FR-31): if Stripe is unavailable, reconciliation
 * fails CLOSED for grants — the caller keeps the LOCAL mapping, so a
 * locally active, unexpired mirror or a locally recorded grace window
 * remains usable while an expired or inactive mirror never gains access
 * ("no idle grant when Stripe is unreachable", AC-11). A locally active
 * subscription is never revoked by a failed reconcile: the reconcile
 * either applies a fresh authoritative snapshot or changes nothing.
 *
 * No Stripe call happens inside a database transaction: the snapshot is
 * fetched first (bounded), then applied transactionally.
 */

import {
  applySubscriptionSnapshot,
  getSubscriptionMirror,
  snapshotFromStripeSubscription,
  type SubscriptionMirrorRow,
} from "./subscription-service";
import { billingNow } from "./billing-clock";
import { getStripeClient } from "./stripe-client";

/** The injectable snapshot fetcher (test seam — never exposed over HTTP). */
export type SubscriptionSnapshotFetcher = (
  subscriptionId: string,
) => Promise<unknown>;

/** Fetches the authoritative subscription from Stripe (bounded call). */
async function fetchFromStripe(subscriptionId: string): Promise<unknown> {
  const client = getStripeClient();
  return client.subscriptions.retrieve(subscriptionId);
}

export type ReconcileResult =
  | { outcome: "reconciled"; mirror: SubscriptionMirrorRow | null }
  | { outcome: "unavailable" }
  | { outcome: "nothing_to_reconcile" }
  | { outcome: "inconsistent_customer" };

/**
 * Reconciles the user's mirror with Stripe. Returns the refreshed mirror
 * row when reconciliation applied, `unavailable` when Stripe could not be
 * reached (caller keeps the local mapping), `nothing_to_reconcile` when
 * the account has no subscription to reconcile (no idle grant), and
 * `inconsistent_customer` when Stripe reported a different customer than
 * the mirror (never silently re-pointed).
 */
export async function reconcileSubscription(
  userId: string,
  opts: {
    now: Date;
    fetchSnapshot?: SubscriptionSnapshotFetcher;
  } = { now: billingNow() },
): Promise<ReconcileResult> {
  const row = await getSubscriptionMirror(userId);
  if (!row || row.stripeSubscriptionId === null) {
    return { outcome: "nothing_to_reconcile" };
  }
  let raw: unknown;
  try {
    raw = await (opts.fetchSnapshot ?? fetchFromStripe)(
      row.stripeSubscriptionId,
    );
  } catch {
    // Stripe unreachable/timeout/auth failure: fail closed for grants —
    // the caller keeps the local mapping (FR-31). Never grants access.
    return { outcome: "unavailable" };
  }
  const snapshot = snapshotFromStripeSubscription(raw);
  if (!snapshot) {
    // Malformed payload from the API: treat like an unavailable source —
    // the local mirror stays authoritative until Stripe returns sane data.
    return { outcome: "unavailable" };
  }
  if (snapshot.customerId !== row.stripeCustomerId) {
    return { outcome: "inconsistent_customer" };
  }
  const applied = await applySubscriptionSnapshot(snapshot, {
    now: opts.now,
    attachUserId: null,
  });
  if (applied.outcome !== "applied") {
    // duplicate_subscription_rejected keeps the existing authoritative
    // row; the mirror is unchanged either way.
    return { outcome: "reconciled", mirror: row };
  }
  return { outcome: "reconciled", mirror: await getSubscriptionMirror(userId) };
}

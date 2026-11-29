/**
 * Stripe webhook event processing core (issue #29; FR-30/FR-31/FR-32/FR-33;
 * AC-09/AC-11; TR-07; SPEC §Contracts "Webhook contract").
 *
 * Idempotency (TR-07; SPEC §Data model `stripe_event`): the event id is
 * the primary key. Processing is all-or-nothing per delivery —
 *
 *   BEGIN
 *     INSERT stripe_event (id, type) ON CONFLICT DO NOTHING
 *     SELECT ... FOR UPDATE          -- serializes concurrent duplicates
 *     already processed?  -> COMMIT, ack 200 without reprocessing
 *     apply the event to the mirror
 *     UPDATE processed_at/outcome
 *   COMMIT -> 200 {received:true}
 *   any failure -> ROLLBACK -> 500 (Stripe retries; nothing durable
 *                                half-applied)
 *
 * A duplicate delivery therefore returns 2xx backed by the durable
 * processing of the ORIGINAL delivery, never re-applies mirror state, and
 * never races a concurrent duplicate (the row lock serializes them).
 * Only the event id, type and outcome are persisted — the payload,
 * customer email and card data are never stored or logged (FR-30/FR-38).
 *
 * Event handling (FR-30 required events):
 * - `customer.subscription.created|updated|deleted` — snapshot applied to
 *   the mirror by customer (item-level billing-period reading; access-end
 *   set/clear; session revocation on the locked transition; duplicate-
 *   subscription guard). `deleted` is normalized to status `canceled`.
 * - `checkout.session.completed` — attributes the subscription to the
 *   authenticated user via `client_reference_id`/`metadata.userId`
 *   (FR-28), fetches the subscription with the bounded client OUTSIDE the
 *   transaction, then applies it (attach mode). Without a user reference
 *   the event is recorded and NO access is granted.
 * - `invoice.paid` / `invoice.payment_failed` — grace bookkeeping on the
 *   mirror (`payment_failed_at` first-failure semantics; paid clears it
 *   and refreshes the period end from the invoice line).
 * - Any other valid, signature-verified event is recorded (`ignored`) and
 *   acknowledged 2xx.
 *
 * The snapshot fetcher is injectable (test seam; never exposed over HTTP)
 * so hermetic tests drive the real transactional path.
 */

import { sql } from "drizzle-orm";
import { getDb } from "../db/client";
import {
  applySubscriptionSnapshot,
  applyInvoicePaid,
  markPaymentFailed,
  snapshotFromStripeSubscription,
} from "./subscription-service";
import type { SubscriptionSnapshotFetcher } from "./reconcile";

/** The minimal parsed event shape the core consumes. */
export type ParsedStripeEvent = {
  id: string;
  type: string;
  data: { object: unknown };
};

/** Injected Stripe-side fetch for checkout attribution (test seam). */
export type CheckoutSubscriptionFetcher = SubscriptionSnapshotFetcher;

/** Outcomes recorded in `stripe_event.outcome` (short, data-free tokens). */
export type WebhookOutcome =
  | "applied"
  | "canceled_applied"
  | "paid"
  | "payment_failed"
  | "ignored"
  | "invalid_payload"
  | "unknown_customer"
  | "unknown_subscription"
  | "checkout_missing_user"
  | "duplicate_subscription_rejected";

export type ProcessResult =
  { kind: "duplicate" } | { kind: "processed"; outcome: WebhookOutcome };

/** The required event types (FR-30). Others are recorded and ignored. */
const SUBSCRIPTION_EVENTS = new Set([
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
]);

/** Extracts the user reference a Checkout session must carry (FR-28). */
export function checkoutUserReference(session: unknown): string | null {
  const s = session as {
    client_reference_id?: unknown;
    metadata?: { userId?: unknown } | null;
  };
  if (typeof s?.client_reference_id === "string" && s.client_reference_id) {
    return s.client_reference_id;
  }
  const meta = s?.metadata?.userId;
  if (typeof meta === "string" && meta) {
    return meta;
  }
  return null;
}

/** Extracts the subscription id from a Checkout session, when present. */
export function checkoutSubscriptionId(session: unknown): string | null {
  const s = session as { subscription?: unknown };
  return typeof s?.subscription === "string" && s.subscription
    ? s.subscription
    : null;
}

/** Extracts the subscription id + item period end from an invoice. */
export function invoiceSubscriptionContext(invoice: unknown): {
  subscriptionId: string | null;
  periodEnd: Date | null;
} {
  const inv = invoice as {
    subscription?: unknown;
    lines?: { data?: Array<{ period?: { end?: unknown } }> };
  };
  const subscriptionId =
    typeof inv?.subscription === "string" && inv.subscription
      ? inv.subscription
      : null;
  const rawEnd = inv?.lines?.data?.[0]?.period?.end;
  const periodEnd =
    typeof rawEnd === "number" && Number.isFinite(rawEnd)
      ? new Date(rawEnd * 1000)
      : null;
  return { subscriptionId, periodEnd };
}

/**
 * Processes one signature-verified event against the mirror. Throws on
 * transient database failure (the caller answers 503/500 so Stripe
 * retries); expected non-transient conditions are returned as recorded
 * outcomes with 2xx.
 */
export async function processStripeEvent(
  event: ParsedStripeEvent,
  opts: {
    now: Date;
    fetchSubscription?: CheckoutSubscriptionFetcher;
  },
): Promise<ProcessResult> {
  const db = getDb();
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`INSERT INTO "stripe_event" ("id", "type") VALUES (${event.id}, ${event.type}) ON CONFLICT ("id") DO NOTHING`,
    );
    const locked = await tx.execute(
      sql`SELECT "processed_at", "outcome" FROM "stripe_event" WHERE "id" = ${event.id} FOR UPDATE`,
    );
    const rows =
      (locked as unknown as { rows?: Array<Record<string, unknown>> }).rows ??
      [];
    const existing = rows[0];
    if (existing && existing["processed_at"] !== null) {
      // Duplicate of a durably processed event: acknowledge without
      // reprocessing (TR-07; SPEC `stripe_event` contract).
      return { kind: "duplicate" as const };
    }

    const outcome = await applyEventToMirror(event, opts);
    await tx.execute(
      sql`UPDATE "stripe_event" SET "processed_at" = ${opts.now}, "outcome" = ${outcome} WHERE "id" = ${event.id}`,
    );
    return { kind: "processed" as const, outcome };
  });
}

/** Applies one event to the mirror (inside the caller's transaction). */
async function applyEventToMirror(
  event: ParsedStripeEvent,
  opts: {
    now: Date;
    fetchSubscription?: CheckoutSubscriptionFetcher;
  },
): Promise<WebhookOutcome> {
  if (SUBSCRIPTION_EVENTS.has(event.type)) {
    const snapshot = snapshotFromStripeSubscription(event.data.object);
    if (!snapshot) {
      return "invalid_payload";
    }
    if (event.type === "customer.subscription.deleted") {
      // A deleted subscription is the canceled state (FR-33 locked kind).
      snapshot.status = "canceled";
    }
    const applied = await applySubscriptionSnapshot(snapshot, {
      now: opts.now,
      attachUserId: null,
    });
    if (applied.outcome === "unknown_customer") {
      return "unknown_customer";
    }
    if (applied.outcome === "duplicate_subscription_rejected") {
      return "duplicate_subscription_rejected";
    }
    return event.type === "customer.subscription.deleted"
      ? "canceled_applied"
      : "applied";
  }

  if (event.type === "checkout.session.completed") {
    const session = event.data.object as Record<string, unknown>;
    const userId = checkoutUserReference(session);
    if (!userId) {
      // Without the user reference the event cannot grant anything —
      // recorded, acknowledged, no mirror change (fail closed).
      return "checkout_missing_user";
    }
    const subscriptionId = checkoutSubscriptionId(session);
    if (!subscriptionId) {
      // Checkout without a subscription (not subscription mode): nothing
      // to mirror; recorded.
      return "ignored";
    }
    // A transient Stripe failure must propagate: the transaction rolls
    // back and the delivery is answered 5xx so Stripe retries (FR-30 —
    // 2xx only after durable processing). Only non-transient, expected
    // conditions are recorded outcomes.
    const raw = await (opts.fetchSubscription ?? defaultFetchSubscription)(
      subscriptionId,
    );
    const snapshot = snapshotFromStripeSubscription(raw);
    if (!snapshot || snapshot.priceId === null) {
      return "invalid_payload";
    }
    const applied = await applySubscriptionSnapshot(snapshot, {
      now: opts.now,
      attachUserId: userId,
    });
    if (applied.outcome === "duplicate_subscription_rejected") {
      return "duplicate_subscription_rejected";
    }
    return "applied";
  }

  if (
    event.type === "invoice.paid" ||
    event.type === "invoice.payment_failed"
  ) {
    const { subscriptionId, periodEnd } = invoiceSubscriptionContext(
      event.data.object,
    );
    if (!subscriptionId) {
      return "invalid_payload";
    }
    const result =
      event.type === "invoice.paid"
        ? await applyInvoicePaid(subscriptionId, periodEnd, opts.now)
        : await markPaymentFailed(subscriptionId, opts.now);
    if (result.outcome === "unknown_subscription") {
      return "unknown_subscription";
    }
    return event.type === "invoice.paid" ? "paid" : "payment_failed";
  }

  return "ignored";
}

/** The production fetcher (bounded 3s client; see stripe-client.ts). */
async function defaultFetchSubscription(
  subscriptionId: string,
): Promise<unknown> {
  const { getStripeClient } = await import("./stripe-client");
  return getStripeClient().subscriptions.retrieve(subscriptionId);
}

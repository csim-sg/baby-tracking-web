/**
 * Subscription mirror service (issue #29; FR-31/FR-32/FR-33; AC-10/AC-11;
 * ADR-002 §5/§6; ARCH-002 "Stripe remains the source of truth; the local
 * row is a mirror").
 *
 * Everything in this module writes the MIRROR only — it never invents
 * state that Stripe did not report. Rules enforced here:
 *
 * - Duplicate-subscription guard (FR-32/AC-11): a user whose mirror is
 *   `active`/`trialing`/`past_due` cannot gain a second subscription — a
 *   snapshot for a different subscription id is rejected (recorded as the
 *   `duplicate_subscription_rejected` outcome by the webhook core; the
 *   mirror row is untouched). Database uniqueness (`user_id` primary key,
 *   `stripe_customer_id`/`stripe_subscription_id` UNIQUE) backs this up.
 * - Access-end timestamp (AC-10/AC-14; ADR-002 §6): set ONCE per
 *   transition to locked/non-paying (guarded `WHERE access_end_at IS
 *   NULL`), cleared when the mirror returns to an access-granting state.
 * - Locked transition revokes the user's session rows server-side in the
 *   SAME transaction as the mirror write (FR-11/FR-25/FR-27 — no settings,
 *   export, print or write path survives access end; hiding UI is not
 *   evidence).
 * - Grace bookkeeping (FR-33): `payment_failed_at` is set when the mirror
 *   ENTERS `past_due` and cleared when a renewal returns it to
 *   `active`/`trialing`, so the seven-day grace always measures the first
 *   failure of the CURRENT failed-renewal episode.
 *
 * Every time-dependent decision takes `now` so controlled-clock tests can
 * prove the boundaries exactly (AC-10/AC-14). No Stripe HTTP call happens
 * inside a transaction — callers fetch snapshots first, then apply them.
 */

import { eq, sql } from "drizzle-orm";
import { getDb, type Db } from "../db/client";
import { subscriptions } from "../db/schema";
import {
  mapMirrorAccess,
  type AccessKind,
  type MirrorAccessInput,
} from "./access-mapping";

/**
 * A database executor: the shared pool-backed client or an open
 * transaction. The webhook core owns ONE transaction per event and passes
 * it in, so the event row and every mirror/session write commit — or roll
 * back — together. Standalone callers omit the executor and each call runs
 * in its own dedicated transaction.
 */
export type DbExecutor = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

/** A mirror row as the services see it (dates as JS Dates). */
export type SubscriptionMirrorRow = {
  userId: string;
  stripeCustomerId: string;
  stripeSubscriptionId: string | null;
  priceId: string;
  status: string;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  paymentFailedAt: Date | null;
  accessEndAt: Date | null;
  updatedAt: Date;
};

/** The normalized Stripe subscription state the mirror reflects. */
export type SubscriptionSnapshot = {
  subscriptionId: string;
  customerId: string;
  status: string;
  priceId: string | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
};

function toMirrorRow(
  row: typeof subscriptions.$inferSelect,
): SubscriptionMirrorRow {
  return {
    userId: row.userId,
    stripeCustomerId: row.stripeCustomerId,
    stripeSubscriptionId: row.stripeSubscriptionId,
    priceId: row.priceId,
    status: row.status,
    currentPeriodEnd: row.currentPeriodEnd,
    cancelAtPeriodEnd: row.cancelAtPeriodEnd,
    paymentFailedAt: row.paymentFailedAt,
    accessEndAt: row.accessEndAt,
    updatedAt: row.updatedAt,
  };
}

/** The owner's mirror row, or null (billing-only onboarding). */
export async function getSubscriptionMirror(
  userId: string,
): Promise<SubscriptionMirrorRow | null> {
  const rows = await getDb()
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.userId, userId))
    .limit(1);
  const row = rows[0];
  return row ? toMirrorRow(row) : null;
}

/**
 * Normalizes a Stripe subscription resource (webhook event object or API
 * retrieval) into a snapshot. Billing period is read from the subscription
 * ITEM — current Stripe API versions expose billing periods on items, not
 * the subscription object (SPEC §Data model `subscription`).
 */
export function snapshotFromStripeSubscription(
  subscription: unknown,
): SubscriptionSnapshot | null {
  const sub = subscription as {
    id?: unknown;
    customer?: unknown;
    status?: unknown;
    cancel_at_period_end?: unknown;
    items?: {
      data?: Array<{
        current_period_end?: unknown;
        price?: { id?: unknown };
      }>;
    };
  };
  if (
    typeof sub?.id !== "string" ||
    typeof sub?.customer !== "string" ||
    typeof sub?.status !== "string"
  ) {
    return null;
  }
  const item = sub.items?.data?.[0];
  const rawPeriodEnd = item?.current_period_end;
  const periodEnd =
    typeof rawPeriodEnd === "number" && Number.isFinite(rawPeriodEnd)
      ? new Date(rawPeriodEnd * 1000)
      : null;
  return {
    subscriptionId: sub.id,
    customerId: sub.customer,
    status: sub.status,
    priceId: typeof item?.price?.id === "string" ? item.price.id : null,
    currentPeriodEnd: periodEnd,
    cancelAtPeriodEnd: sub.cancel_at_period_end === true,
  };
}

/** The pure duplicate-subscription/upsert decision (FR-32; unit-tested). */
export type UpsertDecision =
  | { action: "insert"; userId: string }
  | { action: "update" }
  | { action: "reject_duplicate" }
  | { action: "unknown_customer" };

const ACTIVE_KIND_STATUSES = new Set(["active", "trialing", "past_due"]);

export function subscriptionUpsertDecision(
  existing: SubscriptionMirrorRow | null,
  snapshot: SubscriptionSnapshot,
  attachUserId: string | null,
): UpsertDecision {
  if (!existing) {
    // FR-26/FR-27: only Checkout attributes a subscription to a user
    // (client_reference_id/metadata). Subscription events for a customer
    // with no mirror row cannot be attributed and are recorded, never
    // applied (unknown_customer).
    return attachUserId
      ? { action: "insert", userId: attachUserId }
      : { action: "unknown_customer" };
  }
  const differentSubscription =
    existing.stripeSubscriptionId !== null &&
    existing.stripeSubscriptionId !== snapshot.subscriptionId;
  if (differentSubscription && ACTIVE_KIND_STATUSES.has(existing.status)) {
    // FR-32/AC-11: a second subscription cannot replace an
    // active/trialing/past_due mirror.
    return { action: "reject_duplicate" };
  }
  return { action: "update" };
}

/** Outcome of one snapshot application. */
export type ApplyOutcome =
  | { outcome: "applied"; userId: string; accessKind: AccessKind }
  | { outcome: "duplicate_subscription_rejected"; userId: string }
  | { outcome: "unknown_customer" };

/**
 * Applies one snapshot: mirror upsert, `payment_failed_at` episode
 * bookkeeping, access-end set/clear, and — on the locked transition —
 * server-side revocation of every session row of the user. Stripe remains
 * authoritative; nothing here invents a state.
 *
 * With `exec` the writes join the CALLER'S transaction (the webhook core's
 * single boundary); without it the whole operation runs in one dedicated
 * transaction.
 */
export function applySubscriptionSnapshot(
  snapshot: SubscriptionSnapshot,
  opts: { now: Date; attachUserId: string | null },
  exec?: DbExecutor,
): Promise<ApplyOutcome> {
  if (exec) {
    return applySubscriptionSnapshotIn(exec, snapshot, opts);
  }
  return getDb().transaction((tx) =>
    applySubscriptionSnapshotIn(tx, snapshot, opts),
  );
}

async function applySubscriptionSnapshotIn(
  exec: DbExecutor,
  snapshot: SubscriptionSnapshot,
  opts: { now: Date; attachUserId: string | null },
): Promise<ApplyOutcome> {
  const existingRows = await exec
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.stripeCustomerId, snapshot.customerId))
    .limit(1);
  const existing = existingRows[0] ? toMirrorRow(existingRows[0]) : null;
  const decision = subscriptionUpsertDecision(
    existing,
    snapshot,
    opts.attachUserId,
  );

  if (decision.action === "unknown_customer") {
    return { outcome: "unknown_customer" as const };
  }
  if (decision.action === "reject_duplicate") {
    return {
      outcome: "duplicate_subscription_rejected" as const,
      userId: (existing as SubscriptionMirrorRow).userId,
    };
  }

  if (decision.action === "insert") {
    const next: MirrorAccessInput = {
      status: snapshot.status,
      currentPeriodEnd: snapshot.currentPeriodEnd,
      paymentFailedAt: snapshot.status === "past_due" ? opts.now : null,
      updatedAt: opts.now,
    };
    const accessKind = mapMirrorAccess(next, opts.now);
    const inserted = await exec
      .insert(subscriptions)
      .values({
        userId: decision.userId,
        stripeCustomerId: snapshot.customerId,
        stripeSubscriptionId: snapshot.subscriptionId,
        priceId: snapshot.priceId ?? "",
        status: snapshot.status,
        currentPeriodEnd: snapshot.currentPeriodEnd,
        cancelAtPeriodEnd: snapshot.cancelAtPeriodEnd,
        paymentFailedAt: next.paymentFailedAt,
        accessEndAt: accessKind === "locked" ? opts.now : null,
        updatedAt: opts.now,
      })
      .returning({ userId: subscriptions.userId });
    if (accessKind === "locked") {
      await exec.execute(
        sql`DELETE FROM "session" WHERE "userId" = ${decision.userId}`,
      );
    }
    return {
      outcome: "applied" as const,
      userId: inserted[0]?.userId ?? decision.userId,
      accessKind,
    };
  }

  // update
  const row = existing as SubscriptionMirrorRow;
  const enteringPastDue =
    snapshot.status === "past_due" && row.status !== "past_due";
  const recovered =
    (snapshot.status === "active" || snapshot.status === "trialing") &&
    row.status !== "active" &&
    row.status !== "trialing";
  // First-failure-of-the-episode semantics (FR-33): entering past_due
  // keeps an already-recorded failure timestamp (invoice.payment_failed
  // may have recorded it first) and records one only when absent; a
  // recovery clears it so the NEXT failure starts a fresh grace.
  const paymentFailedAt = enteringPastDue
    ? (row.paymentFailedAt ?? opts.now)
    : recovered
      ? null
      : row.paymentFailedAt;
  const updated: MirrorAccessInput = {
    status: snapshot.status,
    currentPeriodEnd: snapshot.currentPeriodEnd,
    paymentFailedAt,
    updatedAt: opts.now,
  };
  const accessKind = mapMirrorAccess(updated, opts.now);
  const accessEndAt =
    accessKind === "locked" ? (row.accessEndAt ?? opts.now) : null;
  await exec
    .update(subscriptions)
    .set({
      stripeSubscriptionId: snapshot.subscriptionId,
      priceId: snapshot.priceId ?? row.priceId,
      status: snapshot.status,
      currentPeriodEnd: snapshot.currentPeriodEnd,
      cancelAtPeriodEnd: snapshot.cancelAtPeriodEnd,
      paymentFailedAt,
      accessEndAt,
      updatedAt: opts.now,
    })
    .where(eq(subscriptions.userId, row.userId));
  if (accessKind === "locked" && row.accessEndAt === null) {
    // The transition to locked: durable timestamp + server-side session
    // revocation in the SAME transaction (FR-11/FR-25/FR-27).
    await exec.execute(
      sql`DELETE FROM "session" WHERE "userId" = ${row.userId}`,
    );
  }
  return { outcome: "applied" as const, userId: row.userId, accessKind };
}

/**
 * Sets `payment_failed_at` for the subscription's mirror when it is not
 * already recorded (the FIRST failed renewal of the current episode,
 * FR-33). Unmatched subscription ids are recorded, never invented.
 * With `exec` the write joins the caller's transaction; without it the
 * operation runs in one dedicated transaction.
 */
export function markPaymentFailed(
  subscriptionId: string,
  now: Date,
  exec?: DbExecutor,
): Promise<{ outcome: "recorded" | "unknown_subscription" }> {
  if (exec) {
    return markPaymentFailedIn(exec, subscriptionId, now);
  }
  return getDb().transaction((tx) =>
    markPaymentFailedIn(tx, subscriptionId, now),
  );
}

async function markPaymentFailedIn(
  exec: DbExecutor,
  subscriptionId: string,
  now: Date,
): Promise<{ outcome: "recorded" | "unknown_subscription" }> {
  const rows = await exec
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.stripeSubscriptionId, subscriptionId))
    .limit(1);
  const row = rows[0];
  if (!row) {
    return { outcome: "unknown_subscription" as const };
  }
  await exec
    .update(subscriptions)
    .set({
      paymentFailedAt: row.paymentFailedAt ?? now,
      updatedAt: now,
    })
    .where(eq(subscriptions.userId, row.userId));
  return { outcome: "recorded" as const };
}

/**
 * Applies `invoice.paid`: clears the failed-renewal timestamp and, when
 * the invoice line carries a period end, refreshes the paid period
 * (item-level period data on the invoice line). The authoritative status
 * still arrives via `customer.subscription.*`. With `exec` the write joins
 * the caller's transaction; without it the operation runs in one dedicated
 * transaction.
 */
export function applyInvoicePaid(
  subscriptionId: string,
  periodEnd: Date | null,
  now: Date,
  exec?: DbExecutor,
): Promise<{ outcome: "recorded" | "unknown_subscription" }> {
  if (exec) {
    return applyInvoicePaidIn(exec, subscriptionId, periodEnd, now);
  }
  return getDb().transaction((tx) =>
    applyInvoicePaidIn(tx, subscriptionId, periodEnd, now),
  );
}

async function applyInvoicePaidIn(
  exec: DbExecutor,
  subscriptionId: string,
  periodEnd: Date | null,
  now: Date,
): Promise<{ outcome: "recorded" | "unknown_subscription" }> {
  const rows = await exec
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.stripeSubscriptionId, subscriptionId))
    .limit(1);
  const row = rows[0];
  if (!row) {
    return { outcome: "unknown_subscription" as const };
  }
  await exec
    .update(subscriptions)
    .set({
      paymentFailedAt: null,
      currentPeriodEnd: periodEnd ?? row.currentPeriodEnd,
      updatedAt: now,
    })
    .where(eq(subscriptions.userId, row.userId));
  return { outcome: "recorded" as const };
}

/**
 * The locally-observed locked transition (period end or grace expiry
 * computed from the mirror without a webhook): sets the access-end
 * timestamp once and revokes every session row in one transaction.
 * Returns true when THIS call performed the transition.
 */
export async function ensureLockedTransition(
  userId: string,
  now: Date,
): Promise<boolean> {
  const db = getDb();
  return db.transaction(async (tx) => {
    const updated = await tx
      .update(subscriptions)
      .set({ accessEndAt: now, updatedAt: now })
      .where(
        sql`${subscriptions.userId} = ${userId} and ${subscriptions.accessEndAt} is null`,
      )
      .returning({ userId: subscriptions.userId });
    if (updated.length === 0) {
      return false;
    }
    await tx.execute(sql`DELETE FROM "session" WHERE "userId" = ${userId}`);
    return true;
  });
}

/** Clears the access-end timestamp when access returns (resubscription). */
export async function clearAccessEnd(userId: string, now: Date): Promise<void> {
  const db = getDb();
  await db
    .update(subscriptions)
    .set({ accessEndAt: null, updatedAt: now })
    .where(
      sql`${subscriptions.userId} = ${userId} and ${subscriptions.accessEndAt} is not null`,
    );
}

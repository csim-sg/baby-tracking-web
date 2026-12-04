/**
 * Cloud locked/non-paying account retention purge core (issue #31; FR-36;
 * TR-08; AC-10/AC-12/AC-14/AC-16; OD-02; ADR-002 §5/§6).
 *
 * Policy (SPEC-002 FR-36 / OD-02):
 * - Cloud mode ONLY: self-host has no Toddlebook subscription and is NEVER
 *   purged; an unknown/missing mode fails closed without touching any row.
 * - Eligibility predicate:
 *     1. `subscription.access_end_at IS NOT NULL` (set once by #29 when
 *        access ends, cleared if access returns);
 *     2. `now >= ((access_end_at AT TIME ZONE 'UTC') + INTERVAL '2 months') AT TIME ZONE 'UTC'`
 *        (two UTC calendar months with PostgreSQL month-end clamping, e.g.
 *        Dec 31 + 2 months -> Feb 28 / Feb 29 in leap years, Jul 31 -> Sep 30,
 *        Jan 31 -> Mar 31);
 *     3. Defense-in-depth verification that `mapMirrorAccess(row, now) === "locked"`,
 *        so active, `trialing`, in-grace `past_due`, `incomplete`, and
 *        never-subscribed accounts can NEVER be selected or deleted.
 * - Ordering per user, inside ONE deletion transaction (PR #72 review P1).
 *   The snapshot that selected the account is only a hint: a webhook may
 *   have recovered the subscription or re-pointed the mirror since. So
 *   `hardDeleteUserAccount` runs `lockMirrorAndCancelSubscription` as the
 *   FIRST statement of its transaction, which locks the mirror row
 *   `FOR UPDATE`, re-reads it, and
 *     1. revalidates eligibility on the LOCKED row — any change since
 *        selection skips the user with nothing canceled and nothing deleted;
 *     2. cancels the non-terminal Stripe subscription the LOCKED row names
 *        (never the selection snapshot's). If cancellation fails the
 *        transaction rolls back: every row stays intact, the retryable
 *        failure counter increments, and the batch continues;
 *     3. lets the local hard-delete run in that same transaction while the
 *        lock is still held, so no webhook can change the mirror between the
 *        cancellation decision and the deletion. No partial owner data can
 *        remain.
 * - Dry-run (`dryRun: true`) makes NO Stripe calls, takes NO locks, and makes
 *   NO database writes.
 * - Batch size is bounded (`1..MAX_PURGE_BATCH_LIMIT`).
 * - Structured output records counts and command outcomes ONLY — never child
 *   data, emails, user IDs, tokens, or Stripe payloads (FR-38; AC-16).
 *
 * Uses explicit `.ts` relative extensions so Node `--experimental-strip-types`
 * can load it directly from `scripts/purge-locked-accounts.mjs`.
 */

import type { Pool } from "pg";
import { mapMirrorAccess } from "./access-mapping.ts";
import {
  isNonTerminalSubscriptionStatus,
  lockMirrorAndCancelSubscription,
  SUBSCRIPTION_MIRROR_COLUMNS,
  toSubscriptionMirror,
  type LockedMirrorCancelOutcome,
  type LockedSubscriptionMirror,
  type RawSubscriptionMirrorRow,
  type StripeSubscriptionCanceller,
} from "./cancel-subscription.ts";
import { hardDeleteUserAccount } from "../care/account-delete.ts";
import { parseRuntimeConfig } from "../runtime-config.ts";

/** FR-36 / OD-02: locked/non-paying retention window in calendar months. */
export const RETENTION_MONTHS = 2;

/** Default bounded batch size per one-shot purge invocation. */
export const DEFAULT_PURGE_BATCH_LIMIT = 100;

/** Upper bound on a single one-shot batch size. */
export const MAX_PURGE_BATCH_LIMIT = 1000;

const ISO_UTC_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

/**
 * Adds whole calendar months in UTC, clamping the day of month to the target
 * month's last calendar day (exact match to PostgreSQL UTC
 * `(ts AT TIME ZONE 'UTC' + INTERVAL '2 months') AT TIME ZONE 'UTC'`).
 * Preserves hours, minutes, seconds, and milliseconds.
 */
export function addCalendarMonthsUtc(anchor: Date, months: number): Date {
  const startYear = anchor.getUTCFullYear();
  const startMonth = anchor.getUTCMonth();
  const totalMonths = startYear * 12 + startMonth + months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12;
  const lastDayOfTargetMonth = new Date(
    Date.UTC(targetYear, targetMonth + 1, 0),
  ).getUTCDate();
  const clampedDay = Math.min(anchor.getUTCDate(), lastDayOfTargetMonth);
  return new Date(
    Date.UTC(
      targetYear,
      targetMonth,
      clampedDay,
      anchor.getUTCHours(),
      anchor.getUTCMinutes(),
      anchor.getUTCSeconds(),
      anchor.getUTCMilliseconds(),
    ),
  );
}

/** Computes the exact UTC instant when a locked user becomes eligible for purge. */
export function retentionPurgeAt(accessEndAt: Date): Date {
  return addCalendarMonthsUtc(accessEndAt, RETENTION_MONTHS);
}

/** True when `now` is at or after `accessEndAt + 2 UTC calendar months`. */
export function isRetentionWindowElapsed(accessEndAt: Date, now: Date): boolean {
  return now.getTime() >= retentionPurgeAt(accessEndAt).getTime();
}

/** Validates a batch limit value (`1..MAX_PURGE_BATCH_LIMIT`). */
export function parsePurgeBatchLimit(
  raw: unknown,
): { ok: true; value: number } | { ok: false; message: string } {
  const num =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^\d+$/.test(raw.trim())
        ? Number.parseInt(raw.trim(), 10)
        : Number.NaN;
  if (
    !Number.isInteger(num) ||
    num < 1 ||
    num > MAX_PURGE_BATCH_LIMIT
  ) {
    return {
      ok: false,
      message: `limit must be an integer between 1 and ${MAX_PURGE_BATCH_LIMIT}`,
    };
  }
  return { ok: true, value: num };
}

/**
 * Strictly parses an ISO-8601 UTC instant (`YYYY-MM-DDTHH:mm:ssZ` or
 * `YYYY-MM-DDTHH:mm:ss.sssZ`), rejecting non-UTC offsets and calendar-invalid
 * rollover strings like `2026-02-30T00:00:00Z`.
 */
export function parsePurgeNow(
  raw: string,
): { ok: true; value: Date } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!ISO_UTC_PATTERN.test(trimmed)) {
    return {
      ok: false,
      message:
        "now must be an ISO-8601 UTC instant (YYYY-MM-DDTHH:mm:ssZ or YYYY-MM-DDTHH:mm:ss.sssZ)",
    };
  }
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) {
    return { ok: false, message: "now is not a valid UTC timestamp" };
  }
  const parsed = new Date(ms);
  const normalizedInput = trimmed.includes(".")
    ? trimmed
    : trimmed.replace(/Z$/, ".000Z");
  if (parsed.toISOString() !== normalizedInput) {
    return { ok: false, message: "now is not a valid calendar date" };
  }
  return { ok: true, value: parsed };
}

export type PurgeCandidateRow = LockedSubscriptionMirror & {
  userId: string;
};

export type CandidateEligibility =
  | { eligible: true }
  | {
      eligible: false;
      reason: "missing_access_end" | "within_retention_window" | "not_locked";
    };

/**
 * Pure defense-in-depth eligibility predicate for one subscription mirror row.
 * Active, `trialing`, in-grace `past_due`, and `incomplete` rows NEVER pass.
 * Evaluated on the selection snapshot as a pre-filter and again on the LOCKED
 * row, where it is the decision.
 */
export function isCandidateEligibleForPurge(
  row: LockedSubscriptionMirror,
  now: Date,
): CandidateEligibility {
  if (row.accessEndAt === null) {
    return { eligible: false, reason: "missing_access_end" };
  }
  if (mapMirrorAccess(row, now) !== "locked") {
    return { eligible: false, reason: "not_locked" };
  }
  if (!isRetentionWindowElapsed(row.accessEndAt, now)) {
    return { eligible: false, reason: "within_retention_window" };
  }
  return { eligible: true };
}

export type RetentionPurgeCounts = {
  selected: number;
  deleted: number;
  wouldDelete: number;
  wouldCancelStripe: number;
  stripeCanceled: number;
  stripeAlreadyCanceled: number;
  stripeAlreadyTerminal: number;
  skippedNotLocked: number;
  skippedCancelFailed: number;
  skippedDbFailed: number;
  skippedChanged: number;
};

export type RetentionPurgeOutcome =
  | "completed"
  | "dry_run_ok"
  | "completed_with_failures"
  | "noop_selfhost"
  | "aborted_invalid_mode"
  | "aborted_missing_stripe_config";

export type RetentionPurgeSummary = {
  ok: boolean;
  outcome: RetentionPurgeOutcome;
  mode: "cloud" | "selfhost" | "unknown";
  dryRun: boolean;
  cutoffNow: string;
  batchLimit: number;
  hasMore: boolean;
  counts: RetentionPurgeCounts;
};

export type RetentionPurgeOptions = {
  pool: Pool;
  /** Controlled clock for tests; defaults to live wall clock. */
  now?: Date;
  /** When true, performs NO Stripe calls and NO database deletes. */
  dryRun?: boolean;
  /** Bounded per-run candidate limit (1..MAX_PURGE_BATCH_LIMIT). */
  limit?: number;
  /** Environment snapshot; defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Injectable Stripe cancellation seam for tests (never exposed over HTTP). */
  cancelSubscription?: StripeSubscriptionCanceller;
};

function zeroCounts(): RetentionPurgeCounts {
  return {
    selected: 0,
    deleted: 0,
    wouldDelete: 0,
    wouldCancelStripe: 0,
    stripeCanceled: 0,
    stripeAlreadyCanceled: 0,
    stripeAlreadyTerminal: 0,
    skippedNotLocked: 0,
    skippedCancelFailed: 0,
    skippedDbFailed: 0,
    skippedChanged: 0,
  };
}

type RawSubscriptionRow = RawSubscriptionMirrorRow & { user_id: string };

function toCandidateRow(raw: RawSubscriptionRow): PurgeCandidateRow {
  return { userId: raw.user_id, ...toSubscriptionMirror(raw) };
}

/**
 * Executes one bounded, idempotent locked-account retention purge batch.
 * Never logs or returns user identifiers, emails, child data, tokens, or
 * Stripe payloads.
 */
export async function runRetentionPurge(
  options: RetentionPurgeOptions,
): Promise<RetentionPurgeSummary> {
  const now = options.now ?? new Date();
  const dryRun = options.dryRun === true;
  const parsedLimit = parsePurgeBatchLimit(
    options.limit ?? DEFAULT_PURGE_BATCH_LIMIT,
  );
  if (!parsedLimit.ok) {
    throw new RangeError(parsedLimit.message);
  }
  const batchLimit = parsedLimit.value;
  const env = options.env ?? process.env;
  const counts = zeroCounts();

  const runtime = parseRuntimeConfig(env);
  if (!runtime.mode.known) {
    return {
      ok: false,
      outcome: "aborted_invalid_mode",
      mode: "unknown",
      dryRun,
      cutoffNow: now.toISOString(),
      batchLimit,
      hasMore: false,
      counts,
    };
  }
  if (runtime.mode.value === "selfhost") {
    return {
      ok: true,
      outcome: "noop_selfhost",
      mode: "selfhost",
      dryRun,
      cutoffNow: now.toISOString(),
      batchLimit,
      hasMore: false,
      counts,
    };
  }

  // Cloud real run requires Stripe configuration (unless a test canceller is
  // injected) so non-terminal subscriptions can never silently skip cancel.
  if (
    !dryRun &&
    !options.cancelSubscription &&
    (env.STRIPE_SECRET_KEY ?? "").trim() === ""
  ) {
    return {
      ok: false,
      outcome: "aborted_missing_stripe_config",
      mode: "cloud",
      dryRun,
      cutoffNow: now.toISOString(),
      batchLimit,
      hasMore: false,
      counts,
    };
  }

  // Candidate hint only: fetch limit + 1 rows in deterministic
  // oldest-access-end order so we know whether additional eligible rows
  // remain beyond this bounded batch. Nothing here decides anything — each
  // account's eligibility and the subscription to cancel are decided on the
  // LOCKED mirror row inside its own deletion transaction.
  const selectedResult = await options.pool.query<RawSubscriptionRow>(
    `SELECT "user_id", ${SUBSCRIPTION_MIRROR_COLUMNS}
     FROM "subscription"
     WHERE "access_end_at" IS NOT NULL
       AND $1::timestamptz >= (("access_end_at" AT TIME ZONE 'UTC') + INTERVAL '2 months') AT TIME ZONE 'UTC'
     ORDER BY "access_end_at" ASC, "user_id" ASC
     LIMIT $2`,
    [now.toISOString(), batchLimit + 1],
  );

  const hasMore = selectedResult.rows.length > batchLimit;
  const batch = selectedResult.rows
    .slice(0, batchLimit)
    .map(toCandidateRow);
  counts.selected = batch.length;

  for (const candidate of batch) {
    const eligibility = isCandidateEligibleForPurge(candidate, now);
    if (!eligibility.eligible) {
      counts.skippedNotLocked += 1;
      continue;
    }

    const needsStripeCancel =
      candidate.stripeSubscriptionId !== null &&
      candidate.stripeSubscriptionId.trim() !== "" &&
      isNonTerminalSubscriptionStatus(candidate.status);

    if (dryRun) {
      counts.wouldDelete += 1;
      if (needsStripeCancel) {
        counts.wouldCancelStripe += 1;
      }
      continue;
    }

    // Real run: ONE deletion transaction per account. Its first statement
    // locks and revalidates the mirror row and cancels the subscription the
    // LOCKED row names; the local deletes follow in that same transaction.
    const guard: { outcome?: LockedMirrorCancelOutcome } = {};
    let deleted = false;
    let dbFailed = false;
    try {
      deleted = (
        await hardDeleteUserAccount(candidate.userId, {
          pool: options.pool,
          beforeDelete: async (client) => {
            guard.outcome = await lockMirrorAndCancelSubscription(
              client,
              candidate.userId,
              {
                isEligible: (mirror) =>
                  mirror !== null &&
                  isCandidateEligibleForPurge(mirror, now).eligible,
                cancelSubscription: options.cancelSubscription,
              },
            );
            return guard.outcome.ok;
          },
        })
      ).deleted;
    } catch {
      dbFailed = true;
    }

    // A Stripe cancellation that happened is reported even when the local
    // deletion then failed and rolled back for retry.
    const outcome = guard.outcome;
    if (outcome?.ok) {
      if (outcome.action === "canceled") {
        counts.stripeCanceled += 1;
      } else if (outcome.action === "already_canceled_in_stripe") {
        counts.stripeAlreadyCanceled += 1;
      } else if (outcome.action === "already_terminal") {
        counts.stripeAlreadyTerminal += 1;
      }
    }

    if (deleted) {
      counts.deleted += 1;
    } else if (dbFailed) {
      counts.skippedDbFailed += 1;
    } else if (outcome && !outcome.ok && outcome.reason === "cancel_failed") {
      // Leave every local row intact and retry on the next run (FR-10/AC-14).
      counts.skippedCancelFailed += 1;
    } else {
      // The locked mirror no longer selects this account: it recovered,
      // changed since selection, or was already purged by another run.
      counts.skippedChanged += 1;
    }
  }

  if (dryRun) {
    return {
      ok: true,
      outcome: "dry_run_ok",
      mode: "cloud",
      dryRun: true,
      cutoffNow: now.toISOString(),
      batchLimit,
      hasMore,
      counts,
    };
  }

  const hasFailures =
    counts.skippedCancelFailed > 0 || counts.skippedDbFailed > 0;
  return {
    ok: !hasFailures,
    outcome: hasFailures ? "completed_with_failures" : "completed",
    mode: "cloud",
    dryRun: false,
    cutoffNow: now.toISOString(),
    batchLimit,
    hasMore,
    counts,
  };
}

/**
 * Formats one structured JSON log line for purge output (FR-38; AC-14/AC-16).
 * Contains counts and command outcomes ONLY — never emails, child data, user
 * IDs, tokens, or Stripe payloads.
 */
export function formatPurgeLogRecord(
  summary: RetentionPurgeSummary,
  timestamp: Date = new Date(),
): string {
  return JSON.stringify({
    timestamp: timestamp.toISOString(),
    level: summary.ok ? "info" : "error",
    event: "retention.purge",
    mode: summary.mode,
    dry_run: summary.dryRun,
    cutoff_now: summary.cutoffNow,
    batch_limit: summary.batchLimit,
    has_more: summary.hasMore,
    outcome: summary.outcome,
    counts: {
      selected: summary.counts.selected,
      deleted: summary.counts.deleted,
      would_delete: summary.counts.wouldDelete,
      would_cancel_stripe: summary.counts.wouldCancelStripe,
      stripe_canceled: summary.counts.stripeCanceled,
      stripe_already_canceled: summary.counts.stripeAlreadyCanceled,
      stripe_already_terminal: summary.counts.stripeAlreadyTerminal,
      skipped_not_locked: summary.counts.skippedNotLocked,
      skipped_cancel_failed: summary.counts.skippedCancelFailed,
      skipped_db_failed: summary.counts.skippedDbFailed,
      skipped_changed: summary.counts.skippedChanged,
    },
  });
}

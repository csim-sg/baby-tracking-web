// Unit tests for account deletion and locked-account retention (issue #31;
// AC-10/AC-12/AC-14/AC-16; FR-10/FR-11/FR-36/FR-38; TR-08). DB-less; runs in
// the CI unit job.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  ACCOUNT_DELETE_CONFIRMATION,
  isSessionRecentlyAuthenticated,
  parseAccountDeleteInput,
  RECENT_AUTH_WINDOW_MS,
} from "../../src/server/auth/account-delete";
import {
  cancelSubscriptionBeforeDelete,
  isAlreadyCanceledStripeError,
  isNonTerminalSubscriptionStatus,
} from "../../src/server/billing/cancel-subscription";
import {
  addCalendarMonthsUtc,
  formatPurgeLogRecord,
  isCandidateEligibleForPurge,
  isRetentionWindowElapsed,
  MAX_PURGE_BATCH_LIMIT,
  parsePurgeBatchLimit,
  parsePurgeNow,
  retentionPurgeAt,
  type PurgeCandidateRow,
  type RetentionPurgeSummary,
} from "../../src/server/billing/retention-purge";

describe("two-month UTC calendar retention boundary (FR-36; AC-14)", () => {
  it("clamps month-end anchors consistently in non-leap and leap years", () => {
    // Non-leap year: Dec 31 + 2 months -> Feb 28
    expect(
      retentionPurgeAt(new Date("2026-12-31T12:34:56.789Z")).toISOString(),
    ).toBe("2027-02-28T12:34:56.789Z");
    // Leap year: Dec 31 + 2 months -> Feb 29
    expect(
      retentionPurgeAt(new Date("2027-12-31T12:34:56.789Z")).toISOString(),
    ).toBe("2028-02-29T12:34:56.789Z");
    // 31-day -> 30-day clamping: Jul 31 -> Sep 30
    expect(
      retentionPurgeAt(new Date("2026-07-31T00:00:00.000Z")).toISOString(),
    ).toBe("2026-09-30T00:00:00.000Z");
    // 31-day -> 31-day preserved: Jan 31 -> Mar 31
    expect(
      retentionPurgeAt(new Date("2026-01-31T23:59:59.000Z")).toISOString(),
    ).toBe("2026-03-31T23:59:59.000Z");
    // Short month does NOT inflate: Feb 28 -> Apr 28, Feb 29 -> Apr 29
    expect(
      retentionPurgeAt(new Date("2026-02-28T08:00:00.000Z")).toISOString(),
    ).toBe("2026-04-28T08:00:00.000Z");
    expect(
      retentionPurgeAt(new Date("2028-02-29T08:00:00.000Z")).toISOString(),
    ).toBe("2028-04-29T08:00:00.000Z");
    expect(
      addCalendarMonthsUtc(new Date("2026-11-30T00:00:00.000Z"), 2).toISOString(),
    ).toBe("2027-01-30T00:00:00.000Z");
  });

  it("retains at boundary - 1 ms and selects at boundary and boundary + 1 ms", () => {
    const accessEnd = new Date("2026-12-31T12:00:00.000Z");
    expect(
      isRetentionWindowElapsed(accessEnd, new Date("2027-02-28T11:59:59.999Z")),
    ).toBe(false);
    expect(
      isRetentionWindowElapsed(accessEnd, new Date("2027-02-28T12:00:00.000Z")),
    ).toBe(true);
    expect(
      isRetentionWindowElapsed(accessEnd, new Date("2027-02-28T12:00:00.001Z")),
    ).toBe(true);
  });
});

describe("purge candidate defense-in-depth eligibility (AC-10/AC-14)", () => {
  const now = new Date("2027-03-01T00:00:00.000Z");
  const oldAnchor = new Date("2026-12-31T00:00:00.000Z");

  function candidate(overrides: Partial<PurgeCandidateRow>): PurgeCandidateRow {
    return {
      userId: "user-1",
      stripeSubscriptionId: "sub_123",
      status: "canceled",
      currentPeriodEnd: new Date("2026-12-31T00:00:00.000Z"),
      paymentFailedAt: null,
      accessEndAt: oldAnchor,
      updatedAt: oldAnchor,
      ...overrides,
    };
  }

  it("rejects null accessEndAt, active, trialing, in-grace past_due, and incomplete", () => {
    expect(isCandidateEligibleForPurge(candidate({ accessEndAt: null }), now)).toEqual({
      eligible: false,
      reason: "missing_access_end",
    });
    expect(
      isCandidateEligibleForPurge(
        candidate({
          status: "active",
          currentPeriodEnd: new Date("2027-04-01T00:00:00.000Z"),
        }),
        now,
      ),
    ).toEqual({ eligible: false, reason: "not_locked" });
    expect(
      isCandidateEligibleForPurge(
        candidate({
          status: "trialing",
          currentPeriodEnd: new Date("2027-04-01T00:00:00.000Z"),
        }),
        now,
      ),
    ).toEqual({ eligible: false, reason: "not_locked" });
    expect(
      isCandidateEligibleForPurge(
        candidate({
          status: "past_due",
          paymentFailedAt: new Date("2027-02-25T00:00:00.000Z"),
        }),
        now,
      ),
    ).toEqual({ eligible: false, reason: "not_locked" });
    expect(
      isCandidateEligibleForPurge(candidate({ status: "incomplete" }), now),
    ).toEqual({ eligible: false, reason: "not_locked" });
  });

  it("rejects locked rows still inside the two-month retention window", () => {
    expect(
      isCandidateEligibleForPurge(
        candidate({ accessEndAt: new Date("2027-01-02T00:00:00.000Z") }),
        now,
      ),
    ).toEqual({ eligible: false, reason: "within_retention_window" });
  });

  it("accepts locked statuses once two calendar months have elapsed", () => {
    for (const status of ["canceled", "unpaid", "incomplete_expired", "paused"]) {
      expect(isCandidateEligibleForPurge(candidate({ status }), now)).toEqual({
        eligible: true,
      });
    }
    // past_due after the 7-day grace window
    expect(
      isCandidateEligibleForPurge(
        candidate({
          status: "past_due",
          paymentFailedAt: new Date("2026-12-20T00:00:00.000Z"),
        }),
        now,
      ),
    ).toEqual({ eligible: true });
  });
});

describe("Stripe non-terminal subscription cancellation helper (FR-10; AC-14)", () => {
  it("classifies terminal vs non-terminal statuses fail-closed", () => {
    expect(isNonTerminalSubscriptionStatus("canceled")).toBe(false);
    expect(isNonTerminalSubscriptionStatus("incomplete_expired")).toBe(false);
    for (const status of [
      "active",
      "trialing",
      "past_due",
      "unpaid",
      "paused",
      "incomplete",
      "some_future_stripe_status",
    ]) {
      expect(isNonTerminalSubscriptionStatus(status)).toBe(true);
    }
  });

  it("skips Stripe for missing/terminal subscriptions and cancels non-terminal ones", async () => {
    const mockCancel = vi.fn(async () => {});

    expect(await cancelSubscriptionBeforeDelete(null, mockCancel)).toEqual({
      ok: true,
      action: "no_subscription",
    });
    expect(
      await cancelSubscriptionBeforeDelete(
        { status: "active", stripeSubscriptionId: null },
        mockCancel,
      ),
    ).toEqual({ ok: true, action: "no_subscription" });
    expect(
      await cancelSubscriptionBeforeDelete(
        { status: "canceled", stripeSubscriptionId: "sub_term" },
        mockCancel,
      ),
    ).toEqual({ ok: true, action: "already_terminal" });
    expect(mockCancel).not.toHaveBeenCalled();

    expect(
      await cancelSubscriptionBeforeDelete(
        { status: "active", stripeSubscriptionId: "sub_live" },
        mockCancel,
      ),
    ).toEqual({ ok: true, action: "canceled" });
    expect(mockCancel).toHaveBeenCalledWith("sub_live");
  });

  it("treats already-canceled/missing Stripe invalid-request errors as idempotent and fails closed on outages", async () => {
    expect(
      isAlreadyCanceledStripeError({
        type: "StripeInvalidRequestError",
        code: "resource_missing",
        statusCode: 404,
      }),
    ).toBe(true);
    expect(
      isAlreadyCanceledStripeError({
        type: "StripeInvalidRequestError",
        message: "You cannot cancel a subscription that is already canceled.",
      }),
    ).toBe(true);
    expect(
      isAlreadyCanceledStripeError({
        type: "StripeAPIError",
        statusCode: 500,
      }),
    ).toBe(false);
    expect(
      isAlreadyCanceledStripeError({
        type: "StripeAuthenticationError",
        statusCode: 401,
      }),
    ).toBe(false);

    const alreadyCanceledResult = await cancelSubscriptionBeforeDelete(
      { status: "past_due", stripeSubscriptionId: "sub_gone" },
      async () => {
        throw {
          type: "StripeInvalidRequestError",
          code: "resource_missing",
          statusCode: 404,
        };
      },
    );
    expect(alreadyCanceledResult).toEqual({
      ok: true,
      action: "already_canceled_in_stripe",
    });

    const outageResult = await cancelSubscriptionBeforeDelete(
      { status: "active", stripeSubscriptionId: "sub_fail" },
      async () => {
        throw new Error("Stripe 503 outage");
      },
    );
    expect(outageResult).toEqual({ ok: false, reason: "cancel_failed" });
  });
});

describe("re-authentication window and strict input validation (FR-10)", () => {
  it("enforces the exact 15-minute session authentication window", () => {
    const base = new Date("2026-12-04T10:00:00.000Z");
    expect(isSessionRecentlyAuthenticated(base, base)).toBe(true);
    expect(
      isSessionRecentlyAuthenticated(
        base,
        new Date(base.getTime() + RECENT_AUTH_WINDOW_MS),
      ),
    ).toBe(true);
    expect(
      isSessionRecentlyAuthenticated(
        base,
        new Date(base.getTime() + RECENT_AUTH_WINDOW_MS + 1),
      ),
    ).toBe(false);
    expect(
      isSessionRecentlyAuthenticated(
        new Date(base.getTime() + 1000),
        base,
      ),
    ).toBe(false);
  });

  it("validates confirmation and rejects unknown fields", () => {
    expect(parseAccountDeleteInput({ confirm: ACCOUNT_DELETE_CONFIRMATION })).toEqual({
      ok: true,
      value: { confirm: "DELETE", password: undefined },
    });
    expect(
      parseAccountDeleteInput({ confirm: " DELETE ", password: "secret-password" }),
    ).toEqual({
      ok: true,
      value: { confirm: "DELETE", password: "secret-password" },
    });
    const wrongConfirm = parseAccountDeleteInput({ confirm: "delete" });
    expect(wrongConfirm.ok).toBe(false);

    const extraField = parseAccountDeleteInput({
      confirm: "DELETE",
      unexpected: true,
    });
    expect(extraField.ok).toBe(false);

    const badPasswordType = parseAccountDeleteInput({
      confirm: "DELETE",
      password: 12345,
    });
    expect(badPasswordType.ok).toBe(false);
  });
});

describe("CLI parsers, log hygiene, and care-boundary guards (FR-38; ARCH-002)", () => {
  it("validates batch limits and strict UTC --now timestamps", () => {
    expect(parsePurgeBatchLimit(1)).toEqual({ ok: true, value: 1 });
    expect(parsePurgeBatchLimit(MAX_PURGE_BATCH_LIMIT)).toEqual({
      ok: true,
      value: MAX_PURGE_BATCH_LIMIT,
    });
    expect(parsePurgeBatchLimit("50")).toEqual({ ok: true, value: 50 });
    expect(parsePurgeBatchLimit(0).ok).toBe(false);
    expect(parsePurgeBatchLimit(-5).ok).toBe(false);
    expect(parsePurgeBatchLimit(MAX_PURGE_BATCH_LIMIT + 1).ok).toBe(false);
    expect(parsePurgeBatchLimit("12.5").ok).toBe(false);

    expect(parsePurgeNow("2027-02-28T12:00:00Z").ok).toBe(true);
    expect(parsePurgeNow("2027-02-28T12:00:00.000Z").ok).toBe(true);
    // Rejects calendar rollover and non-UTC offsets
    expect(parsePurgeNow("2026-02-30T00:00:00Z").ok).toBe(false);
    expect(parsePurgeNow("2027-02-28T12:00:00+08:00").ok).toBe(false);
    expect(parsePurgeNow("2027-02-28").ok).toBe(false);
  });

  it("formats structured purge logs with counts and outcomes only", () => {
    const summary: RetentionPurgeSummary = {
      ok: true,
      outcome: "dry_run_ok",
      mode: "cloud",
      dryRun: true,
      cutoffNow: "2027-02-28T12:00:00.000Z",
      batchLimit: 50,
      hasMore: false,
      counts: {
        selected: 2,
        deleted: 0,
        wouldDelete: 2,
        wouldCancelStripe: 1,
        stripeCanceled: 0,
        stripeAlreadyCanceled: 0,
        stripeAlreadyTerminal: 0,
        skippedNotLocked: 0,
        skippedCancelFailed: 0,
        skippedDbFailed: 0,
        skippedChanged: 0,
      },
    };
    const parsed = JSON.parse(
      formatPurgeLogRecord(summary, new Date("2027-02-28T12:00:01.000Z")),
    ) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual([
      "batch_limit",
      "counts",
      "cutoff_now",
      "dry_run",
      "event",
      "has_more",
      "level",
      "mode",
      "outcome",
      "timestamp",
    ]);
    expect(parsed.event).toBe("retention.purge");
    expect(parsed.outcome).toBe("dry_run_ok");
  });

  it("care local hard-delete service imports no Stripe, billing, mode, or marketing modules", () => {
    const source = readFileSync(
      join("src", "server", "care", "account-delete.ts"),
      "utf8",
    );
    const imports = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map(
      (m) => m[1] as string,
    );
    const forbidden = imports.filter((spec) =>
      /stripe|billing|runtime-config|marketing/.test(spec),
    );
    expect(forbidden).toEqual([]);
  });
});

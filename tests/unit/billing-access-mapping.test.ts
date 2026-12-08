// Unit tests for the one server-side status-to-access mapping (issue #29;
// FR-33; OD-01; AC-10). PURE — controlled clock, no database, no Stripe,
// no mode. The boundaries proven here are exactly the ones AC-10 names:
// the seven-day failed-renewal grace and the paid-period end.
import { describe, expect, it } from "vitest";

import {
  FAILED_RENEWAL_GRACE_MS,
  MIRROR_STALENESS_MS,
  mapMirrorAccess,
  mirrorIsStale,
} from "../../src/server/billing/access-mapping";

const NOW = new Date("2026-11-29T12:00:00.000Z");

function row(overrides: {
  status: string;
  currentPeriodEnd?: Date | null;
  paymentFailedAt?: Date | null;
  updatedAt?: Date;
}) {
  return {
    status: overrides.status,
    currentPeriodEnd: overrides.currentPeriodEnd ?? null,
    paymentFailedAt: overrides.paymentFailedAt ?? null,
    updatedAt: overrides.updatedAt ?? NOW,
  };
}

describe("mapMirrorAccess (FR-33 status mapping; controlled clock)", () => {
  it("active/trialing grant full while the paid period is live", () => {
    const future = new Date(NOW.getTime() + 1000);
    expect(
      mapMirrorAccess(row({ status: "active", currentPeriodEnd: future }), NOW),
    ).toBe("full");
    expect(
      mapMirrorAccess(
        row({ status: "trialing", currentPeriodEnd: future }),
        NOW,
      ),
    ).toBe("full");
    // No period end recorded yet (fresh subscription): full, never invented
    // as expired.
    expect(mapMirrorAccess(row({ status: "active" }), NOW)).toBe("full");
  });

  it("active/trialing lock when the paid period ends — exactly at the boundary", () => {
    const periodEnd = new Date(NOW.getTime() - 1);
    expect(
      mapMirrorAccess(
        row({ status: "active", currentPeriodEnd: periodEnd }),
        NOW,
      ),
    ).toBe("locked");
    // Exactly at current_period_end the paid period is over (inclusive).
    const exact = new Date(NOW.getTime());
    expect(
      mapMirrorAccess(row({ status: "active", currentPeriodEnd: exact }), NOW),
    ).toBe("locked");
    // One millisecond before the boundary access is still granted.
    const justBefore = new Date(NOW.getTime() + 1);
    expect(
      mapMirrorAccess(
        row({ status: "active", currentPeriodEnd: justBefore }),
        NOW,
      ),
    ).toBe("full");
    // cancel_at_period_end is informational and not part of the mapping
    // input: the same period-end rule implements "full through
    // current_period_end, then locked" with or without the flag.
  });

  it("past_due keeps full access within the seven-day grace — exact boundaries", () => {
    const failedAt = new Date(NOW.getTime() - FAILED_RENEWAL_GRACE_MS + 1);
    expect(
      mapMirrorAccess(
        row({ status: "past_due", paymentFailedAt: failedAt }),
        NOW,
      ),
    ).toBe("full");
    // Exactly seven days after the first failed renewal the grace is over.
    const exactGraceEnd = new Date(NOW.getTime() - FAILED_RENEWAL_GRACE_MS);
    expect(
      mapMirrorAccess(
        row({ status: "past_due", paymentFailedAt: exactGraceEnd }),
        NOW,
      ),
    ).toBe("locked");
    // Fresh failure: full.
    expect(
      mapMirrorAccess(row({ status: "past_due", paymentFailedAt: NOW }), NOW),
    ).toBe("full");
  });

  it("past_due without a recorded payment_failed_at starts the grace now", () => {
    expect(
      mapMirrorAccess(row({ status: "past_due", paymentFailedAt: null }), NOW),
    ).toBe("full");
  });
  it("past_due after the grace, and the locked statuses, never grant access", () => {
    const longAgo = new Date(NOW.getTime() - FAILED_RENEWAL_GRACE_MS - 1);
    for (const status of [
      "unpaid",
      "canceled",
      "incomplete_expired",
      "paused",
    ]) {
      expect(mapMirrorAccess(row({ status }), NOW)).toBe("locked");
    }
    expect(
      mapMirrorAccess(
        row({ status: "past_due", paymentFailedAt: longAgo }),
        NOW,
      ),
    ).toBe("locked");
  });

  it("incomplete is billing-only onboarding (FR-33), unknown statuses fail closed", () => {
    expect(mapMirrorAccess(row({ status: "incomplete" }), NOW)).toBe(
      "billing_only",
    );
    expect(mapMirrorAccess(row({ status: "mystery_status" }), NOW)).toBe(
      "locked",
    );
  });
});

describe("mirrorIsStale (FR-31 24-hour reconciliation trigger)", () => {
  it("triggers at/after 24 hours and not before", () => {
    const fresh = new Date(NOW.getTime() - MIRROR_STALENESS_MS + 1);
    const exact = new Date(NOW.getTime() - MIRROR_STALENESS_MS);
    const older = new Date(NOW.getTime() - MIRROR_STALENESS_MS - 1);
    expect(
      mirrorIsStale(row({ status: "active", updatedAt: fresh }), NOW),
    ).toBe(false);
    expect(
      mirrorIsStale(row({ status: "active", updatedAt: exact }), NOW),
    ).toBe(true);
    expect(
      mirrorIsStale(row({ status: "active", updatedAt: older }), NOW),
    ).toBe(true);
  });
});

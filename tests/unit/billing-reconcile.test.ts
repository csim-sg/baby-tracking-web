// Unit tests for bounded mirror reconciliation (issue #35; AC-03 reconcile;
// TR-13 entitlement coverage; FR-31/FR-32; AC-11). The mirror store is
// replaced and the Stripe fetch is injected, so every outcome — including
// the ones a live Stripe cannot be made to produce on demand — runs
// deterministically. tests/integration/billing.test.ts proves the stale and
// unreachable paths against the real schema.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock(
  "../../src/server/billing/subscription-service",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../../src/server/billing/subscription-service")
    >()),
    getSubscriptionMirror: vi.fn(),
    applySubscriptionSnapshot: vi.fn(),
  }),
);
vi.mock("../../src/server/billing/stripe-client", () => ({
  getStripeClient: vi.fn(),
}));

import { reconcileSubscription } from "../../src/server/billing/reconcile";
import { getStripeClient } from "../../src/server/billing/stripe-client";
import {
  applySubscriptionSnapshot,
  getSubscriptionMirror,
  type SubscriptionMirrorRow,
} from "../../src/server/billing/subscription-service";

const NOW = new Date("2027-01-15T12:00:00.000Z");
const USER = "user-reconcile-1";

function mirror(
  patch: Partial<SubscriptionMirrorRow> = {},
): SubscriptionMirrorRow {
  return {
    userId: USER,
    stripeCustomerId: "cus_fixture",
    stripeSubscriptionId: "sub_fixture",
    priceId: "price_fixture",
    status: "past_due",
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    paymentFailedAt: NOW,
    accessEndAt: null,
    updatedAt: NOW,
    ...patch,
  };
}

function stripeSubscription(customer = "cus_fixture") {
  return {
    id: "sub_fixture",
    customer,
    status: "active",
    cancel_at_period_end: false,
    items: {
      data: [
        { current_period_end: 1800000000, price: { id: "price_fixture" } },
      ],
    },
  };
}

afterEach(() => {
  vi.resetAllMocks();
});

describe("reconcileSubscription (FR-31 outcomes)", () => {
  it("nothing to reconcile without a mirror or without a subscription id — no fetch", async () => {
    const fetchSnapshot = vi.fn();
    vi.mocked(getSubscriptionMirror).mockResolvedValueOnce(null);
    expect(
      await reconcileSubscription(USER, { now: NOW, fetchSnapshot }),
    ).toEqual({
      outcome: "nothing_to_reconcile",
    });
    vi.mocked(getSubscriptionMirror).mockResolvedValueOnce(
      mirror({ stripeSubscriptionId: null }),
    );
    expect(
      await reconcileSubscription(USER, { now: NOW, fetchSnapshot }),
    ).toEqual({
      outcome: "nothing_to_reconcile",
    });
    expect(fetchSnapshot).not.toHaveBeenCalled();
    vi.mocked(getSubscriptionMirror).mockResolvedValueOnce(null);
    expect(await reconcileSubscription(USER)).toEqual({
      outcome: "nothing_to_reconcile",
    });
  });

  it("without an injected fetcher, retrieves the mirror's subscription from the Stripe client", async () => {
    const retrieve = vi.fn().mockResolvedValue(stripeSubscription("cus_other"));
    vi.mocked(getStripeClient).mockReturnValue({
      subscriptions: { retrieve },
    } as never);
    vi.mocked(getSubscriptionMirror).mockResolvedValue(mirror());
    expect(await reconcileSubscription(USER, { now: NOW })).toEqual({
      outcome: "inconsistent_customer",
    });
    expect(retrieve).toHaveBeenCalledWith("sub_fixture");
  });

  it("an unreachable or malformed Stripe answer is `unavailable` and applies nothing", async () => {
    vi.mocked(getSubscriptionMirror).mockResolvedValue(mirror());
    const unreachable = vi.fn().mockRejectedValue(new Error("timeout"));
    expect(
      await reconcileSubscription(USER, {
        now: NOW,
        fetchSnapshot: unreachable,
      }),
    ).toEqual({ outcome: "unavailable" });
    const malformed = vi.fn().mockResolvedValue({ id: 42 });
    expect(
      await reconcileSubscription(USER, { now: NOW, fetchSnapshot: malformed }),
    ).toEqual({ outcome: "unavailable" });
    expect(applySubscriptionSnapshot).not.toHaveBeenCalled();
  });

  it("a different Stripe customer is reported, never silently re-pointed", async () => {
    vi.mocked(getSubscriptionMirror).mockResolvedValue(mirror());
    const fetchSnapshot = vi
      .fn()
      .mockResolvedValue(stripeSubscription("cus_other"));
    expect(
      await reconcileSubscription(USER, { now: NOW, fetchSnapshot }),
    ).toEqual({
      outcome: "inconsistent_customer",
    });
    expect(applySubscriptionSnapshot).not.toHaveBeenCalled();
  });

  it("a rejected duplicate keeps the existing authoritative row", async () => {
    const row = mirror();
    vi.mocked(getSubscriptionMirror).mockResolvedValue(row);
    vi.mocked(applySubscriptionSnapshot).mockResolvedValue({
      outcome: "duplicate_subscription_rejected",
      userId: USER,
    });
    const fetchSnapshot = vi.fn().mockResolvedValue(stripeSubscription());
    expect(
      await reconcileSubscription(USER, { now: NOW, fetchSnapshot }),
    ).toEqual({
      outcome: "reconciled",
      mirror: row,
    });
    expect(applySubscriptionSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        subscriptionId: "sub_fixture",
        customerId: "cus_fixture",
      }),
      { now: NOW, attachUserId: null },
    );
  });

  it("an applied snapshot returns the refreshed mirror", async () => {
    const refreshed = mirror({ status: "active", paymentFailedAt: null });
    vi.mocked(getSubscriptionMirror)
      .mockResolvedValueOnce(mirror())
      .mockResolvedValueOnce(refreshed);
    vi.mocked(applySubscriptionSnapshot).mockResolvedValue({
      outcome: "applied",
      userId: USER,
      accessKind: "full",
    });
    const fetchSnapshot = vi.fn().mockResolvedValue(stripeSubscription());
    expect(
      await reconcileSubscription(USER, { now: NOW, fetchSnapshot }),
    ).toEqual({
      outcome: "reconciled",
      mirror: refreshed,
    });
    expect(fetchSnapshot).toHaveBeenCalledWith("sub_fixture");
  });
});

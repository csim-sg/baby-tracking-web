// Unit tests for the webhook plumbing that needs no database (issue #29;
// FR-30/FR-31/FR-32/FR-33; AC-09/AC-11): LOCALLY SIGNED webhook fixtures
// verified through the REAL Stripe SDK verifier (no Stripe account, no
// network — the verification path is the production code path), snapshot
// normalization (item-level billing-period reading), Checkout user
// attribution, and the pure duplicate-subscription guard.
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";

import Stripe from "stripe";

import {
  checkoutSubscriptionId,
  checkoutUserReference,
  invoiceSubscriptionContext,
} from "../../src/server/billing/webhook-core";
import {
  snapshotFromStripeSubscription,
  subscriptionUpsertDecision,
  type SubscriptionMirrorRow,
} from "../../src/server/billing/subscription-service";

const SECRET = "whsec_test_local_fixture_secret";

/**
 * Signs a payload exactly the way Stripe does (`t=<unix>,v1=<hex hmac of
 * "<t>.<payload>">`) — the locally signed fixture the issue's verification
 * requires; the SDK's constructEvent is the verifier under test.
 */
function signPayload(payload: string, timestamp: number): string {
  const v1 = createHmac("sha256", SECRET)
    .update(`${timestamp}.${payload}`)
    .digest("hex");
  return `t=${timestamp},v1=${v1}`;
}

function client(): Stripe {
  return new Stripe("sk_test_not_a_real_key", {
    apiVersion: Stripe.API_VERSION,
    maxNetworkRetries: 0,
    timeout: 3000,
  });
}

function eventPayload(id: string, type: string, object: unknown): string {
  return JSON.stringify({ id, type, data: { object } });
}

describe("locally signed fixtures verify against the real SDK verifier", () => {
  const payload = eventPayload("evt_test_1", "customer.subscription.updated", {
    id: "sub_1",
    customer: "cus_1",
    status: "active",
  });
  const now = Math.floor(Date.now() / 1000);

  it("a correctly signed fixture verifies and parses", () => {
    const parsed = client().webhooks.constructEvent(
      payload,
      signPayload(payload, now),
      SECRET,
    );
    expect(parsed.id).toBe("evt_test_1");
    expect(parsed.type).toBe("customer.subscription.updated");
  });

  it("a tampered body is rejected (StripeSignatureVerificationError)", () => {
    expect(() =>
      client().webhooks.constructEvent(
        payload + " ",
        signPayload(payload, now),
        SECRET,
      ),
    ).toThrow();
  });

  it("a wrong secret is rejected", () => {
    expect(() =>
      client().webhooks.constructEvent(
        payload,
        signPayload(payload, now),
        "whsec_other",
      ),
    ).toThrow();
  });

  it("a stale timestamp outside the tolerance is rejected", () => {
    const old = now - 60 * 60; // one hour old; default tolerance 300 s
    expect(() =>
      client().webhooks.constructEvent(
        payload,
        signPayload(payload, old),
        SECRET,
      ),
    ).toThrow();
  });
});

describe("snapshotFromStripeSubscription reads the billing period from the ITEM", () => {
  it("normalizes status, customer, cancel flag and the item-level period/price", () => {
    const snapshot = snapshotFromStripeSubscription({
      id: "sub_abc",
      customer: "cus_abc",
      status: "past_due",
      cancel_at_period_end: true,
      items: {
        data: [
          {
            current_period_end: 1799900000,
            price: { id: "price_monthly_sgd5" },
          },
        ],
      },
    });
    expect(snapshot).toEqual({
      subscriptionId: "sub_abc",
      customerId: "cus_abc",
      status: "past_due",
      priceId: "price_monthly_sgd5",
      currentPeriodEnd: new Date(1799900000 * 1000),
      cancelAtPeriodEnd: true,
    });
  });

  it("returns null for malformed objects (recorded, never applied)", () => {
    expect(snapshotFromStripeSubscription(null)).toBeNull();
    expect(snapshotFromStripeSubscription({ id: "sub" })).toBeNull();
    expect(
      snapshotFromStripeSubscription({ id: 42, customer: "c", status: "x" }),
    ).toBeNull();
  });
});

describe("checkout attribution and invoice context (FR-28)", () => {
  it("client_reference_id identifies the user; metadata.userId is the fallback", () => {
    expect(checkoutUserReference({ client_reference_id: "user-1" })).toBe(
      "user-1",
    );
    expect(checkoutUserReference({ metadata: { userId: "user-2" } })).toBe(
      "user-2",
    );
    expect(checkoutUserReference({})).toBeNull();
    expect(checkoutUserReference({ client_reference_id: "" })).toBeNull();
  });

  it("the checkout subscription id is optional (non-subscription mode)", () => {
    expect(checkoutSubscriptionId({ subscription: "sub_1" })).toBe("sub_1");
    expect(checkoutSubscriptionId({})).toBeNull();
  });

  it("invoice context reads the subscription id and the line period end", () => {
    const ctx = invoiceSubscriptionContext({
      subscription: "sub_1",
      lines: { data: [{ period: { end: 1799900000 } }] },
    });
    expect(ctx.subscriptionId).toBe("sub_1");
    expect(ctx.periodEnd).toEqual(new Date(1799900000 * 1000));
    expect(invoiceSubscriptionContext({}).subscriptionId).toBeNull();
  });
});

describe("invoice subscription reference under the pinned API version (2026-11-18.endive)", () => {
  /**
   * The pinned-version invoice shape observed on the hosted AC-10 run
   * (issue #29): an Invoice has NO top-level `subscription` key — the
   * subscription reference lives at `parent.subscription_details.subscription`;
   * the invoice line still carries `period.end`.
   */
  function pinnedInvoiceObject(
    subscriptionId: string,
    periodEndSeconds: number,
  ): Record<string, unknown> {
    return {
      id: "in_1Uh3XbFwXsRznfxfXntth3bY",
      object: "invoice",
      parent: {
        type: "subscription_details",
        subscription_details: { subscription: subscriptionId },
      },
      lines: { data: [{ period: { end: periodEndSeconds } }] },
    };
  }

  it("a pinned-version invoice fixture verifies through the real SDK verifier", () => {
    const payload = eventPayload(
      "evt_invoice_pinned",
      "invoice.payment_failed",
      pinnedInvoiceObject("sub_1", 1799900000),
    );
    const now = Math.floor(Date.now() / 1000);
    const parsed = client().webhooks.constructEvent(
      payload,
      signPayload(payload, now),
      SECRET,
    );
    expect(parsed.type).toBe("invoice.payment_failed");
  });

  it("reads parent.subscription_details.subscription; no top-level subscription key exists", () => {
    const ctx = invoiceSubscriptionContext(
      pinnedInvoiceObject("sub_pinned", 1799900000),
    );
    expect(ctx.subscriptionId).toBe("sub_pinned");
    expect(ctx.periodEnd).toEqual(new Date(1799900000 * 1000));
  });

  it("the legacy top-level subscription field remains the fallback", () => {
    expect(
      invoiceSubscriptionContext({ subscription: "sub_legacy" }).subscriptionId,
    ).toBe("sub_legacy");
  });

  it("the pinned parent path wins when both references are present", () => {
    expect(
      invoiceSubscriptionContext({
        subscription: "sub_legacy",
        parent: { subscription_details: { subscription: "sub_pinned" } },
      }).subscriptionId,
    ).toBe("sub_pinned");
  });

  it("malformed shapes stay safe (null outcomes, never throw)", () => {
    expect(invoiceSubscriptionContext(null).subscriptionId).toBeNull();
    expect(
      invoiceSubscriptionContext({ parent: { subscription_details: null } })
        .subscriptionId,
    ).toBeNull();
    expect(
      invoiceSubscriptionContext({
        parent: { subscription_details: { subscription: 42 } },
      }).subscriptionId,
    ).toBeNull();
    expect(
      invoiceSubscriptionContext({
        parent: { subscription_details: { subscription: "" } },
      }).subscriptionId,
    ).toBeNull();
    expect(
      invoiceSubscriptionContext({ parent: "not-an-object" }).subscriptionId,
    ).toBeNull();
  });
});

describe("subscriptionUpsertDecision (FR-32 duplicate-subscription guard)", () => {
  function existing(
    overrides: Partial<SubscriptionMirrorRow>,
  ): SubscriptionMirrorRow {
    return {
      userId: "user-1",
      stripeCustomerId: "cus_1",
      stripeSubscriptionId: "sub_old",
      priceId: "price_old",
      status: "active",
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      paymentFailedAt: null,
      accessEndAt: null,
      updatedAt: new Date(0),
      ...overrides,
    };
  }
  const snapshot = {
    subscriptionId: "sub_new",
    customerId: "cus_1",
    status: "active",
    priceId: "price_new",
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
  };

  it("rejects a second subscription while the mirror is active/trialing/past_due", () => {
    for (const status of ["active", "trialing", "past_due"]) {
      expect(
        subscriptionUpsertDecision(existing({ status }), snapshot, "user-1")
          .action,
      ).toBe("reject_duplicate");
      expect(
        subscriptionUpsertDecision(existing({ status }), snapshot, null).action,
      ).toBe("reject_duplicate");
    }
  });

  it("updates a non-active mirror (canceled → resubscribe) in place", () => {
    expect(
      subscriptionUpsertDecision(
        existing({ status: "canceled" }),
        snapshot,
        null,
      ).action,
    ).toBe("update");
  });

  it("updates the same subscription id regardless of status", () => {
    expect(
      subscriptionUpsertDecision(
        existing({ stripeSubscriptionId: "sub_new" }),
        { ...snapshot, subscriptionId: "sub_new" },
        null,
      ).action,
    ).toBe("update");
  });

  it("a null-id mirror row (checkout recorded) is updated, not duplicated", () => {
    expect(
      subscriptionUpsertDecision(
        existing({ stripeSubscriptionId: null }),
        snapshot,
        null,
      ).action,
    ).toBe("update");
  });

  it("without an existing row, only Checkout may insert (unknown_customer otherwise)", () => {
    expect(subscriptionUpsertDecision(null, snapshot, "user-9").action).toBe(
      "insert",
    );
    expect(subscriptionUpsertDecision(null, snapshot, null).action).toBe(
      "unknown_customer",
    );
  });
});

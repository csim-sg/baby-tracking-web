// Unit tests for cloud Checkout, Billing Portal, return verification, copy
// guardrails, and self-host 404 isolation (issue #30; AC-09, AC-10, AC-11,
// AC-12; FR-26, FR-28, FR-29, FR-32, FR-34, FR-38). Pure — no database, no
// external Stripe calls.
//
// The service's structured log lines (issue #33) are captured from the sink:
// a plan-Price refusal is one `billing.plan_rejected` record, and a refusal
// of any kind writes no hosted-session event.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  BillingStripeGateway,
  PlanPriceProblem,
} from "../../src/server/billing/checkout-portal";
import { FAILED_RENEWAL_GRACE_MS } from "../../src/server/billing/access-mapping";
import { CLOUD_PLAN_PRICE } from "../../src/server/billing/plan-contract";
import {
  resetLogSink,
  setLogSink,
} from "../../src/server/observability/logger";
import { gateResponseFor } from "../../src/server/digital-gate";
import { computeReadiness } from "../../src/server/readiness";
import { parseRuntimeConfig } from "../../src/server/runtime-config";
import type { SubscriptionMirrorRow } from "../../src/server/billing/subscription-service";

// The billing service loads the billing clock, whose `billing_clock.*` boot
// event fires on import — before any hook runs. A sink has to be in place
// first, or that one line goes to the real stdout.
setLogSink(() => {});
const {
  ALLOWED_BILLING_RETURN_PATHS,
  buildCheckoutSessionParams,
  checkPlanPrice,
  createCheckoutSessionForUser,
  createPortalSessionForUser,
  getBillingStatusForUser,
  isAllowedStripeHostedUrl,
  PORTAL_CONFIGURATION_PARAMS,
  rejectUnlessPlanPrice,
  toBillingStatusView,
  validateBillingReturnPath,
  validateCheckoutInput,
  validatePortalInput,
  validateVerifyCheckoutInput,
  verifyCheckoutReturnForUser,
  verifyCheckoutSessionOwnership,
} = await import("../../src/server/billing/checkout-portal");

const savedEnv = { ...process.env };

const PLAN_PRICE_ID = "price_test_monthly_sgd5";

/** The fixed keys every structured record starts from, in order. */
const BASE_KEYS = [
  "timestamp",
  "level",
  "event",
  "request_id",
  "mode",
  "route_template",
  "method",
  "status",
  "duration_ms",
];

/** Every structured line the service writes, exactly as written. */
let lines: string[];
const records = () =>
  lines.map((line) => JSON.parse(line) as Record<string, unknown>);

/** A Stripe Price object exactly matching the plan contract. */
function matchingPrice(): Record<string, unknown> {
  return {
    id: PLAN_PRICE_ID,
    object: "price",
    active: true,
    billing_scheme: "per_unit",
    currency: CLOUD_PLAN_PRICE.currency,
    product: "prod_test_cloud",
    recurring: {
      interval: CLOUD_PLAN_PRICE.interval,
      interval_count: CLOUD_PLAN_PRICE.intervalCount,
      usage_type: "licensed",
      trial_period_days: null,
    },
    tiers_mode: null,
    transform_quantity: null,
    type: "recurring",
    unit_amount: CLOUD_PLAN_PRICE.unitAmount,
    unit_amount_decimal: String(CLOUD_PLAN_PRICE.unitAmount),
  };
}

/** Every way the configured Price can fail the contract, with its reason. */
const NON_PLAN_PRICES: ReadonlyArray<[PlanPriceProblem, string, unknown]> = [
  ["missing", "reported absent by Stripe", null],
  ["malformed", "not an object", undefined],
  ["malformed", "a bare string", PLAN_PRICE_ID],
  ["malformed", "an array", []],
  [
    "malformed",
    "a different Price than the one requested",
    { ...matchingPrice(), id: "price_some_other_plan" },
  ],
  ["malformed", "a Price without an id", { ...matchingPrice(), id: undefined }],
  ["malformed", "no recurring terms", { ...matchingPrice(), recurring: null }],
  ["inactive", "archived", { ...matchingPrice(), active: false }],
  ["inactive", "no active flag", { ...matchingPrice(), active: undefined }],
  [
    "not_recurring",
    "one-time",
    { ...matchingPrice(), type: "one_time", recurring: null },
  ],
  ["currency", "USD", { ...matchingPrice(), currency: "usd" }],
  ["currency", "no currency", { ...matchingPrice(), currency: undefined }],
  ["unit_amount", "SGD 1", { ...matchingPrice(), unit_amount: 100 }],
  ["unit_amount", "SGD 50", { ...matchingPrice(), unit_amount: 5000 }],
  [
    "unit_amount",
    "amount given as a string",
    { ...matchingPrice(), unit_amount: "500" },
  ],
  [
    "unit_amount",
    "no amount (a tiered Price)",
    { ...matchingPrice(), unit_amount: null },
  ],
  [
    "interval",
    "yearly",
    { ...matchingPrice(), recurring: { interval: "year", interval_count: 1 } },
  ],
  [
    "interval",
    "weekly",
    { ...matchingPrice(), recurring: { interval: "week", interval_count: 1 } },
  ],
  [
    "interval_count",
    "every 3 months",
    { ...matchingPrice(), recurring: { interval: "month", interval_count: 3 } },
  ],
  [
    "quantity_transform",
    "a quantity transform",
    {
      ...matchingPrice(),
      transform_quantity: { divide_by: 1000, round: "down" },
    },
  ],
];

beforeEach(() => {
  lines = [];
  setLogSink((line) => {
    lines.push(line);
  });
});

afterEach(() => {
  resetLogSink();
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, savedEnv);
});

describe("validateCheckoutInput — client cannot supply pricing/customer/session fields (FR-28/AC-11)", () => {
  it("accepts undefined, null, and an empty object", () => {
    expect(validateCheckoutInput(undefined)).toBeNull();
    expect(validateCheckoutInput(null)).toBeNull();
    expect(validateCheckoutInput({})).toBeNull();
  });

  it("rejects forged price, amount, currency, customer, trial, and unknown parameters", () => {
    const forgedInputs = [
      { price: "price_free" },
      { priceId: "price_1cent" },
      { amount: 0, currency: "usd" },
      { customer: "cus_victim_123" },
      { customerId: "cus_victim_123" },
      { trial_period_days: 30 },
      { quantity: 0 },
      { success_url: "https://evil.example" },
      { returnPath: "/app/billing" },
      "not-an-object",
      ["price_free"],
      123,
    ];
    for (const payload of forgedInputs) {
      const result = validateCheckoutInput(payload);
      expect(result, JSON.stringify(payload)).not.toBeNull();
      expect(result?.ok).toBe(false);
      if (result && !result.ok) {
        expect(result.error.code).toBe("VALIDATION");
      }
    }
  });
});

describe("validatePortalInput & return-path allowlist (ADR-002 §1; AC-11)", () => {
  it("defaults to /app/billing when omitted and admits allowlisted local paths", () => {
    expect(validatePortalInput(undefined)).toEqual({
      ok: true,
      returnPath: "/app/billing",
    });
    expect(validatePortalInput({})).toEqual({
      ok: true,
      returnPath: "/app/billing",
    });
    for (const path of ALLOWED_BILLING_RETURN_PATHS) {
      expect(validateBillingReturnPath(path)).toBe(path);
      expect(validatePortalInput({ returnPath: path })).toEqual({
        ok: true,
        returnPath: path,
      });
    }
  });

  it("rejects external URLs, open-redirect tricks, non-allowlisted paths, and unknown keys", () => {
    const badReturnPaths = [
      "https://evil.example/app/billing",
      "http://evil.example",
      "//evil.example/app/billing",
      "/\\evil.example",
      "javascript:alert(1)",
      "/app/billing?next=https://evil.example",
      "/app/billing#frag",
      "/app/settings/export",
      "/sign-in",
      "/",
      "",
      42,
    ];
    for (const returnPath of badReturnPaths) {
      expect(validateBillingReturnPath(returnPath)).toBeNull();
      const res = validatePortalInput({ returnPath });
      expect(res.ok, String(returnPath)).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("VALIDATION");
      }
    }

    // Forged customer or Stripe fields on Portal request are rejected.
    for (const forged of [
      { customer: "cus_victim" },
      { customerId: "cus_victim", returnPath: "/app/billing" },
      { return_url: "https://evil.example" },
      { configuration: "bpc_custom" },
      ["/app/billing"],
      "raw",
    ]) {
      const res = validatePortalInput(forged);
      expect(res.ok, JSON.stringify(forged)).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("VALIDATION");
      }
    }
  });
});

describe("validateVerifyCheckoutInput & verifyCheckoutSessionOwnership (FR-28/AC-11)", () => {
  it("accepts valid Stripe Checkout session IDs and rejects malformed or extra-key payloads", () => {
    expect(
      validateVerifyCheckoutInput({ sessionId: "cs_test_a1B2c3D4e5F6" }),
    ).toEqual({ ok: true, sessionId: "cs_test_a1B2c3D4e5F6" });
    expect(
      validateVerifyCheckoutInput({ sessionId: "cs_live_1234567890" }),
    ).toEqual({ ok: true, sessionId: "cs_live_1234567890" });

    for (const bad of [
      {},
      { sessionId: "" },
      { sessionId: "sub_1234567890" },
      { sessionId: "cs_short" },
      { sessionId: "cs_test_../admin" },
      { sessionId: "cs_test_a1B2c3D4", userId: "user-other" },
      null,
      "cs_test_a1B2c3D4",
    ]) {
      const res = validateVerifyCheckoutInput(bad);
      expect(res.ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it("verifies ownership strictly across client_reference_id and metadata.userId", () => {
    expect(
      verifyCheckoutSessionOwnership(
        { client_reference_id: "user-a", metadata: { userId: "user-a" } },
        "user-a",
      ),
    ).toBe(true);
    expect(
      verifyCheckoutSessionOwnership(
        { client_reference_id: "user-a", metadata: {} },
        "user-a",
      ),
    ).toBe(true);
    expect(
      verifyCheckoutSessionOwnership(
        { client_reference_id: null, metadata: { userId: "user-a" } },
        "user-a",
      ),
    ).toBe(true);

    // Foreign, missing, or conflicting bindings MUST fail.
    expect(
      verifyCheckoutSessionOwnership(
        { client_reference_id: "user-b", metadata: { userId: "user-b" } },
        "user-a",
      ),
    ).toBe(false);
    expect(
      verifyCheckoutSessionOwnership(
        { client_reference_id: "user-a", metadata: { userId: "user-b" } },
        "user-a",
      ),
    ).toBe(false);
    expect(
      verifyCheckoutSessionOwnership(
        { client_reference_id: "user-b", metadata: { userId: "user-a" } },
        "user-a",
      ),
    ).toBe(false);
    expect(verifyCheckoutSessionOwnership({}, "user-a")).toBe(false);
    expect(verifyCheckoutSessionOwnership(null, "user-a")).toBe(false);
    expect(
      verifyCheckoutSessionOwnership({ client_reference_id: "user-a" }, ""),
    ).toBe(false);
  });
});

describe("buildCheckoutSessionParams & PORTAL_CONFIGURATION_PARAMS (FR-28/FR-29/FR-34)", () => {
  it("constructs server-controlled SGD 5 subscription Checkout with no trials, tax automation, promos, or adaptive pricing", () => {
    const params = buildCheckoutSessionParams({
      userId: "user-123",
      userEmail: "parent@example.com",
      priceId: "price_monthly_sgd5",
      appOrigin: "https://toddlebook.example",
      existingCustomerId: null,
    });

    expect(params.mode).toBe("subscription");
    expect(params.line_items).toEqual([
      { price: "price_monthly_sgd5", quantity: 1 },
    ]);
    expect(params.client_reference_id).toBe("user-123");
    expect(params.metadata).toEqual({ userId: "user-123" });
    expect(params.subscription_data).toEqual({
      metadata: { userId: "user-123" },
    });
    expect(params.subscription_data?.trial_period_days).toBeUndefined();
    expect(params.subscription_data?.trial_end).toBeUndefined();
    expect(params.automatic_tax).toEqual({ enabled: false });
    expect(params.allow_promotion_codes).toBe(false);
    expect(params.adaptive_pricing).toEqual({ enabled: false });
    expect(params.customer_email).toBe("parent@example.com");
    expect(params.customer).toBeUndefined();
    expect(params.success_url).toBe(
      "https://toddlebook.example/app/billing?checkout=success&session_id={CHECKOUT_SESSION_ID}",
    );
    expect(params.cancel_url).toBe(
      "https://toddlebook.example/app/billing?checkout=canceled",
    );
  });

  it("reuses existing customer instead of passing customer_email when customer exists", () => {
    const params = buildCheckoutSessionParams({
      userId: "user-123",
      userEmail: "parent@example.com",
      priceId: "price_monthly_sgd5",
      appOrigin: "https://toddlebook.example",
      existingCustomerId: "cus_existing_1",
    });
    expect(params.customer).toBe("cus_existing_1");
    expect(params.customer_email).toBeUndefined();
  });

  it("Portal configuration enforces period-end cancellation, no proration, no plan updates, no pause", () => {
    expect(PORTAL_CONFIGURATION_PARAMS.features.payment_method_update).toEqual({
      enabled: true,
    });
    expect(PORTAL_CONFIGURATION_PARAMS.features.invoice_history).toEqual({
      enabled: true,
    });
    expect(PORTAL_CONFIGURATION_PARAMS.features.subscription_cancel).toEqual({
      enabled: true,
      mode: "at_period_end",
      proration_behavior: "none",
    });
    expect(PORTAL_CONFIGURATION_PARAMS.features.subscription_update).toEqual({
      enabled: false,
    });
    expect(PORTAL_CONFIGURATION_PARAMS.features.subscription_pause).toEqual({
      enabled: false,
    });
  });
});

describe("checkPlanPrice — the configured Price must BE the advertised plan (FR-28/FR-34)", () => {
  it("accepts a Price that matches the plan contract on every term", () => {
    expect(checkPlanPrice(matchingPrice(), PLAN_PRICE_ID)).toEqual({
      ok: true,
    });
  });

  it.each(NON_PLAN_PRICES)(
    "refuses a Price that is %s (%s)",
    (problem, _label, price) => {
      expect(checkPlanPrice(price, PLAN_PRICE_ID)).toEqual({
        ok: false,
        problem,
      });
    },
  );
});

describe("billing.checkout plan gate — fail closed before any Checkout session (FR-28/FR-34; AC-11)", () => {
  const planUser = {
    id: "plan-gate-user",
    email: "parent@example.com",
    emailVerified: true,
  };
  const notConfigured = {
    ok: false,
    error: {
      code: "DEPENDENCY_UNAVAILABLE",
      message: "Billing is not configured right now.",
    },
  };

  /** The one line a refused plan Price writes: the base keys, then the reason. */
  const planRejected = (problem: PlanPriceProblem) => ({
    timestamp: expect.any(String),
    level: "error",
    event: "billing.plan_rejected",
    request_id: null,
    mode: "cloud",
    route_template: null,
    method: null,
    status: null,
    duration_ms: null,
    problem,
  });

  /** A Stripe gateway serving `price` (or throwing `retrievalError`). */
  function gatewayServing(price: unknown, retrievalError?: Error) {
    const createCheckoutSession = vi.fn(async () => ({
      id: "cs_test_must_not_be_created",
      url: "https://checkout.stripe.com/c/pay/cs_test_must_not_be_created",
    }));
    const retrievePrice = vi.fn(async (): Promise<unknown | null> => {
      if (retrievalError) {
        throw retrievalError;
      }
      return price;
    });
    const gateway: BillingStripeGateway = {
      createCheckoutSession,
      retrieveCheckoutSession: async () => null,
      retrievePrice,
      retrieveSubscription: async () => ({}),
      createPortalSession: async () => ({ url: null }),
    };
    return { gateway, createCheckoutSession, retrievePrice };
  }

  beforeEach(() => {
    process.env.DEPLOYMENT_MODE = "cloud";
    process.env.APP_URL = "https://toddlebook.example";
    process.env.STRIPE_PRICE_ID = PLAN_PRICE_ID;
    // Nothing listens on port 1, so any database access fails at once. That
    // is how these tests prove the plan gate runs BEFORE the user-state
    // lookups: reaching them without a database would reject the call.
    process.env.DATABASE_URL = "postgres://127.0.0.1:1/plan_gate_unit";
  });

  it.each(NON_PLAN_PRICES)(
    "creates no Checkout session for a Price that is %s (%s)",
    async (problem, _label, price) => {
      const { gateway, createCheckoutSession, retrievePrice } =
        gatewayServing(price);

      const result = await createCheckoutSessionForUser(planUser, {}, {
        gateway,
      });

      expect(result).toEqual(notConfigured);
      expect(retrievePrice).toHaveBeenCalledWith(PLAN_PRICE_ID);
      expect(createCheckoutSession).not.toHaveBeenCalled();
      // The refusal is one structured line naming the problem — and no
      // hosted-session event, because no session was created.
      expect(records()).toEqual([planRejected(problem)]);
    },
  );

  it("writes no hosted-session event on a refusal: mode, email, input, configuration or plan (issue #33)", async () => {
    // Every refusal below happens before any account lookup, so none can
    // reach the database that is not there (port 1) — and none may count as
    // a session the user was handed.
    const { gateway: plan } = gatewayServing(matchingPrice());
    const { gateway: archived } = gatewayServing({
      ...matchingPrice(),
      active: false,
    });
    const { gateway: unreachable } = gatewayServing(
      matchingPrice(),
      new Error("stripe timeout"),
    );
    const unverified = { ...planUser, emailVerified: false };
    const codes: string[] = [];
    const refused = (result: { ok: boolean; error?: { code?: string } }) => {
      expect(result.ok).toBe(false);
      codes.push(result.error?.code ?? "");
    };

    // An unknown mode: refused before Stripe or the database is read.
    delete process.env.DEPLOYMENT_MODE;
    refused(
      await createCheckoutSessionForUser(planUser, {}, { gateway: plan }),
    );
    refused(await createPortalSessionForUser(planUser, {}, { gateway: plan }));
    process.env.DEPLOYMENT_MODE = "cloud";

    // An unverified email.
    refused(
      await createCheckoutSessionForUser(unverified, {}, { gateway: plan }),
    );
    refused(
      await createPortalSessionForUser(unverified, {}, { gateway: plan }),
    );

    // Forged input.
    refused(
      await createCheckoutSessionForUser(
        planUser,
        { priceId: "price_forged_1cent" },
        { gateway: plan },
      ),
    );
    refused(
      await createPortalSessionForUser(
        planUser,
        { customer: "cus_victim" },
        { gateway: plan },
      ),
    );

    // No configured Price, then no APP_URL.
    delete process.env.STRIPE_PRICE_ID;
    refused(
      await createCheckoutSessionForUser(planUser, {}, { gateway: plan }),
    );
    process.env.STRIPE_PRICE_ID = PLAN_PRICE_ID;
    delete process.env.APP_URL;
    refused(
      await createCheckoutSessionForUser(planUser, {}, { gateway: plan }),
    );
    refused(await createPortalSessionForUser(planUser, {}, { gateway: plan }));
    process.env.APP_URL = "https://toddlebook.example";

    // A Price that is not the plan, then one Stripe could not return.
    refused(
      await createCheckoutSessionForUser(planUser, {}, { gateway: archived }),
    );
    refused(
      await createCheckoutSessionForUser(
        planUser,
        {},
        { gateway: unreachable },
      ),
    );

    expect(codes).toEqual([
      "NOT_FOUND",
      "NOT_FOUND",
      "FORBIDDEN",
      "FORBIDDEN",
      "VALIDATION",
      "VALIDATION",
      "DEPENDENCY_UNAVAILABLE",
      "DEPENDENCY_UNAVAILABLE",
      "DEPENDENCY_UNAVAILABLE",
      "DEPENDENCY_UNAVAILABLE",
      "DEPENDENCY_UNAVAILABLE",
    ]);
    // The whole log of eleven refusals is the one plan rejection. A Price
    // Stripe could not return is not a plan rejection: nothing was learned
    // about the Price, so nothing is written.
    expect(records()).toEqual([planRejected("inactive")]);
    // No forged value reached the line.
    expect(lines.join()).not.toMatch(/forged|cus_victim|stripe timeout/);
  });

  it("creates no Checkout session and asks for a retry when the Price cannot be retrieved", async () => {
    const { gateway, createCheckoutSession } = gatewayServing(
      matchingPrice(),
      new Error("stripe timeout"),
    );

    const result = await createCheckoutSessionForUser(planUser, {}, {
      gateway,
    });

    expect(result).toEqual({
      ok: false,
      error: {
        code: "DEPENDENCY_UNAVAILABLE",
        message: "Checkout is temporarily unavailable. Try again in a moment.",
      },
    });
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });

  it("does not touch Stripe when no Price is configured at all", async () => {
    delete process.env.STRIPE_PRICE_ID;
    const { gateway, createCheckoutSession, retrievePrice } =
      gatewayServing(matchingPrice());

    const result = await createCheckoutSessionForUser(planUser, {}, {
      gateway,
    });

    expect(result).toEqual(notConfigured);
    expect(retrievePrice).not.toHaveBeenCalled();
    expect(createCheckoutSession).not.toHaveBeenCalled();
  });

  it("lets a Price that matches the plan contract through to Checkout", async () => {
    const { gateway } = gatewayServing(matchingPrice());
    await expect(
      rejectUnlessPlanPrice(gateway, PLAN_PRICE_ID),
    ).resolves.toBeNull();
  });

  it("records a refusal by problem name only — no Stripe identifier, value, or user (FR-38)", async () => {
    const { gateway } = gatewayServing({
      ...matchingPrice(),
      currency: "usd",
      unit_amount: 1,
    });

    await createCheckoutSessionForUser(planUser, {}, { gateway });

    // One line, through the catalog: the nine base keys, then the reason.
    expect(lines).toHaveLength(1);
    const line = lines[0] as string;
    expect(Object.keys(JSON.parse(line))).toEqual([...BASE_KEYS, "problem"]);
    expect(JSON.parse(line)).toMatchObject({
      level: "error",
      event: "billing.plan_rejected",
      request_id: null,
      problem: "currency",
    });
    // No Stripe identifier of any kind, and neither the rejected terms nor
    // the requesting user.
    expect(line).not.toMatch(
      /\b(price|cus|sub|cs|prod|sk|pk|whsec)_[A-Za-z0-9]{4,}/i,
    );
    for (const mustNotAppear of ["usd", planUser.id, planUser.email]) {
      expect(line).not.toContain(mustNotAppear);
    }
  });
});

describe("isAllowedStripeHostedUrl & toBillingStatusView (FR-38 leak prevention)", () => {
  it("allows only exact Stripe hosted domains (and STRIPE_API_BASE when explicitly set for tests)", () => {
    expect(
      isAllowedStripeHostedUrl(
        "https://checkout.stripe.com/c/pay/cs_test_123",
        "checkout",
        {},
      ),
    ).toBe(true);
    expect(
      isAllowedStripeHostedUrl(
        "https://billing.stripe.com/p/session/test_123",
        "portal",
        {},
      ),
    ).toBe(true);
    expect(
      isAllowedStripeHostedUrl(
        "https://billing.stripe.com/p/session/test_123",
        "checkout",
        {},
      ),
    ).toBe(false);
    expect(
      isAllowedStripeHostedUrl("https://evil.example/pay", "checkout", {}),
    ).toBe(false);
    expect(
      isAllowedStripeHostedUrl(
        "http://checkout.stripe.com/c/pay/cs_test_123",
        "checkout",
        {},
      ),
    ).toBe(false);
    expect(
      isAllowedStripeHostedUrl(
        "http://127.0.0.1:4999/hosted/checkout/cs_1",
        "checkout",
        { STRIPE_API_BASE: "http://127.0.0.1:4999" },
      ),
    ).toBe(true);
  });

  it("projects status DTO without exposing any Stripe identifiers", () => {
    const failedAt = new Date("2026-12-01T00:00:00.000Z");
    const periodEnd = new Date("2026-12-31T00:00:00.000Z");
    const mirror: SubscriptionMirrorRow = {
      userId: "user-1",
      stripeCustomerId: "cus_secret_123",
      stripeSubscriptionId: "sub_secret_456",
      priceId: "price_secret_789",
      status: "past_due",
      currentPeriodEnd: periodEnd,
      cancelAtPeriodEnd: false,
      paymentFailedAt: failedAt,
      accessEndAt: null,
      updatedAt: failedAt,
    };
    const dto = toBillingStatusView(mirror, "full");
    const serialized = JSON.stringify(dto);
    expect(serialized).not.toContain("cus_secret_123");
    expect(serialized).not.toContain("sub_secret_456");
    expect(serialized).not.toContain("price_secret_789");
    expect(dto).toEqual({
      accessKind: "full",
      subscriptionStatus: "past_due",
      currentPeriodEnd: periodEnd.toISOString(),
      cancelAtPeriodEnd: false,
      graceEndsAt: new Date(
        failedAt.getTime() + FAILED_RENEWAL_GRACE_MS,
      ).toISOString(),
      portalAvailable: true,
      checkoutAvailable: false,
    });

    expect(toBillingStatusView(null, "billing_only")).toEqual({
      accessKind: "billing_only",
      subscriptionStatus: null,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      graceEndsAt: null,
      portalAvailable: false,
      checkoutAvailable: true,
    });
  });
});

describe("self-host 404 without Stripe configuration (AC-12; FR-26)", () => {
  it("digital gate returns 404 for billing in self-host, unknown mode, and launch-disabled cloud, and 503 for unready cloud", async () => {
    const selfhostReadiness = await computeReadiness(
      parseRuntimeConfig({
        DEPLOYMENT_MODE: "selfhost",
        DATABASE_URL: "postgres://placeholder",
        AUTH_SECRET: "secret",
        APP_URL: "http://localhost:3000",
      }),
    );
    expect(gateResponseFor("billing", selfhostReadiness).status).toBe(404);

    const unknownModeReadiness = await computeReadiness(parseRuntimeConfig({}));
    expect(gateResponseFor("billing", unknownModeReadiness).status).toBe(404);

    const launchDisabledReadiness = await computeReadiness(
      parseRuntimeConfig({ DEPLOYMENT_MODE: "cloud" }),
    );
    expect(gateResponseFor("billing", launchDisabledReadiness).status).toBe(
      404,
    );

    const unreadyCloudReadiness = await computeReadiness(
      parseRuntimeConfig({
        DEPLOYMENT_MODE: "cloud",
        CLOUD_APP_ENABLED: "true",
      }),
    );
    expect(gateResponseFor("billing", unreadyCloudReadiness).status).toBe(503);
  });

  it("billing service operations return NOT_FOUND in self-host mode with zero Stripe env vars set", async () => {
    process.env.DEPLOYMENT_MODE = "selfhost";
    delete process.env.STRIPE_SECRET_KEY;
    delete process.env.STRIPE_WEBHOOK_SECRET;
    delete process.env.STRIPE_PRICE_ID;

    const user = {
      id: "selfhost-user-1",
      email: "owner@selfhost.local",
      emailVerified: true,
    };

    const status = await getBillingStatusForUser(user);
    expect(status.ok).toBe(false);
    if (!status.ok) expect(status.error.code).toBe("NOT_FOUND");

    const checkout = await createCheckoutSessionForUser(user, {});
    expect(checkout.ok).toBe(false);
    if (!checkout.ok) expect(checkout.error.code).toBe("NOT_FOUND");

    const portal = await createPortalSessionForUser(user, {});
    expect(portal.ok).toBe(false);
    if (!portal.ok) expect(portal.error.code).toBe("NOT_FOUND");

    const verify = await verifyCheckoutReturnForUser(user, {
      sessionId: "cs_test_1234567890",
    });
    expect(verify.ok).toBe(false);
    if (!verify.ok) expect(verify.error.code).toBe("NOT_FOUND");
  });
});

describe("billing page copy and architecture guardrails (FR-34; Founder decisions; ARCH-002)", () => {
  it("billing page copy satisfies founder/SPEC rules and omits GST/tax text and unapproved plans", () => {
    const source = readFileSync(join("src", "routes", "app", "billing.tsx"), "utf8");
    // Strip block/line comments so we check rendered UI strings only.
    const withoutBlockComments = source.replace(/\/\*[\s\S]*?\*\//g, "");
    const withoutComments = withoutBlockComments.replace(/\/\/[^\n]*/g, "");

    // Must communicate required policy elements. The price itself is rendered
    // from the plan contract: tests/unit/billing-plan-contract.test.ts pins
    // that contract and proves the page spells no price of its own.
    expect(withoutComments).toContain("CLOUD_PLAN_COPY.perPeriod");
    expect(withoutComments).toMatch(/paid period/i);
    expect(withoutComments).toMatch(/7-day/i);
    expect(withoutComments).toMatch(/locked\/non-paying/i);
    expect(withoutComments).toMatch(/no post-subscription read-only/i);
    expect(withoutComments).toMatch(/case by case/i);

    // Founder decision: company is not GST-registered — NO GST/tax sentence.
    expect(withoutComments).not.toMatch(/\bgst\b/i);
    expect(withoutComments).not.toMatch(/\btax\b/i);

    // FR-34: no trials, annual plans, or localized currency offers.
    expect(withoutComments).not.toMatch(/\bfree trial\b/i);
    expect(withoutComments).not.toMatch(/\bannual\b/i);

    // #40 AC: public disclosure pages are linked from the billing surface
    // before live charging, and before the Subscribe control that leaves
    // for Stripe Checkout (review loop 1).
    const subscribeButton = withoutComments.indexOf("onClick={onStartCheckout}");
    expect(subscribeButton).toBeGreaterThan(-1);
    for (const href of [
      'href="/pricing"',
      'href="/privacy"',
      'href="/terms"',
      'href="/support"',
    ]) {
      const linkAt = withoutComments.indexOf(href);
      expect(linkAt, href).toBeGreaterThan(-1);
      expect(linkAt, href).toBeLessThan(subscribeButton);
    }
  });

  it("app shell and settings link the same four disclosure pages (#40)", () => {
    const shell = readFileSync(join("src", "routes", "app", "route.tsx"), "utf8");
    const settings = readFileSync(
      join("src", "routes", "app", "settings.tsx"),
      "utf8",
    );
    for (const source of [shell, settings]) {
      const withoutBlockComments = source.replace(/\/\*[\s\S]*?\*\//g, "");
      const withoutComments = withoutBlockComments.replace(/\/\/[^\n]*/g, "");
      expect(withoutComments).toContain('href="/pricing"');
      expect(withoutComments).toContain('href="/privacy"');
      expect(withoutComments).toContain('href="/terms"');
      expect(withoutComments).toContain('href="/support"');
    }
  });

  it("care domain services never import checkout-portal or billing server functions (ARCH-002)", () => {
    function walk(dir: string): string[] {
      const files: string[] = [];
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) {
          files.push(...walk(full));
        } else if (entry.endsWith(".ts") || entry.endsWith(".tsx")) {
          files.push(full);
        }
      }
      return files;
    }
    const careFiles = walk(join("src", "server", "care")).filter(
      (f) => !f.endsWith("-fns.ts"),
    );
    for (const file of careFiles) {
      const content = readFileSync(file, "utf8");
      const specifiers: string[] = [];
      for (const match of content.matchAll(/from\s+["']([^"']+)["']/g)) {
        specifiers.push(match[1] as string);
      }
      for (const match of content.matchAll(/^\s*import\s+["']([^"']+)["']/gm)) {
        specifiers.push(match[1] as string);
      }
      const offending = specifiers.filter((specifier) =>
        /billing|stripe/i.test(specifier),
      );
      expect(offending, `${file} must not import billing/stripe`).toEqual([]);
    }
  });
});

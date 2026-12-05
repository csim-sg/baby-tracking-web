// Unit tests for cloud Checkout, Billing Portal, return verification, copy
// guardrails, and self-host 404 isolation (issue #30; AC-09, AC-10, AC-11,
// AC-12; FR-26, FR-28, FR-29, FR-32, FR-34, FR-38). Pure — no database, no
// external Stripe calls.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  ALLOWED_BILLING_RETURN_PATHS,
  buildCheckoutSessionParams,
  createCheckoutSessionForUser,
  createPortalSessionForUser,
  getBillingStatusForUser,
  isAllowedStripeHostedUrl,
  PORTAL_CONFIGURATION_PARAMS,
  toBillingStatusView,
  validateBillingReturnPath,
  validateCheckoutInput,
  validatePortalInput,
  validateVerifyCheckoutInput,
  verifyCheckoutReturnForUser,
  verifyCheckoutSessionOwnership,
} from "../../src/server/billing/checkout-portal";
import { FAILED_RENEWAL_GRACE_MS } from "../../src/server/billing/access-mapping";
import { gateResponseFor } from "../../src/server/digital-gate";
import { computeReadiness } from "../../src/server/readiness";
import { parseRuntimeConfig } from "../../src/server/runtime-config";
import type { SubscriptionMirrorRow } from "../../src/server/billing/subscription-service";

const savedEnv = { ...process.env };

afterEach(() => {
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

    // Must communicate required policy elements.
    expect(withoutComments).toContain("SGD 5");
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

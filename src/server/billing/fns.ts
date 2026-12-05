/**
 * Cloud-only billing server functions (issue #30; SPEC §Server operations
 * `billing.status`, `billing.checkout`, `billing.portal`, plus Checkout
 * return verification; FR-06, FR-26, FR-28, FR-29, FR-31, FR-32, FR-34).
 *
 * Composition order:
 * - GET (`getBillingStatusFn`): `throwUnlessSurfaceReady("billing")` (404 in
 *   self-host/unknown modes without reading Stripe, 404 when launch-disabled,
 *   503 when cloud unready) → session → verified email → status service.
 * - POST mutations (`createCheckoutSessionFn`, `createPortalSessionFn`,
 *   `verifyCheckoutReturnFn`): `guardMutation("billing")` (cloud-only gate +
 *   same-origin + ≤ 64 KB body bound) → session → verified email → strict
 *   input validation (rejects unknown/forged keys BEFORE consuming rate-limit
 *   budget, matching `entries-fns.ts`) → independent PostgreSQL rate limits →
 *   billing service.
 */

import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";

import {
  enforceRateLimits,
  guardMutation,
  throwUnlessSurfaceReady,
  withErrorBoundary,
} from "../auth/guard";
import { getAuthInstance } from "../auth/instance";
import { unauthenticatedError, type Envelope } from "../envelope";
import {
  createCheckoutSessionForUser,
  createPortalSessionForUser,
  getBillingStatusForUser,
  validateCheckoutInput,
  validatePortalInput,
  validateVerifyCheckoutInput,
  verifyCheckoutReturnForUser,
  type BillingStatusView,
  type BillingUser,
  type HostedRedirectView,
  type VerifyCheckoutOutcome,
} from "./checkout-portal";

async function currentBillingUser(): Promise<BillingUser | null> {
  const headers = new Headers(getRequest()?.headers ?? new Headers());
  try {
    const session = await getAuthInstance().api.getSession({ headers });
    if (!session?.user) {
      return null;
    }
    return {
      id: session.user.id,
      email: session.user.email,
      emailVerified: session.user.emailVerified,
    };
  } catch {
    return null;
  }
}

/** `billing.status` (GET, cloud only): mirror status, period end, cancel flag. */
export const getBillingStatusFn = createServerFn({ method: "GET" }).handler(
  withErrorBoundary(async (): Promise<Envelope<BillingStatusView>> => {
    await throwUnlessSurfaceReady("billing");
    const user = await currentBillingUser();
    if (!user) {
      return unauthenticatedError();
    }
    return getBillingStatusForUser(user);
  }),
);

/**
 * `billing.checkout` (POST, cloud only): hosted Checkout URL for the single
 * plan-contract price. Rejects any client-supplied fields, refuses unless the
 * configured Stripe Price matches the plan contract, and routes duplicate
 * active/trialing/past_due subscriptions to Portal.
 */
export const createCheckoutSessionFn = createServerFn({ method: "POST" })
  .validator((d: unknown) => d)
  .handler(
    withErrorBoundary(
      async ({ data }): Promise<Envelope<HostedRedirectView>> => {
        await guardMutation("billing");
        const user = await currentBillingUser();
        if (!user) {
          return unauthenticatedError();
        }
        const inputError = validateCheckoutInput(data);
        if (inputError) {
          return inputError;
        }
        await enforceRateLimits("billing-checkout", user.id);
        return createCheckoutSessionForUser(user, data);
      },
    ),
  );

/**
 * `billing.portal` (POST, cloud only): hosted Stripe Billing Portal URL with
 * strict local return-path allowlist and period-end cancellation policy.
 */
export const createPortalSessionFn = createServerFn({ method: "POST" })
  .validator((d: unknown) => d)
  .handler(
    withErrorBoundary(
      async ({ data }): Promise<Envelope<HostedRedirectView>> => {
        await guardMutation("billing");
        const user = await currentBillingUser();
        if (!user) {
          return unauthenticatedError();
        }
        const validated = validatePortalInput(data);
        if ("ok" in validated && !validated.ok) {
          return validated;
        }
        await enforceRateLimits("billing-portal", user.id);
        return createPortalSessionForUser(user, data);
      },
    ),
  );

/**
 * Checkout return verification (POST, cloud only): verifies Checkout session
 * ownership against the authenticated user and reconciles the mirror.
 */
export const verifyCheckoutReturnFn = createServerFn({ method: "POST" })
  .validator((d: unknown) => d)
  .handler(
    withErrorBoundary(
      async ({ data }): Promise<Envelope<VerifyCheckoutOutcome>> => {
        await guardMutation("billing");
        const user = await currentBillingUser();
        if (!user) {
          return unauthenticatedError();
        }
        const validated = validateVerifyCheckoutInput(data);
        if ("ok" in validated && !validated.ok) {
          return validated;
        }
        await enforceRateLimits("billing-verify", user.id);
        return verifyCheckoutReturnForUser(user, data);
      },
    ),
  );

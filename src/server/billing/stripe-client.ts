/**
 * The cloud-only Stripe client (issue #29; FR-26/FR-30/FR-31; ADR-002 §5;
 * ARCH-002 `src/server/billing` component).
 *
 * - Cloud only: nothing in self-host imports this module (FR-26 — self-host
 *   neither requires nor reads Stripe configuration). The lazy factory
 *   throws when the required configuration is absent; the readiness gate
 *   (`stripe` dependency check) keeps the digital surface closed in that
 *   case, so no request path reaches this module unconfigured.
 * - Pinned API version: every client pins `Stripe.API_VERSION` from the
 *   exact-pinned `stripe` npm package (dependency of record in
 *   package.json) — SPEC "pinned API version".
 * - Bounded calls: `maxNetworkRetries: 0` and `timeout: 3000` implement
 *   FR-31's bounded 3-second reconciliation budget (no unbounded Stripe
 *   wait inside request handling; TR-03 keeps client operations off
 *   Stripe entirely).
 * - Process-wide singleton anchored on `globalThis` (mirrors the pool,
 *   auth instance and Drizzle anchors): shared server modules can be
 *   emitted into more than one server graph and duplicate clients would
 *   defeat the singleton budget.
 *
 * Test-only seam: `STRIPE_API_BASE` (a full `http://host:port` URL)
 * redirects the client's API endpoint so hermetic tests can prove outage
 * behavior against a dead local endpoint ("no idle grant when Stripe is
 * unreachable", AC-11). Production deployments never set it; it is the
 * same trust level as any other runtime configuration variable and is
 * never logged.
 */

import { Stripe } from "stripe";

/** FR-31: the bounded budget for one reconciliation/checkout fetch. */
export const STRIPE_CALL_TIMEOUT_MS = 3000;

type GlobalWithStripe = typeof globalThis & {
  /** Process-wide lazily created Stripe client, shared by every copy. */
  __toddlebook_stripe_client__?: Stripe;
};

/** True when the three required cloud Stripe variables are all set. */
export function stripeConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (
    (env.STRIPE_SECRET_KEY ?? "").trim() !== "" &&
    (env.STRIPE_WEBHOOK_SECRET ?? "").trim() !== "" &&
    (env.STRIPE_PRICE_ID ?? "").trim() !== ""
  );
}

function stripeEndpointOverride(): {
  host: string;
  port: number;
  protocol: "http" | "https";
} | null {
  const raw = process.env.STRIPE_API_BASE?.trim();
  if (!raw) {
    return null;
  }
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }
    return {
      host: url.hostname,
      port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
      protocol: url.protocol === "https:" ? "https" : "http",
    };
  } catch {
    return null;
  }
}

/**
 * Returns the process-wide Stripe client, creating it on first use.
 * Throws when the cloud Stripe configuration is absent — callers run
 * behind the readiness gate, which fails closed before this module is
 * reached (the readiness check itself constructs the client only when the
 * variables are present).
 */
export function getStripeClient(): Stripe {
  const store = globalThis as GlobalWithStripe;
  const existing = store.__toddlebook_stripe_client__;
  if (existing) {
    return existing;
  }
  const secretKey = process.env.STRIPE_SECRET_KEY?.trim();
  if (!secretKey) {
    throw new Error("Stripe client requested without STRIPE_SECRET_KEY");
  }
  const endpoint = stripeEndpointOverride();
  const created = new Stripe(secretKey, {
    // Pinned API version of the exact-pinned SDK (SPEC FR-26/ADR-002 §5).
    apiVersion: Stripe.API_VERSION,
    // FR-31: bounded, single-attempt calls — Stripe retrying is the
    // webhook's job (5xx), never this client's.
    maxNetworkRetries: 0,
    timeout: STRIPE_CALL_TIMEOUT_MS,
    ...(endpoint ?? {}),
  });
  store.__toddlebook_stripe_client__ = created;
  return created;
}

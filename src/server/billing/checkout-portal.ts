/**
 * Cloud-only hosted Checkout, Billing Portal, return verification, and status
 * core (issue #30; FR-06, FR-26, FR-27, FR-28, FR-29, FR-31, FR-32, FR-33,
 * FR-34, FR-38; AC-09, AC-10, AC-11, AC-12; ADR-002 §5).
 *
 * Security invariants enforced at this boundary:
 * - Cloud only (FR-26): every entry point checks `readRuntimeConfig()` first
 *   and returns NOT_FOUND outside cloud mode without reading Stripe env vars
 *   or initializing the Stripe client.
 * - Verified email required (FR-06): cloud users must verify email before
 *   Checkout or Portal.
 * - Server-controlled pricing & offer (FR-28/FR-34): `billing.checkout`
 *   accepts NO client parameters — any client-supplied price, amount,
 *   currency, customer, quantity, trial, or unknown key is rejected with
 *   VALIDATION. Price comes exclusively from server `STRIPE_PRICE_ID` (which
 *   `rejectUnlessPlanPrice` verifies against the plan contract);
 *   automatic_tax, allow_promotion_codes, adaptive_pricing, and trials are
 *   all disabled/absent.
 * - Verified plan terms (FR-28/FR-34): before anything else toward a
 *   Checkout session, the configured Price is retrieved from Stripe and must
 *   match the shared plan contract (`plan-contract.ts`: active, SGD 500,
 *   recurring monthly with interval_count 1, no quantity transform). A wrong,
 *   missing, malformed, or unreachable Price refuses Checkout with
 *   DEPENDENCY_UNAVAILABLE before any user-state lookup, so no session is
 *   created and no access can follow. `/app/billing` renders its price from
 *   the same contract.
 * - User binding & ownership verification (FR-28/AC-11): Checkout sessions
 *   carry `client_reference_id`, `metadata.userId`, and
 *   `subscription_data.metadata.userId` set to the authenticated owner. The
 *   return verifier retrieves the session from Stripe, verifies every present
 *   user binding equals the authenticated user (foreign or missing sessions
 *   return NOT_FOUND), verifies mode `"subscription"` and price matching
 *   `STRIPE_PRICE_ID`, checks customer ownership consistency, and reconciles
 *   the mirror before granting access.
 * - Duplicate-active routing to Portal (FR-32/AC-09/AC-11): accounts with an
 *   `active`, `trialing`, or `past_due` subscription cannot create a second
 *   Checkout session — `createCheckoutSessionForUser` rejects with CONFLICT
 *   and includes a freshly minted Portal URL (`fields.action = "portal"`,
 *   `fields.portalUrl`) so the UI redirects straight to the Billing Portal.
 * - Period-end cancellation (FR-29/FR-34/OD-01): Portal sessions use a
 *   period-end configuration (`subscription_cancel.mode = "at_period_end"`,
 *   `proration_behavior = "none"`, `payment_method_update.enabled = true`,
 *   `invoice_history.enabled = true`, `subscription_update.enabled = false`,
 *   `subscription_pause.enabled = false`). Immediate cancellation and
 *   self-service reactivation are never offered.
 * - Return-path allowlist (ADR-002 §1; AC-11): `billing.portal` accepts only
 *   exact local app paths (`/app/billing`, `/app/settings`, `/app`) anchored
 *   to server `APP_URL`, rejecting external/open-redirect URLs with VALIDATION.
 * - No Stripe identifiers leaked to client DTOs or logs (FR-38).
 *
 * Observability (issue #33; SPEC §Observability "Logs" and "Metrics"), all
 * through the structured catalog and each inside the scope of the request
 * that asked (the same `request_id` as its `http.request` line):
 * - `billing.checkout_created` / `billing.portal_created`: the event name
 *   alone, once per hosted session Stripe returned that this module accepted
 *   and is returning to the caller. Never for a refusal — a mode, email,
 *   input, configuration, plan, locked-account or duplicate-active refusal, a
 *   Stripe error, or a URL the server rejected — and not for the Portal
 *   session a duplicate-active refusal mints as a convenience, because that
 *   request is answered as a refused Checkout. The two events carry no
 *   field, so no session, customer, subscription or price id, URL, return
 *   path, address or user id has anywhere to land.
 * - `billing.plan_rejected`: the configured Price is not the plan, with the
 *   reason name only. #30 wrote this line by hand to the console; it is a
 *   catalog event now, like every other line.
 */

import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type Stripe from "stripe";

import { appUrl } from "../auth/instance";
import { getDb } from "../db/client";
import { subscriptions } from "../db/schema";
import {
  conflictError,
  notFoundError,
  validationError,
  type Envelope,
} from "../envelope";
import { logEvent } from "../observability/logger";
import { readRuntimeConfig } from "../runtime-config";
import {
  FAILED_RENEWAL_GRACE_MS,
  mapMirrorAccess,
} from "./access-mapping";
import { billingNow } from "./billing-clock";
import { resolveAccess } from "./entitlement";
import { CLOUD_PLAN_PRICE } from "./plan-contract";
import { reconcileSubscription } from "./reconcile";
import { getStripeClient } from "./stripe-client";
import {
  applySubscriptionSnapshot,
  getSubscriptionMirror,
  snapshotFromStripeSubscription,
  type SubscriptionMirrorRow,
} from "./subscription-service";

/** Allowlisted local return paths for Stripe Billing Portal (ADR-002 §1). */
export const ALLOWED_BILLING_RETURN_PATHS = [
  "/app/billing",
  "/app/settings",
  "/app",
] as const;

export type BillingReturnPath = (typeof ALLOWED_BILLING_RETURN_PATHS)[number];

export const DEFAULT_BILLING_RETURN_PATH: BillingReturnPath = "/app/billing";

const ALLOWED_RETURN_PATH_SET = new Set<string>(ALLOWED_BILLING_RETURN_PATHS);

/** Statuses that block creating a second Checkout session (FR-32). */
const DUPLICATE_BLOCKED_STATUSES = new Set([
  "active",
  "trialing",
  "past_due",
]);

/** Stripe Checkout Session ID format (cs_test_... / cs_live_... / cs_...). */
const CHECKOUT_SESSION_ID_RE = /^cs_[A-Za-z0-9_]{8,200}$/;

export const PORTAL_POLICY_METADATA_KEY = "toddlebook_portal_policy";
export const PORTAL_POLICY_METADATA_VALUE = "v1_period_end_cancel";

/**
 * Canonical Stripe Billing Portal configuration enforced for cloud sessions
 * (FR-29/FR-34): payment-method updates, invoice history, and period-end
 * cancellation ONLY — no immediate cancellation, no plan switching, no pause,
 * no proration.
 */
export const PORTAL_CONFIGURATION_PARAMS: Stripe.BillingPortal.ConfigurationCreateParams =
  {
    metadata: {
      [PORTAL_POLICY_METADATA_KEY]: PORTAL_POLICY_METADATA_VALUE,
    },
    features: {
      invoice_history: { enabled: true },
      payment_method_update: { enabled: true },
      subscription_cancel: {
        enabled: true,
        mode: "at_period_end",
        proration_behavior: "none",
      },
      subscription_pause: { enabled: false },
      subscription_update: { enabled: false },
    },
  };

/** Authenticated owner identity passed from the server-function boundary. */
export type BillingUser = {
  id: string;
  email: string;
  emailVerified: boolean;
};

/**
 * Client-safe billing status DTO (`billing.status`). Deliberately omits all
 * Stripe identifiers (`stripeCustomerId`, `stripeSubscriptionId`, `priceId`)
 * so none reach the browser, URLs, or logs (FR-38).
 */
export type BillingStatusView = {
  accessKind: "full" | "billing_only";
  subscriptionStatus: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  /** ISO timestamp when the 7-day failed-renewal grace ends, or null. */
  graceEndsAt: string | null;
  portalAvailable: boolean;
  checkoutAvailable: boolean;
};

export type HostedRedirectView = {
  url: string;
};

export type VerifyCheckoutOutcome = {
  outcome: "activated" | "pending" | "expired";
  status: BillingStatusView;
};

/** Injectable Stripe gateway for hermetic unit/integration tests. */
export type BillingStripeGateway = {
  createCheckoutSession(
    params: Stripe.Checkout.SessionCreateParams,
  ): Promise<{ id: string; url: string | null }>;
  /** Returns null specifically when Stripe reports the session does not exist (404). */
  retrieveCheckoutSession(sessionId: string): Promise<unknown | null>;
  /** Returns null specifically when Stripe reports the Price does not exist (404). */
  retrievePrice(priceId: string): Promise<unknown | null>;
  retrieveSubscription(subscriptionId: string): Promise<unknown>;
  createPortalSession(params: {
    customer: string;
    returnUrl: string;
  }): Promise<{ url: string | null }>;
};

// ---------------------------------------------------------------------------
// Pure validators & helpers (unit-tested directly)
// ---------------------------------------------------------------------------

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return false;
  }
  const proto = Object.getPrototypeOf(raw);
  return proto === Object.prototype || proto === null;
}

/**
 * Validates `billing.checkout` input (FR-28/AC-11): the client may not supply
 * ANY parameters (no price, amount, currency, customer, trial, or unknown key).
 */
export function validateCheckoutInput(raw: unknown): Envelope<never> | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (!isPlainObject(raw)) {
    return validationError(
      { payload: "Checkout accepts no client parameters." },
      "Checkout parameters are controlled by the server.",
    );
  }
  const keys = Object.keys(raw);
  if (keys.length > 0) {
    const fields = Object.fromEntries(
      keys.map((key) => [
        key,
        "Client cannot supply checkout pricing, customer, or session parameters.",
      ]),
    );
    return validationError(
      fields,
      "Checkout parameters are controlled by the server.",
    );
  }
  return null;
}

/** Validates one billing return path against the local-path allowlist. */
export function validateBillingReturnPath(
  raw: unknown,
): BillingReturnPath | null {
  if (typeof raw !== "string") {
    return null;
  }
  return ALLOWED_RETURN_PATH_SET.has(raw)
    ? (raw as BillingReturnPath)
    : null;
}

/**
 * Validates `billing.portal` input: accepts empty payload or `{ returnPath }`
 * where `returnPath` is in `ALLOWED_BILLING_RETURN_PATHS`. Rejects any unknown
 * keys (such as `customer` or `return_url`) and any external/open-redirect URL.
 */
export function validatePortalInput(
  raw: unknown,
): { ok: true; returnPath: BillingReturnPath } | Envelope<never> {
  if (raw === undefined || raw === null) {
    return { ok: true, returnPath: DEFAULT_BILLING_RETURN_PATH };
  }
  if (!isPlainObject(raw)) {
    return validationError(
      { payload: "Invalid billing portal request." },
      "Invalid billing portal request.",
    );
  }
  const unknownKeys = Object.keys(raw).filter((key) => key !== "returnPath");
  if (unknownKeys.length > 0) {
    const fields = Object.fromEntries(
      unknownKeys.map((key) => [key, "Unexpected parameter."]),
    );
    return validationError(fields, "Invalid billing portal request.");
  }
  if (raw.returnPath === undefined) {
    return { ok: true, returnPath: DEFAULT_BILLING_RETURN_PATH };
  }
  const validPath = validateBillingReturnPath(raw.returnPath);
  if (!validPath) {
    return validationError(
      {
        returnPath:
          "Return path must be an allowlisted local application path.",
      },
      "Invalid return path.",
    );
  }
  return { ok: true, returnPath: validPath };
}

/**
 * Validates `billing.verifyCheckout` input: strictly `{ sessionId }` matching
 * Stripe's Checkout Session ID shape, rejecting all extra keys.
 */
export function validateVerifyCheckoutInput(
  raw: unknown,
): { ok: true; sessionId: string } | Envelope<never> {
  if (!isPlainObject(raw)) {
    return validationError(
      { payload: "Invalid checkout verification request." },
      "Invalid checkout verification request.",
    );
  }
  const unknownKeys = Object.keys(raw).filter((key) => key !== "sessionId");
  if (unknownKeys.length > 0) {
    const fields = Object.fromEntries(
      unknownKeys.map((key) => [key, "Unexpected parameter."]),
    );
    return validationError(fields, "Invalid checkout verification request.");
  }
  const sessionId = raw.sessionId;
  if (
    typeof sessionId !== "string" ||
    !CHECKOUT_SESSION_ID_RE.test(sessionId)
  ) {
    return validationError(
      { sessionId: "Invalid checkout session reference." },
      "Invalid checkout session reference.",
    );
  }
  return { ok: true, sessionId };
}

/**
 * Verifies that a retrieved Stripe Checkout Session belongs to `userId`
 * (FR-28/AC-11). At least one user binding (`client_reference_id` or
 * `metadata.userId`) must be present, and EVERY present binding must equal
 * `userId`. Foreign, missing, or conflicting bindings return false.
 */
export function verifyCheckoutSessionOwnership(
  session: unknown,
  userId: string,
): boolean {
  if (!userId || !session || typeof session !== "object") {
    return false;
  }
  const s = session as {
    client_reference_id?: unknown;
    metadata?: { userId?: unknown } | null;
  };
  const ref =
    typeof s.client_reference_id === "string" &&
    s.client_reference_id.length > 0
      ? s.client_reference_id
      : null;
  const meta =
    typeof s.metadata?.userId === "string" && s.metadata.userId.length > 0
      ? s.metadata.userId
      : null;
  if (ref === null && meta === null) {
    return false;
  }
  if (ref !== null && ref !== userId) {
    return false;
  }
  if (meta !== null && meta !== userId) {
    return false;
  }
  return true;
}

/**
 * Why a Stripe Price is not the plan. A fixed reason name only — safe to log
 * because it is neither a value nor a Stripe identifier (FR-38). It is the
 * same set as the catalog's `PLAN_PRICE_PROBLEMS`
 * (../observability/events.ts): the `billing.plan_rejected` event accepts
 * only those tokens, so a reason added here without its token does not
 * compile where it is logged (`rejectUnlessPlanPrice`).
 */
export type PlanPriceProblem =
  /** Not a Price object for the requested ID, or a required part is absent. */
  | "malformed"
  /** Stripe reports no such Price. */
  | "missing"
  /** Archived: cannot be used for a new subscription. */
  | "inactive"
  /** A one-time Price, not a subscription. */
  | "not_recurring"
  | "currency"
  | "unit_amount"
  | "interval"
  | "interval_count"
  /** Would change what quantity 1 is billed for. */
  | "quantity_transform";

export type PlanPriceCheck =
  { ok: true } | { ok: false; problem: PlanPriceProblem };

/**
 * Checks a retrieved Stripe Price object against the plan contract
 * (FR-28/FR-34). Every term must be present and equal to `CLOUD_PLAN_PRICE`;
 * a term that is absent or has the wrong type fails the check it belongs to,
 * so anything unexpected is refused. `expectedId` binds the result to the
 * Price that was asked for. Pure — the caller does the Stripe retrieval.
 */
export function checkPlanPrice(
  raw: unknown,
  expectedId: string,
): PlanPriceCheck {
  if (raw === null) {
    return { ok: false, problem: "missing" };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, problem: "malformed" };
  }
  const price = raw as Record<string, unknown>;
  if (price.id !== expectedId) {
    return { ok: false, problem: "malformed" };
  }
  if (price.active !== true) {
    return { ok: false, problem: "inactive" };
  }
  if (price.type !== "recurring") {
    return { ok: false, problem: "not_recurring" };
  }
  const recurring = price.recurring;
  if (
    typeof recurring !== "object" ||
    recurring === null ||
    Array.isArray(recurring)
  ) {
    return { ok: false, problem: "malformed" };
  }
  const terms = recurring as Record<string, unknown>;
  if (price.currency !== CLOUD_PLAN_PRICE.currency) {
    return { ok: false, problem: "currency" };
  }
  if (price.unit_amount !== CLOUD_PLAN_PRICE.unitAmount) {
    return { ok: false, problem: "unit_amount" };
  }
  if (terms.interval !== CLOUD_PLAN_PRICE.interval) {
    return { ok: false, problem: "interval" };
  }
  if (terms.interval_count !== CLOUD_PLAN_PRICE.intervalCount) {
    return { ok: false, problem: "interval_count" };
  }
  if (
    price.transform_quantity !== undefined &&
    price.transform_quantity !== null
  ) {
    return { ok: false, problem: "quantity_transform" };
  }
  return { ok: true };
}

/**
 * Builds the exact server-controlled Stripe Checkout Session parameters
 * (FR-28/FR-34): the single server-configured plan-contract price, subscription
 * mode, user binding in both `client_reference_id` and `metadata.userId` (and
 * on `subscription_data.metadata`), no trials, no automatic tax, no promotion
 * codes, no adaptive/localized pricing, and APP_URL-anchored return paths.
 */
export function buildCheckoutSessionParams(input: {
  userId: string;
  userEmail: string;
  priceId: string;
  appOrigin: string;
  existingCustomerId: string | null;
}): Stripe.Checkout.SessionCreateParams {
  return {
    mode: "subscription",
    line_items: [{ price: input.priceId, quantity: 1 }],
    client_reference_id: input.userId,
    metadata: { userId: input.userId },
    subscription_data: {
      metadata: { userId: input.userId },
    },
    automatic_tax: { enabled: false },
    allow_promotion_codes: false,
    adaptive_pricing: { enabled: false },
    success_url: `${input.appOrigin}/app/billing?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${input.appOrigin}/app/billing?checkout=canceled`,
    ...(input.existingCustomerId
      ? { customer: input.existingCustomerId }
      : { customer_email: input.userEmail }),
  };
}

/**
 * Validates that a Stripe-returned hosted Checkout or Portal URL targets the
 * expected Stripe hosted origin (or the hermetic `STRIPE_API_BASE` origin in
 * test runs). Prevents malformed or non-HTTP(S) redirect values from ever
 * reaching `window.location.assign`.
 */
export function isAllowedStripeHostedUrl(
  raw: unknown,
  kind: "checkout" | "portal",
  env: Record<string, string | undefined> = process.env,
): raw is string {
  if (typeof raw !== "string" || raw.length === 0) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  const expectedHost =
    kind === "checkout" ? "checkout.stripe.com" : "billing.stripe.com";
  if (parsed.protocol === "https:" && parsed.hostname === expectedHost) {
    return true;
  }
  // Test-only seam (STRIPE_API_BASE): allow hosted redirects emitted by a
  // local mock Stripe server in hermetic integration/E2E tests.
  const apiBase = env.STRIPE_API_BASE?.trim();
  if (apiBase) {
    try {
      const mockOrigin = new URL(apiBase).origin;
      if (parsed.origin === mockOrigin) {
        return true;
      }
    } catch {
      // ignore invalid test override
    }
  }
  return false;
}

/** Projects a mirror row + access kind into the leak-free client status DTO. */
export function toBillingStatusView(
  mirror: SubscriptionMirrorRow | null,
  accessKind: "full" | "billing_only",
): BillingStatusView {
  const status = mirror?.status ?? null;
  const isDuplicateBlocked =
    status !== null && DUPLICATE_BLOCKED_STATUSES.has(status);
  const graceEndsAt =
    status === "past_due" && mirror?.paymentFailedAt
      ? new Date(
          mirror.paymentFailedAt.getTime() + FAILED_RENEWAL_GRACE_MS,
        ).toISOString()
      : null;
  return {
    accessKind,
    subscriptionStatus: status,
    currentPeriodEnd: mirror?.currentPeriodEnd
      ? mirror.currentPeriodEnd.toISOString()
      : null,
    cancelAtPeriodEnd: mirror?.cancelAtPeriodEnd ?? false,
    graceEndsAt,
    portalAvailable: Boolean(mirror?.stripeCustomerId && isDuplicateBlocked),
    checkoutAvailable: !isDuplicateBlocked,
  };
}

// ---------------------------------------------------------------------------
// Production Stripe gateway (lazy — never touched in self-host)
// ---------------------------------------------------------------------------

type GlobalWithPortalCache = typeof globalThis & {
  __toddlebook_portal_config_cache__?: Map<string, string>;
};

function portalConfigCache(): Map<string, string> {
  const store = globalThis as GlobalWithPortalCache;
  if (!store.__toddlebook_portal_config_cache__) {
    store.__toddlebook_portal_config_cache__ = new Map();
  }
  return store.__toddlebook_portal_config_cache__;
}

function portalCacheKey(
  env: Record<string, string | undefined> = process.env,
): string {
  return createHash("sha256")
    .update(`${env.STRIPE_SECRET_KEY ?? ""}|${env.STRIPE_API_BASE ?? ""}`)
    .digest("hex")
    .slice(0, 16);
}

/**
 * Resolves the Stripe Billing Portal configuration ID that enforces period-end
 * cancellation, payment-method updates, and invoice history (FR-29/FR-34).
 *
 * Uses explicit `STRIPE_PORTAL_CONFIGURATION_ID` if configured; otherwise
 * finds or creates the canonical period-end configuration once per process.
 */
async function resolvePortalConfigurationId(client: Stripe): Promise<string> {
  const explicit = process.env.STRIPE_PORTAL_CONFIGURATION_ID?.trim();
  if (explicit) {
    return explicit;
  }
  const cache = portalConfigCache();
  const key = portalCacheKey();
  const cached = cache.get(key);
  if (cached) {
    return cached;
  }
  const listed = await client.billingPortal.configurations.list({
    active: true,
    limit: 100,
  });
  const matching = listed.data.find(
    (cfg) =>
      cfg.metadata?.[PORTAL_POLICY_METADATA_KEY] ===
        PORTAL_POLICY_METADATA_VALUE &&
      cfg.features.subscription_cancel.enabled === true &&
      cfg.features.subscription_cancel.mode === "at_period_end" &&
      cfg.features.subscription_update.enabled === false,
  );
  if (matching) {
    cache.set(key, matching.id);
    return matching.id;
  }
  const created = await client.billingPortal.configurations.create(
    PORTAL_CONFIGURATION_PARAMS,
  );
  cache.set(key, created.id);
  return created.id;
}

function isStripeNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const candidate = err as { statusCode?: unknown; code?: unknown };
  return (
    candidate.statusCode === 404 || candidate.code === "resource_missing"
  );
}

function defaultStripeGateway(): BillingStripeGateway {
  return {
    async createCheckoutSession(params) {
      const session = await getStripeClient().checkout.sessions.create(params);
      return { id: session.id, url: session.url };
    },
    async retrieveCheckoutSession(sessionId) {
      try {
        return await getStripeClient().checkout.sessions.retrieve(sessionId, {
          expand: ["subscription"],
        });
      } catch (err) {
        if (isStripeNotFoundError(err)) {
          return null;
        }
        throw err;
      }
    },
    async retrievePrice(priceId) {
      try {
        return await getStripeClient().prices.retrieve(priceId);
      } catch (err) {
        if (isStripeNotFoundError(err)) {
          return null;
        }
        throw err;
      }
    },
    async retrieveSubscription(subscriptionId) {
      return getStripeClient().subscriptions.retrieve(subscriptionId);
    },
    async createPortalSession({ customer, returnUrl }) {
      const client = getStripeClient();
      const configuration = await resolvePortalConfigurationId(client);
      const session = await client.billingPortal.sessions.create({
        customer,
        return_url: returnUrl,
        configuration,
      });
      return { url: session.url };
    },
  };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function forbiddenError(message: string): Envelope<never> {
  return { ok: false, error: { code: "FORBIDDEN", message } };
}

function unavailableError(message: string): Envelope<never> {
  return { ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", message } };
}

/**
 * Defense-in-depth mode check (FR-26/AC-12): self-host and unknown modes
 * return NOT_FOUND before any Stripe config or client is ever touched.
 */
function cloudModeRejection(): Envelope<never> | null {
  const config = readRuntimeConfig();
  if (!config.mode.known || config.mode.value !== "cloud") {
    return notFoundError("Billing is not available in this mode.");
  }
  return null;
}

function verifiedEmailRejection(user: BillingUser): Envelope<never> | null {
  if (!user.emailVerified) {
    return forbiddenError("Please verify your email before managing billing.");
  }
  return null;
}

function serverPriceId(): string | null {
  const raw = process.env.STRIPE_PRICE_ID?.trim();
  return raw && raw.length > 0 ? raw : null;
}

function serverAppOrigin(): string | null {
  return appUrl()?.origin ?? null;
}

async function findOwnerByStripeCustomerId(
  stripeCustomerId: string,
): Promise<string | null> {
  const rows = await getDb()
    .select({ userId: subscriptions.userId })
    .from(subscriptions)
    .where(eq(subscriptions.stripeCustomerId, stripeCustomerId))
    .limit(1);
  return rows[0]?.userId ?? null;
}

function extractStripeId(raw: unknown): string | null {
  if (typeof raw === "string" && raw.length > 0) {
    return raw;
  }
  if (raw && typeof raw === "object" && "id" in raw) {
    const id = (raw as { id?: unknown }).id;
    if (typeof id === "string" && id.length > 0) {
      return id;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Service operations (called by src/server/billing/fns.ts and integration tests)
// ---------------------------------------------------------------------------

/**
 * `billing.status` (cloud only): evaluates live access (including FR-31 stale
 * / past_due reconciliation) and returns the leak-free status view. Locked
 * accounts are refused with FORBIDDEN (no post-subscription access, OD-01).
 */
export async function getBillingStatusForUser(
  user: BillingUser,
  opts: { now?: Date } = {},
): Promise<Envelope<BillingStatusView>> {
  const modeDenial = cloudModeRejection();
  if (modeDenial) {
    return modeDenial;
  }
  const verifiedDenial = verifiedEmailRejection(user);
  if (verifiedDenial) {
    return verifiedDenial;
  }
  const now = opts.now ?? billingNow();
  const accessKind = await resolveAccess(user.id, now);
  if (accessKind === "locked") {
    return forbiddenError("This account no longer has subscription access.");
  }
  const mirror = await getSubscriptionMirror(user.id);
  return { ok: true, data: toBillingStatusView(mirror, accessKind) };
}

/**
 * FR-28/FR-34 plan gate: retrieves the configured Price from Stripe and
 * returns an error envelope unless it IS the advertised plan. Callers MUST
 * NOT create a Checkout session when an envelope is returned. A Price that
 * does not exist, does not match `CLOUD_PLAN_PRICE`, or cannot be retrieved
 * is refused; only a Price that passes `checkPlanPrice` returns null.
 *
 * The retrieval is deliberately not cached: every Checkout attempt is judged
 * against the Price as Stripe holds it at that moment.
 *
 * A Price that is not the plan is one `billing.plan_rejected` event, carrying
 * the reason name only. A Price that could not be retrieved is not a plan
 * rejection and writes no event — nothing was learned about the Price.
 */
export async function rejectUnlessPlanPrice(
  gateway: BillingStripeGateway,
  priceId: string,
): Promise<Envelope<never> | null> {
  let rawPrice: unknown;
  try {
    rawPrice = await gateway.retrievePrice(priceId);
  } catch {
    return unavailableError(
      "Checkout is temporarily unavailable. Try again in a moment.",
    );
  }
  const check = checkPlanPrice(rawPrice, priceId);
  if (!check.ok) {
    logEvent("billing.plan_rejected", { problem: check.problem });
    return unavailableError("Billing is not configured right now.");
  }
  return null;
}

/**
 * `billing.checkout` (cloud only; FR-28/FR-32/FR-34):
 * - Rejects any client-supplied parameters (forged price/amount/currency/customer).
 * - Refuses unless the configured Stripe Price matches the plan contract
 *   (`rejectUnlessPlanPrice`), before any user-state lookup.
 * - Rejects locked accounts (FORBIDDEN; no reactivation path).
 * - Rejects active/trialing/past_due accounts with CONFLICT and a hosted
 *   Billing Portal URL (`fields.action = "portal"`, `fields.portalUrl`) so
 *   the UI redirects duplicate-active attempts straight to the Portal.
 * - Creates a Stripe-hosted subscription Checkout session for the single
 *   plan-contract price bound to the authenticated owner.
 */
export async function createCheckoutSessionForUser(
  user: BillingUser,
  rawInput: unknown,
  opts: { now?: Date; gateway?: BillingStripeGateway } = {},
): Promise<Envelope<HostedRedirectView>> {
  const modeDenial = cloudModeRejection();
  if (modeDenial) {
    return modeDenial;
  }
  const verifiedDenial = verifiedEmailRejection(user);
  if (verifiedDenial) {
    return verifiedDenial;
  }
  const inputError = validateCheckoutInput(rawInput);
  if (inputError) {
    return inputError;
  }

  const priceId = serverPriceId();
  const appOrigin = serverAppOrigin();
  if (!priceId || !appOrigin) {
    return unavailableError("Billing is not configured right now.");
  }

  const now = opts.now ?? billingNow();
  const gateway = opts.gateway ?? defaultStripeGateway();

  // FR-28/FR-34: refuse everything unless the configured Price IS the plan
  // the page advertises. This precedes every user-state lookup, so a wrong,
  // missing, malformed, or unreachable Price creates no Checkout session and
  // nothing below can grant access.
  const planRejection = await rejectUnlessPlanPrice(gateway, priceId);
  if (planRejection) {
    return planRejection;
  }

  // Evaluate live access (reconciles stale/past_due mirrors first).
  let accessKind = await resolveAccess(user.id, now);
  if (accessKind === "locked") {
    return forbiddenError("This account no longer has subscription access.");
  }

  let mirror = await getSubscriptionMirror(user.id);
  // If an incomplete checkout recorded a subscription id, reconcile once so a
  // just-completed payment is caught before minting another Checkout session.
  if (
    mirror &&
    mirror.status === "incomplete" &&
    mirror.stripeSubscriptionId !== null
  ) {
    const reconciled = await reconcileSubscription(user.id, {
      now,
      fetchSnapshot: (subId) => gateway.retrieveSubscription(subId),
    });
    if (reconciled.outcome === "reconciled" && reconciled.mirror) {
      mirror = reconciled.mirror;
      accessKind = mapMirrorAccess(mirror, now);
      if (accessKind === "locked") {
        return forbiddenError(
          "This account no longer has subscription access.",
        );
      }
    }
  }

  // FR-32/AC-09/AC-11: an active, trialing, or past_due subscriber MUST NOT
  // create a second subscription — reject Checkout and route to Portal.
  // The Portal session minted here is a convenience inside a request that is
  // answered as a refused Checkout, and may fail silently. It deliberately
  // writes no `billing.portal_created`: that event counts Portal sessions
  // the user asked for and was handed, and both operations share one route
  // template, so the event name is the only thing telling them apart.
  if (mirror && DUPLICATE_BLOCKED_STATUSES.has(mirror.status)) {
    let portalUrl: string | undefined;
    try {
      const portal = await gateway.createPortalSession({
        customer: mirror.stripeCustomerId,
        returnUrl: `${appOrigin}${DEFAULT_BILLING_RETURN_PATH}`,
      });
      if (isAllowedStripeHostedUrl(portal.url, "portal")) {
        portalUrl = portal.url;
      }
    } catch {
      // Even if Portal creation transiently fails, Checkout stays rejected.
    }
    return conflictError(
      "You already have an active subscription. Use the Billing Portal to manage it.",
      portalUrl ? { action: "portal", portalUrl } : { action: "portal" },
    );
  }

  const params = buildCheckoutSessionParams({
    userId: user.id,
    userEmail: user.email,
    priceId,
    appOrigin,
    existingCustomerId: mirror?.stripeCustomerId ?? null,
  });

  try {
    const created = await gateway.createCheckoutSession(params);
    if (!isAllowedStripeHostedUrl(created.url, "checkout")) {
      return unavailableError(
        "Checkout could not be started right now. Try again in a moment.",
      );
    }
    // Stripe returned a hosted session this module is handing to the user.
    logEvent("billing.checkout_created", {});
    return { ok: true, data: { url: created.url } };
  } catch {
    return unavailableError(
      "Checkout is temporarily unavailable. Try again in a moment.",
    );
  }
}

/**
 * `billing.portal` (cloud only; FR-29/AC-09):
 * - Validates optional `returnPath` against the local-path allowlist (rejects
 *   unknown keys and external URLs).
 * - Refuses locked accounts (FORBIDDEN) and accounts without a live
 *   subscription mirror (NOT_FOUND).
 * - Creates a Stripe Billing Portal session using the owner's server-side
 *   `stripeCustomerId` and the period-end cancellation configuration.
 */
export async function createPortalSessionForUser(
  user: BillingUser,
  rawInput: unknown,
  opts: { now?: Date; gateway?: BillingStripeGateway } = {},
): Promise<Envelope<HostedRedirectView>> {
  const modeDenial = cloudModeRejection();
  if (modeDenial) {
    return modeDenial;
  }
  const verifiedDenial = verifiedEmailRejection(user);
  if (verifiedDenial) {
    return verifiedDenial;
  }
  const validated = validatePortalInput(rawInput);
  if ("ok" in validated && !validated.ok) {
    return validated;
  }
  const returnPath = (validated as { ok: true; returnPath: BillingReturnPath })
    .returnPath;

  const appOrigin = serverAppOrigin();
  if (!appOrigin) {
    return unavailableError("Billing is not configured right now.");
  }

  const now = opts.now ?? billingNow();
  const accessKind = await resolveAccess(user.id, now);
  if (accessKind === "locked") {
    return forbiddenError("This account no longer has subscription access.");
  }

  const mirror = await getSubscriptionMirror(user.id);
  if (
    !mirror ||
    !mirror.stripeCustomerId ||
    !DUPLICATE_BLOCKED_STATUSES.has(mirror.status)
  ) {
    return notFoundError(
      "No active subscription found for this account. Start a subscription first.",
    );
  }

  const gateway = opts.gateway ?? defaultStripeGateway();
  try {
    const portal = await gateway.createPortalSession({
      customer: mirror.stripeCustomerId,
      returnUrl: `${appOrigin}${returnPath}`,
    });
    if (!isAllowedStripeHostedUrl(portal.url, "portal")) {
      return unavailableError(
        "The Billing Portal could not be opened right now. Try again in a moment.",
      );
    }
    // Stripe returned a hosted session this module is handing to the user.
    logEvent("billing.portal_created", {});
    return { ok: true, data: { url: portal.url } };
  } catch {
    return unavailableError(
      "The Billing Portal is temporarily unavailable. Try again in a moment.",
    );
  }
}

/**
 * Checkout return ownership verification & reconciliation (FR-28/FR-31/AC-09/AC-11):
 * - Retrieves the Checkout Session from Stripe (bounded 3s client).
 * - Verifies `client_reference_id` / `metadata.userId` belongs to the
 *   authenticated user — foreign or missing sessions return NOT_FOUND so
 *   cross-owner session IDs are never distinguishable or claimable.
 * - Verifies subscription mode, server-configured `STRIPE_PRICE_ID`, and
 *   customer-owner consistency in PostgreSQL before applying the snapshot.
 */
export async function verifyCheckoutReturnForUser(
  user: BillingUser,
  rawInput: unknown,
  opts: { now?: Date; gateway?: BillingStripeGateway } = {},
): Promise<Envelope<VerifyCheckoutOutcome>> {
  const modeDenial = cloudModeRejection();
  if (modeDenial) {
    return modeDenial;
  }
  const verifiedDenial = verifiedEmailRejection(user);
  if (verifiedDenial) {
    return verifiedDenial;
  }
  const validated = validateVerifyCheckoutInput(rawInput);
  if ("ok" in validated && !validated.ok) {
    return validated;
  }
  const sessionId = (validated as { ok: true; sessionId: string }).sessionId;

  const expectedPriceId = serverPriceId();
  if (!expectedPriceId) {
    return unavailableError("Billing is not configured right now.");
  }

  const now = opts.now ?? billingNow();
  const currentAccess = await resolveAccess(user.id, now);
  if (currentAccess === "locked") {
    return forbiddenError("This account no longer has subscription access.");
  }

  const gateway = opts.gateway ?? defaultStripeGateway();
  let rawSession: unknown;
  try {
    rawSession = await gateway.retrieveCheckoutSession(sessionId);
  } catch {
    return unavailableError(
      "Could not verify checkout right now. Refresh in a moment to check your subscription status.",
    );
  }

  // Foreign or nonexistent sessions return uniform NOT_FOUND (SPEC §Contracts).
  if (
    !rawSession ||
    !verifyCheckoutSessionOwnership(rawSession, user.id)
  ) {
    return notFoundError("Checkout session not found.");
  }

  const session = rawSession as {
    mode?: unknown;
    status?: unknown;
    customer?: unknown;
    subscription?: unknown;
  };
  if (session.mode !== "subscription") {
    return validationError(
      { sessionId: "Checkout session is not a subscription checkout." },
      "Invalid checkout session.",
    );
  }

  if (session.status === "expired") {
    const mirror = await getSubscriptionMirror(user.id);
    const kind = mirror ? mapMirrorAccess(mirror, now) : "billing_only";
    if (kind === "locked") {
      return forbiddenError("This account no longer has subscription access.");
    }
    return {
      ok: true,
      data: {
        outcome: "expired",
        status: toBillingStatusView(mirror, kind),
      },
    };
  }

  if (session.status !== "complete") {
    const mirror = await getSubscriptionMirror(user.id);
    const kind = mirror ? mapMirrorAccess(mirror, now) : "billing_only";
    if (kind === "locked") {
      return forbiddenError("This account no longer has subscription access.");
    }
    return {
      ok: true,
      data: {
        outcome: "pending",
        status: toBillingStatusView(mirror, kind),
      },
    };
  }

  // Completed session: resolve authoritative subscription snapshot.
  let rawSubscription: unknown = null;
  if (session.subscription && typeof session.subscription === "object") {
    rawSubscription = session.subscription;
  } else {
    const subId = extractStripeId(session.subscription);
    if (!subId) {
      const mirror = await getSubscriptionMirror(user.id);
      const kind = mirror ? mapMirrorAccess(mirror, now) : "billing_only";
      if (kind === "locked") {
        return forbiddenError(
          "This account no longer has subscription access.",
        );
      }
      return {
        ok: true,
        data: {
          outcome: "pending",
          status: toBillingStatusView(mirror, kind),
        },
      };
    }
    try {
      rawSubscription = await gateway.retrieveSubscription(subId);
    } catch {
      return unavailableError(
        "Could not confirm subscription details right now. Refresh in a moment.",
      );
    }
  }

  const snapshot = snapshotFromStripeSubscription(rawSubscription);
  if (!snapshot) {
    return unavailableError(
      "Could not confirm subscription details right now. Refresh in a moment.",
    );
  }

  // Price verification (FR-28/FR-34): never apply a subscription for an
  // unexpected price.
  if (snapshot.priceId !== expectedPriceId) {
    return validationError(
      { sessionId: "Checkout session does not match the configured plan." },
      "Checkout session does not match the configured plan.",
    );
  }

  // Customer consistency checks: session customer matches subscription
  // customer, never crosses into another user's mirror row, and respects the
  // existing user's duplicate-subscription guard.
  const sessionCustomerId = extractStripeId(session.customer);
  if (sessionCustomerId && sessionCustomerId !== snapshot.customerId) {
    return conflictError("Checkout customer details do not match.");
  }

  const customerOwner = await findOwnerByStripeCustomerId(snapshot.customerId);
  if (customerOwner !== null && customerOwner !== user.id) {
    return notFoundError("Checkout session not found.");
  }

  const existingMirror = await getSubscriptionMirror(user.id);
  if (existingMirror) {
    if (existingMirror.stripeCustomerId !== snapshot.customerId) {
      return conflictError(
        "You already have a billing profile with a different customer record.",
      );
    }
    if (
      DUPLICATE_BLOCKED_STATUSES.has(existingMirror.status) &&
      existingMirror.stripeSubscriptionId !== null &&
      existingMirror.stripeSubscriptionId !== snapshot.subscriptionId
    ) {
      return conflictError(
        "You already have an active subscription. Use the Billing Portal to manage it.",
      );
    }
  }

  const applied = await applySubscriptionSnapshot(snapshot, {
    now,
    attachUserId: user.id,
  });
  if (applied.outcome === "duplicate_subscription_rejected") {
    return conflictError(
      "You already have an active subscription. Use the Billing Portal to manage it.",
    );
  }
  if (applied.outcome !== "applied") {
    return unavailableError("Could not reconcile subscription status.");
  }
  if (applied.accessKind === "locked") {
    return forbiddenError("This account no longer has subscription access.");
  }

  const refreshed = await getSubscriptionMirror(user.id);
  return {
    ok: true,
    data: {
      outcome: applied.accessKind === "full" ? "activated" : "pending",
      status: toBillingStatusView(refreshed, applied.accessKind),
    },
  };
}

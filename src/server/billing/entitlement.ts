/**
 * Entitlement composition (issue #29; FR-27/FR-33; AC-10/AC-12; ADR-002
 * §5; ARCH-002 "Entitlement Composition and Stripe Boundary").
 *
 * THE one composition point evaluated server-side for reads and writes.
 * It lives at the route/server-function BOUNDARY: care services and the
 * schema import no Stripe, no subscription state and no deployment mode —
 * the boundary modules (care server functions, the print loader's server
 * function, the export handler, the auth gate/sign-in functions) call the
 * helpers here before touching care data.
 *
 * Mode behavior:
 * - self-host: full access for any authenticated account, WITHOUT reading
 *   Stripe, the mirror or billing state (FR-26/AC-12 — self-host bypass).
 * - cloud: the subscription mirror is mapped by `mapMirrorAccess`; a
 *   stale (older than 24 h) or `past_due` mirror reconciles first with
 *   the bounded Stripe call; transitions to locked revoke sessions and
 *   persist the access-end timestamp; returning access clears it.
 * - unknown/missing mode: fail closed (`locked`). The readiness gate
 *   keeps every digital route closed in that state anyway; this is
 *   defense in depth.
 *
 * Access kinds (FR-27/FR-33):
 * - `full` — active/trialing within the paid period, or past_due within
 *   the seven-day failed-renewal grace.
 * - `billing_only` — never-subscribed onboarding (no mirror row, or
 *   `incomplete` status): billing and account settings only, no care
 *   data.
 * - `locked` — access ended (post-grace past_due, unpaid, canceled,
 *   incomplete_expired, paused, expired period, unknown status): sign-in
 *   refused, sessions revoked, and NO settings/export/print/write path —
 *   there is no read-only experience (OD-01).
 *
 * Operation-level `read` remains a permission, not a post-subscription
 * offer: nothing here creates a read-only access kind.
 *
 * Observability (issue #33; SPEC §Metrics "entitlement denials"): every
 * refusal below is one structured `entitlement.denied` event naming the
 * boundary (`surface`) and the access kind (`access`) — never a user id,
 * email or subscription reference. The event is the counter; `request_id`
 * correlates it with the request line.
 */

import type { Envelope } from "../envelope";
import { logEvent } from "../observability/logger";
import { readRuntimeConfig } from "../runtime-config";
import { billingNow } from "./billing-clock";
import {
  mapMirrorAccess,
  mirrorIsStale,
  type AccessKind,
} from "./access-mapping";
import {
  clearAccessEnd,
  ensureLockedTransition,
  getSubscriptionMirror,
} from "./subscription-service";
import { reconcileSubscription } from "./reconcile";

/**
 * Resolves the account's access kind from the live mode and mirror.
 * `now` is injectable for controlled-clock tests.
 */
export async function resolveAccess(
  userId: string,
  now: Date = billingNow(),
): Promise<AccessKind> {
  const config = readRuntimeConfig();
  if (!config.mode.known) {
    // Fail closed (unreachable behind the readiness gate — defense in
    // depth): an unknown mode is digital-disabled, never self-host.
    return "locked";
  }
  if (config.mode.value === "selfhost") {
    // FR-26/AC-12: self-host never reads Stripe or billing state.
    return "full";
  }

  let row = await getSubscriptionMirror(userId);
  if (!row) {
    // No subscription: billing-only onboarding. Never reconciled (there
    // is nothing to reconcile) — Stripe being unreachable grants nothing.
    return "billing_only";
  }

  // FR-31: reconcile a stale (older than 24 h) or past_due mirror with
  // the bounded call before mapping. A failed reconcile keeps the LOCAL
  // mapping (an active/unexpired mirror or recorded grace stays usable;
  // an expired/inactive mirror never gains access).
  if (mirrorIsStale(row, now) || row.status === "past_due") {
    const result = await reconcileSubscription(userId, { now });
    if (result.outcome === "reconciled") {
      row = result.mirror ?? row;
    }
  }

  const kind = mapMirrorAccess(row, now);
  if (kind === "locked" && row.accessEndAt === null) {
    // The locally-observed transition (e.g. period end computed from the
    // mirror before the webhook arrived): persist the durable timestamp
    // and revoke every session row of the user in one transaction.
    await ensureLockedTransition(userId, now);
  } else if (kind !== "locked" && row.accessEndAt !== null) {
    // Access returned (resubscription): clear the retention anchor (#31
    // reads this column; an active account must never carry a stale one).
    await clearAccessEnd(userId, now);
  }
  return kind;
}

/**
 * The care-data gate for reads AND writes (FR-27/FR-33): `full` proceeds;
 * `billing_only` and `locked` return the SPEC envelope error. Composed at
 * the server-function boundary (children/templates/logs/entries fns and
 * the print loader's server function). Cross-owner rules are unchanged —
 * this check runs BEFORE any id is interpreted.
 */
export async function requireCareAccess(
  userId: string,
  now: Date = billingNow(),
): Promise<Envelope<never> | null> {
  const kind = await resolveAccess(userId, now);
  if (kind === "full") {
    return null;
  }
  logEvent("entitlement.denied", { surface: "care", access: kind });
  if (kind === "billing_only") {
    return {
      ok: false,
      error: {
        code: "PAYMENT_REQUIRED",
        message: "A subscription is required to use the care log.",
      },
    };
  }
  return {
    ok: false,
    error: {
      code: "FORBIDDEN",
      message: "This account no longer has subscription access.",
    },
  };
}

/**
 * The account-settings gate (FR-11): settings (export, deletion,
 * sign-out, billing management) stay reachable while the user has login
 * access — through the paid period, during the failed-renewal grace, and
 * for billing-only onboarding. A locked/non-paying account after access
 * ends has NO logged-in settings exception.
 */
export async function requireSettingsAccess(
  userId: string,
  now: Date = billingNow(),
): Promise<Envelope<never> | null> {
  const kind = await resolveAccess(userId, now);
  if (kind === "locked") {
    logEvent("entitlement.denied", { surface: "settings", access: "locked" });
    return {
      ok: false,
      error: {
        code: "FORBIDDEN",
        message: "This account no longer has subscription access.",
      },
    };
  }
  return null;
}

/**
 * Sign-in pre-check (FR-33/AC-10): a locked/non-paying account must be
 * refused BEFORE a session is minted. The answer for an unknown email is
 * "allowed" — the credential check then returns the uniform invalid-
 * credentials response, so no account existence is disclosed either way.
 * Self-host and unknown modes never lock (readiness gates the surface).
 */
export async function signInAllowedForEmail(
  email: string,
  now: Date = billingNow(),
): Promise<boolean> {
  const config = readRuntimeConfig();
  if (!config.mode.known || config.mode.value === "selfhost") {
    return true;
  }
  const userId = await lookupUserIdByEmail(email);
  if (!userId) {
    return true;
  }
  return (await resolveAccess(userId, now)) !== "locked";
}

/**
 * Looks up the auth-owned user id by (normalized) email via direct SQL —
 * the `user` table is library-owned and deliberately not in the Drizzle
 * schema. Returns null for unknown emails.
 */
export async function lookupUserIdByEmail(
  email: string,
): Promise<string | null> {
  const { getDatabasePool } = await import("../db/pool");
  const result = await getDatabasePool().query(
    `SELECT "id" FROM "user" WHERE "email" = $1 LIMIT 1`,
    [email],
  );
  const id = result.rows[0]?.["id"];
  return typeof id === "string" ? id : null;
}

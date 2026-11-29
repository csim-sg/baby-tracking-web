/**
 * Server-start registration of the digital `stripe` dependency check
 * (issue #29; FR-40/FR-43; ARCH-002 readiness matrix; the #24
 * register-checks pattern).
 *
 * Import this module for its side effect from the server handler graphs
 * (readyz, digital-fail-closed, digital-gate-middleware) so a cold-start
 * /readyz answers truthfully. Registration is idempotent by name+modes on
 * the process-wide `globalThis.__toddlebook_digital_dependency_checks__`
 * registry.
 *
 * Matrix consequences (supersedes the #24 wording):
 * - cloud launch-enabled, all vars set → `stripe` is REGISTERED and
 *   evaluated alongside database/auth/smtp; /readyz is 200 only when
 *   every catalog entry is ok. A missing/invalid Stripe variable keeps
 *   cloud /readyz at 503 (named in problems by the runtime config).
 * - self-host: the catalog has no `stripe` entry in that mode — the check
 *   is never evaluated and self-host never reads Stripe (FR-26/AC-12).
 * - cloud launch-disabled: no checks evaluated (unchanged #22 behavior).
 *
 * The check is CONFIG-DERIVED ONLY (the `smtp` precedent): variable
 * presence plus client construction — never a network probe, so provider
 * latency can never turn readiness into a global 503. Values are never
 * included in the detail (FR-40).
 */

import type { DependencyCheck } from "../readiness";
import {
  getRegisteredDependencyChecks,
  registerDigitalDependencyCheck,
} from "../readiness";
import { getStripeClient, stripeConfigured } from "./stripe-client";

async function runStripeCheck(): Promise<{ ok: boolean; detail: string }> {
  if (!stripeConfigured()) {
    return { ok: false, detail: "Stripe settings missing or invalid" };
  }
  try {
    // Construction is offline (no network); it validates the pinned API
    // version configuration and keeps the readiness evaluation honest.
    getStripeClient();
  } catch {
    return { ok: false, detail: "Stripe client failed to initialize" };
  }
  return { ok: true, detail: "Stripe client configured" };
}

export const stripeDependencyCheck: DependencyCheck = {
  name: "stripe",
  modes: ["cloud"],
  run: runStripeCheck,
};

/** True when a check with the same name and the same mode set is present. */
function hasEquivalentCheck(check: DependencyCheck): boolean {
  const expected = [...check.modes].sort().join("|");
  return getRegisteredDependencyChecks().some((existing) => {
    if (existing.name !== check.name) {
      return false;
    }
    return [...existing.modes].sort().join("|") === expected;
  });
}

/**
 * Registers the stripe check unless an equivalent one is present.
 * Exported for tests; the module import below performs the same call at
 * server start.
 */
export function ensureStripeCheckRegistered(): void {
  if (!hasEquivalentCheck(stripeDependencyCheck)) {
    registerDigitalDependencyCheck(stripeDependencyCheck);
  }
}

ensureStripeCheckRegistered();

/**
 * Billing-only clock seam (issue #29 — "Accelerated AC-10 evidence plan",
 * coordinator-approved 2026-11-29; FR-40 no-exit constraint).
 *
 * This is the single billing time source for the six production wall-clock
 * defaults named in the approved plan (entitlement.ts ×4, reconcile.ts ×1,
 * handlers/stripe-webhook.ts ×1). Pure helpers (access-mapping.ts) and
 * every explicit `now` parameter stay untouched. The seam NEVER reads
 * Stripe timestamps: the grace anchor remains `payment_failed_at`, written
 * from this clock only.
 *
 * Contract (fail closed, never throws, never exits, never logs values):
 * - Default: `billingNow()` returns the real wall clock (`new Date()`).
 * - A frozen pinned instant is returned ONLY when ALL four conditions
 *   hold at process start:
 *     1. `BILLING_CLOCK_TEST_MODE` is exactly `isolated`;
 *     2. `BILLING_CLOCK_TEST_NOW` is a strict ISO-8601 UTC instant with
 *        milliseconds (`YYYY-MM-DDTHH:mm:ss.sssZ`) — no offsets, no
 *        loose parsing, no calendar-invalid rollover values;
 *     3. `|pin − real now| ≤ 30 days`;
 *     4. `STRIPE_SECRET_KEY` starts with a test-only prefix
 *        (`sk_test_`/`rk_test_`, never a live key) AND `APP_URL` is
 *        exactly `https://staging.toddlebook.com`.
 * - Any absent, partial, malformed, out-of-bound, live-key or wrong-URL
 *   configuration → unconditional wall clock. There is no partial
 *   activation and no way for request data (headers/cookies/query) to
 *   influence this module.
 *
 * Active semantics: the pin is FROZEN — every call returns the same
 * instant, so AC-10 boundary samples (grace −1 ms / exactly 7 d / +1 h)
 * are exact instead of drift-dependent, and the anchor and the evaluation
 * read the same clock domain.
 *
 * Production disallowance (defense in depth):
 * - Production sets none of the test variables; a live Stripe key or any
 *   other `APP_URL` forces the wall clock even if an operator sets them.
 * - `tests/unit/billing-clock-guard.test.ts` (runs in the CI `unit` job)
 *   fails if the test variables ever appear in `Dockerfile`,
 *   `compose*.y*ml`, `.sops.yaml` or `.github/**`, and fails if this
 *   module is imported outside `src/server/billing/**` (allowed: the
 *   six call sites above).
 * - The state is resolved once per process on the `globalThis` anchor
 *   (repo pattern for shared server modules that can be emitted into
 *   more than one server graph) and writes at most one boot event stating
 *   active/inactive (`billing_clock.pinned` / `billing_clock.wall_clock`,
 *   issue #33) — never the pin, a variable value or any other
 *   user-controlled content.
 */

import { logEvent } from "../observability/logger";

/** Strict ISO-8601 UTC instant with milliseconds, `Z` zone only. */
const ISO_UTC_MS_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Approved bound: the pin may sit at most 30 days from real time. */
const MAX_PIN_OFFSET_MS = 30 * 24 * 60 * 60 * 1000;

/** Stripe secret-key prefixes that are provably test-only. */
const TEST_STRIPE_KEY_PREFIXES = ["sk_test_", "rk_test_"] as const;

/** The exact staging URL the pin is allowed on. */
const ALLOWED_APP_URL = "https://staging.toddlebook.com";

/** The exact test-mode value that activates the seam. */
const TEST_MODE_VALUE = "isolated";

type BillingClockState =
  | { active: true; pinnedMs: number }
  | { active: false };

type GlobalWithBillingClock = typeof globalThis & {
  /** One resolved clock state per process (see module doc). */
  __toddlebook_billing_clock__?: BillingClockState;
};

/**
 * Parses `YYYY-MM-DDTHH:mm:ss.sssZ` strictly. Returns the epoch
 * milliseconds, or null for anything else — including values a lenient
 * parser would accept (offset zones, missing milliseconds, space
 * separators) and calendar-invalid strings a lenient parser would roll
 * over (2026-02-30, month 13, hour 24): the parsed instant must
 * re-serialize to exactly the input.
 */
function parseBoundedUtcInstant(raw: string): number | null {
  if (!ISO_UTC_MS_PATTERN.test(raw)) {
    return null;
  }
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) {
    return null;
  }
  if (new Date(ms).toISOString() !== raw) {
    return null;
  }
  return ms;
}

/**
 * Resolves the clock state from the environment and real time. Every
 * non-conforming condition fails closed to the wall clock; an unexpected
 * error is caught by the caller and treated the same way.
 */
function resolveBillingClockState(
  env: Record<string, string | undefined>,
  realNowMs: number,
): BillingClockState {
  if (env.BILLING_CLOCK_TEST_MODE !== TEST_MODE_VALUE) {
    return { active: false };
  }
  const rawPin = env.BILLING_CLOCK_TEST_NOW;
  if (rawPin === undefined) {
    return { active: false };
  }
  const pinnedMs = parseBoundedUtcInstant(rawPin);
  if (pinnedMs === null) {
    return { active: false };
  }
  if (Math.abs(pinnedMs - realNowMs) > MAX_PIN_OFFSET_MS) {
    return { active: false };
  }
  const stripeKey = env.STRIPE_SECRET_KEY ?? "";
  const keyIsTestOnly = TEST_STRIPE_KEY_PREFIXES.some((prefix) =>
    stripeKey.startsWith(prefix),
  );
  if (!keyIsTestOnly) {
    return { active: false };
  }
  if (env.APP_URL !== ALLOWED_APP_URL) {
    return { active: false };
  }
  return { active: true, pinnedMs };
}

const clockStore = globalThis as GlobalWithBillingClock;

if (clockStore.__toddlebook_billing_clock__ === undefined) {
  let state: BillingClockState = { active: false };
  try {
    state = resolveBillingClockState(
      process.env as Record<string, string | undefined>,
      Date.now(),
    );
  } catch {
    // Fail closed: any unexpected resolution error keeps the wall clock.
    state = { active: false };
  }
  clockStore.__toddlebook_billing_clock__ = state;
  // At most one boot event, stating active/inactive only — never the pin,
  // a secret or any other variable value. (Issue #33: it is a structured
  // record like every other line; the event name is the whole message.)
  logEvent(state.active ? "billing_clock.pinned" : "billing_clock.wall_clock", {});
}

/**
 * The billing time source for the six approved production defaults:
 * the frozen pinned instant when the four-condition test pin is active,
 * otherwise the real wall clock. Returns a fresh `Date` each call so a
 * caller can never mutate shared state.
 */
export function billingNow(): Date {
  const state = clockStore.__toddlebook_billing_clock__;
  return state !== undefined && state.active
    ? new Date(state.pinnedMs)
    : new Date();
}

/**
 * `/app/settings` marketing-data consent server functions (SPEC-003 S3,
 * issue #53; FR-12/FR-16; ADR-003 §1/§2/§8; S4 suggestion selection added
 * by issue #61, FR-13a).
 *
 * Contract (ADR-003 acceptance condition 2, binding):
 * - While `MARKETING_ENABLED` is absent/false, `getMarketingSettings`
 *   returns `{ enabled: false }` WITHOUT reading the session or any table,
 *   and `grantMarketingConsent` returns a non-committal no-op WITHOUT any
 *   write. No consent row is written outside the test harness, and the
 *   settings section is not rendered (the route renders the section only
 *   for `enabled: true`). S4: no suggestion selection and no care-data
 *   read happen while the flag is off.
 * - The grant is affirmative, purpose-specific (`marketing_data`), recorded
 *   under the ACTIVE code-constant text version, source `account_settings`.
 *   Re-granting appends another event (append-only audit).
 * - Withdrawal goes through the login-free token flow: for a granted
 *   account the view mints a single-use withdrawal token (pure crypto —
 *   the GET view never mutates anything). The jti is only recorded when the
 *   withdrawal POST is actually applied.
 * - S4: for a granted account the view also resolves the at-most-one
 *   allowlisted suggestion ON DEMAND (selection.ts) — account-level,
 *   generic category/sample only, nothing persisted, fail closed on every
 *   unknown. Eligibility relies on the `/app` layout gate (session +
 *   locked-state; #29 revokes locked sessions), the flag and the CURRENT
 *   consent version; this module imports no billing (ADR-003 §8).
 * - The store fails closed: missing tables or a database error surface as
 *   `unavailable` ("no consent"), never as a consent state, and never
 *   affect the rest of `/app` (acceptance condition 1).
 * - Rate-limited via the existing PostgreSQL-backed limiter, per IP and per
 *   account, with marketing-owned budgets and response shape.
 *
 * No token, email, user id or care datum is logged anywhere here.
 */

import { createServerFn } from "@tanstack/react-start";

import { guardMutation, withErrorBoundaryOr } from "../auth/guard";
import { getAuthInstance } from "../auth/instance";
import { liveRequestHeaders } from "../auth/origin";
import { clientIpForRateLimit } from "../auth/guard";
import { consumeRateLimit } from "../auth/rate-limit";
import { getDatabasePool } from "../db/pool";
import {
  consentStateForUser,
  recordConsentEvent,
  type ConsentState,
} from "./consent";
import {
  MARKETING_CONSENT_TEXT,
  MARKETING_CONSENT_TEXT_VERSION,
} from "./consent-text";
import { marketingEnabled } from "./flags";
import { marketingRateLimitedResponse } from "./http-responses";
import { selectSuggestionForAccount } from "./selection";
import { toSuggestionPayload, type Suggestion } from "./rules";
import { authSecret, createWithdrawalToken } from "./tokens";

/** The one purpose S3 stores consent for (marketing_email is a later,
 * separately approved slice; the event table already admits it). */
const SETTINGS_PURPOSE = "marketing_data" as const;

/** Account-settings grant budgets (per IP and per account, independent). */
const GRANT_RATE_LIMITS = {
  ip: { limit: 20, windowSeconds: 60 * 10 },
  account: { limit: 10, windowSeconds: 60 * 10 },
} as const;

const GRANT_RATE_LIMIT_SCOPE = "marketing-consent";

export type MarketingSettingsView =
  | { enabled: false }
  | {
      enabled: true;
      state: ConsentState["kind"];
      textVersion: string;
      consentText: string;
      /** Present only when state is `granted` — the login-free link. */
      withdrawToken?: string;
      /**
       * S4 (issue #61): present only when state is `granted` — the
       * at-most-one allowlisted suggestion payload: EXACTLY generic
       * `{category, sample}` (ADR-003 §5/§6) — or null when no rule
       * matched or selection failed closed. The internal matched-rule
       * id never crosses this boundary; the flag-off path never
       * reaches selection at all.
       */
      suggestion?: Suggestion | null;
    };

/** Session view reused from the auth functions' shape. */
type SessionUser = { id: string; email: string; emailVerified: boolean };

/**
 * Server-side session read (same mechanism as src/server/auth/fns.ts
 * `readSession`). Returns null on any failure — callers fail closed.
 */
async function readSession(): Promise<SessionUser | null> {
  try {
    const session = await getAuthInstance().api.getSession({
      headers: liveRequestHeaders() ?? new Headers(),
    });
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

/** The `enabled: true` arm of the view (what the settings section renders). */
type EnabledSettingsView = Extract<MarketingSettingsView, { enabled: true }>;

/** The view for an account whose consent state could not be read. */
function unavailableSettingsView(): EnabledSettingsView {
  return {
    enabled: true,
    state: "unavailable",
    textVersion: MARKETING_CONSENT_TEXT_VERSION,
    consentText: MARKETING_CONSENT_TEXT,
  };
}

// Issue #34: both handlers run inside the server-function error boundary.
// They already fail closed on a store error; the boundary covers what is
// left (a defect, a failed pool) so the raw error never reaches the client
// or the console, and answers with the same fail-closed values.
export const getMarketingSettings = createServerFn({ method: "GET" }).handler(
  withErrorBoundaryOr(
    async (): Promise<MarketingSettingsView> => {
      // Inert before activation: flag off → no session read, no query, no
      // disclosure (ADR-003 acceptance condition 2).
      if (!marketingEnabled()) {
        return { enabled: false };
      }
      const secret = authSecret();
      const session = await readSession();
      if (!secret || !session) {
        return unavailableSettingsView();
      }
      const state = await consentStateForUser(
        getDatabasePool(),
        session.id,
        SETTINGS_PURPOSE,
        MARKETING_CONSENT_TEXT_VERSION,
      );
      if (state.kind !== "granted") {
        return {
          ...unavailableSettingsView(),
          state: state.kind,
        };
      }
      // Mint a fresh single-use withdrawal token for the login-free flow.
      // Pure crypto — the GET view performs no write (GET never mutates).
      const { token } = createWithdrawalToken({
        secret,
        userId: session.id,
        purpose: SETTINGS_PURPOSE,
      });
      // S4 selection (issue #61): fail-closed, on-demand, at most one
      // generic suggestion. The INTERNAL match (which carries the matched
      // rule id) is mapped through `toSuggestionPayload` so the client
      // payload is exactly `{category, sample}` (ADR-003 §5/§6; FR-13a's
      // rule match is a boolean signal, not a client field). No signal or
      // profile is persisted; the flag-off path above never reaches this
      // call.
      const match = await selectSuggestionForAccount({
        userId: session.id,
      });
      return {
        enabled: true,
        state: "granted",
        textVersion: MARKETING_CONSENT_TEXT_VERSION,
        consentText: MARKETING_CONSENT_TEXT,
        withdrawToken: token,
        suggestion: match ? toSuggestionPayload(match) : null,
      };
    },
    unavailableSettingsView,
  ),
);

export type GrantResult =
  | { ok: true; data: { applied: boolean } }
  | {
      ok: false;
      error: { code: "UNAUTHENTICATED" | "INTERNAL"; message: string };
    };

/** Fail closed: nothing recorded → the generic retryable error. */
function grantFailedResult(): GrantResult {
  return {
    ok: false,
    error: {
      code: "INTERNAL",
      message: "Could not save your choice. Try again.",
    },
  };
}

export const grantMarketingConsent = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { acknowledge?: boolean })
  .handler(
    withErrorBoundaryOr(async (): Promise<GrantResult> => {
      // Readiness → same-origin → body bound (the standard mutation guard).
      await guardMutation("app");
      // Inert before activation: non-committal no-op, no write, no session
      // error (the section is not even rendered while disabled).
      if (!marketingEnabled()) {
        return { ok: true, data: { applied: false } };
      }
      const session = await readSession();
      if (!session) {
        return {
          ok: false,
          error: { code: "UNAUTHENTICATED", message: "Sign in to continue." },
        };
      }
      const pool = getDatabasePool();
      const perIp = await consumeRateLimit(
        pool,
        GRANT_RATE_LIMIT_SCOPE,
        `ip:${clientIpForRateLimit()}`,
        GRANT_RATE_LIMITS.ip.limit,
        GRANT_RATE_LIMITS.ip.windowSeconds,
      );
      if (!perIp.allowed) {
        throw marketingRateLimitedResponse(perIp.retryAfterSeconds);
      }
      const perAccount = await consumeRateLimit(
        pool,
        GRANT_RATE_LIMIT_SCOPE,
        `account:${session.id}`,
        GRANT_RATE_LIMITS.account.limit,
        GRANT_RATE_LIMITS.account.windowSeconds,
      );
      if (!perAccount.allowed) {
        throw marketingRateLimitedResponse(perAccount.retryAfterSeconds);
      }
      try {
        await recordConsentEvent(pool, {
          userId: session.id,
          purpose: SETTINGS_PURPOSE,
          action: "granted",
          textVersion: MARKETING_CONSENT_TEXT_VERSION,
          source: "account_settings",
        });
        return { ok: true, data: { applied: true } };
      } catch {
        // Fail closed: no consent recorded → generic retryable error.
        return grantFailedResult();
      }
    }, grantFailedResult),
  );

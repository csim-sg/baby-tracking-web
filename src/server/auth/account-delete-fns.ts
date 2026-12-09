/**
 * Account-deletion server functions (issue #31; SPEC §Server operations
 * `account.delete`; FR-10/FR-11/FR-37; AC-12/AC-14; ADR-002 §1/§5).
 *
 * Every runtime export here is a `createServerFn` so TanStack Start's client
 * transform stubs the entire module cleanly without leaking server imports
 * into the browser bundle.
 *
 * Composition order (ARCH-002):
 *   readiness gate (+ same-origin + 64 KB body bound for mutation)
 *   -> session -> email verification -> settings entitlement (`requireSettingsAccess`)
 *   -> PostgreSQL rate limit -> strict input validation (reject unknown fields)
 *   -> recent re-auth -> cloud-only Stripe cancel -> local atomic hard-delete
 *   -> clear session cookies.
 *
 * Locked/non-paying accounts after access end are DENIED here (no settings
 * exception — FR-11/OD-01). Billing-only onboarding accounts (never
 * subscribed / `incomplete`) ARE allowed to delete their account (FR-11).
 * Self-host accounts delete without reading or importing Stripe (FR-26/AC-12).
 */

import { createServerFn } from "@tanstack/react-start";
import { getRequest, setResponseHeader } from "@tanstack/react-start/server";
import { appendAnalyticsConsentCookie } from "../analytics-consent";
import { requireSettingsAccess } from "../billing/entitlement";
import { getDatabasePool } from "../db/pool";
import {
  forbiddenError,
  unauthenticatedError,
  type Envelope,
} from "../envelope";
import { readRuntimeConfig } from "../runtime-config";
import {
  deleteOwnedAccount,
  isSessionRecentlyAuthenticated,
  parseAccountDeleteInput,
} from "./account-delete";
import {
  emailVerificationCurrentlyRequired,
  enforceRateLimits,
  guardMutation,
  throwUnlessSurfaceReady,
  withErrorBoundary,
  withErrorBoundaryOr,
} from "./guard";
import { appUrlIsHttps, getAuthInstance } from "./instance";

export type AccountDeleteContext = {
  /** True when the current session was authenticated within the last 15 minutes. */
  recentlyAuthenticated: boolean;
  /** Deployment mode derived boolean for honest FR-37 backup disclosure. */
  isSelfHost: boolean;
  /** True only in cloud mode when a non-terminal Stripe subscription will be cancelled. */
  hasNonTerminalSubscription: boolean;
};

function requestHeaders(): Headers {
  const request = getRequest();
  return new Headers(request?.headers ?? {});
}

async function clearAuthSessionCookies(): Promise<void> {
  const auth = getAuthInstance();
  const ctx = await auth.$context;
  const secure = appUrlIsHttps() ? "; Secure" : "";
  const cookieNames = new Set<string>([
    ctx.authCookies.sessionToken.name,
    ctx.authCookies.sessionData.name,
    ctx.authCookies.dontRememberToken.name,
  ]);
  for (const name of cookieNames) {
    setResponseHeader(
      "Set-Cookie",
      `${name}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secure}`,
    );
  }
}

/**
 * Returns derived booleans for the `/app/settings` account-deletion section
 * (never exposes env values, Stripe IDs, or secrets). Every refusal is the
 * same `null` — the section is then not rendered — and so is a dependency
 * that fails while the context is resolved (issue #34: the section never
 * renders on a half-read context, and the raw error never escapes).
 */
export const getAccountDeleteContextFn = createServerFn({
  method: "GET",
}).handler(
  withErrorBoundaryOr(
    async (): Promise<AccountDeleteContext | null> => {
      await throwUnlessSurfaceReady("app");
      const auth = getAuthInstance();
      let session: Awaited<ReturnType<typeof auth.api.getSession>>;
      try {
        session = await auth.api.getSession({ headers: requestHeaders() });
      } catch {
        return null;
      }
      if (!session?.user) {
        return null;
      }
      if (emailVerificationCurrentlyRequired() && !session.user.emailVerified) {
        return null;
      }
      const denial = await requireSettingsAccess(session.user.id);
      if (denial) {
        return null;
      }

      const runtime = readRuntimeConfig();
      const isSelfHost =
        runtime.mode.known && runtime.mode.value === "selfhost";
      let hasNonTerminalSubscription = false;

      if (runtime.mode.known && runtime.mode.value === "cloud") {
        const { isNonTerminalSubscriptionStatus } =
          await import("../billing/cancel-subscription");
        const rows = await getDatabasePool().query<{
          status: string;
          stripe_subscription_id: string | null;
        }>(
          `SELECT "status", "stripe_subscription_id" FROM "subscription" WHERE "user_id" = $1 LIMIT 1`,
          [session.user.id],
        );
        const row = rows.rows[0];
        if (row && row.stripe_subscription_id !== null) {
          hasNonTerminalSubscription = isNonTerminalSubscriptionStatus(
            row.status,
          );
        }
      }

      return {
        recentlyAuthenticated: isSessionRecentlyAuthenticated(
          new Date(session.session.createdAt),
        ),
        isSelfHost,
        hasNonTerminalSubscription,
      };
    },
    () => null,
  ),
);

/**
 * `account.delete`: re-authenticated immediate account deletion (FR-10/FR-11).
 * Cancels any non-terminal cloud Stripe subscription first, then hard-deletes
 * all owner rows and sessions in one transaction and clears session cookies.
 */
export const deleteAccountFn = createServerFn({ method: "POST" })
  .validator((d: unknown) => d)
  .handler(
    withErrorBoundary(
      async ({ data }): Promise<Envelope<{ deleted: true }>> => {
        await guardMutation("app");

        const auth = getAuthInstance();
        let session: Awaited<ReturnType<typeof auth.api.getSession>>;
        try {
          session = await auth.api.getSession({ headers: requestHeaders() });
        } catch {
          return unauthenticatedError();
        }
        if (!session?.user) {
          return unauthenticatedError();
        }
        if (
          emailVerificationCurrentlyRequired() &&
          !session.user.emailVerified
        ) {
          return forbiddenError(
            "Please verify your email before managing your account.",
          );
        }

        // FR-11: settings (including deletion) remain reachable for `full` and
        // `billing_only` accounts; locked/non-paying accounts have NO exception.
        const denial = await requireSettingsAccess(session.user.id);
        if (denial) {
          return denial;
        }

        await enforceRateLimits("account-delete", session.user.email);

        const parsed = parseAccountDeleteInput(data);
        if (!parsed.ok) {
          return parsed.error;
        }

        const result = await deleteOwnedAccount({
          userId: session.user.id,
          sessionCreatedAt: new Date(session.session.createdAt),
          confirm: parsed.value.confirm,
          password: parsed.value.password,
        });

        if (result.ok) {
          await clearAuthSessionCookies();
          appendAnalyticsConsentCookie(false);
        }
        return result;
      },
    ),
  );

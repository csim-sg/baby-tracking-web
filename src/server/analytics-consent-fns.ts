/**
 * Account-settings analytics consent (issue #63).
 *
 * Cloud only. Self-host returns `{ enabled: false }` without a session or
 * table read, and the settings section is not rendered. Grant and
 * withdrawal are optional: a store failure is a retryable error on this
 * control and does not affect password, export, deletion, or sign-out.
 */
import { createServerFn } from "@tanstack/react-start";

import { payloadRejection } from "../domain/care-values";
import {
  internalError,
  unauthenticatedError,
  validationError,
  type Envelope,
} from "./envelope";
import {
  rememberAnalyticsConsentForUser,
  readAnalyticsConsent,
  analyticsConsentStorageEnabled,
} from "./analytics-consent";
import { getAuthInstance } from "./auth/instance";
import { liveRequestHeaders } from "./auth/origin";
import { type RateLimitedAction } from "./auth/rate-limit";
import {
  enforceRateLimits,
  guardMutation,
  withErrorBoundary,
  withErrorBoundaryOr,
} from "./auth/guard";
import { getDatabasePool } from "./db/pool";

export type AnalyticsConsentView =
  | { enabled: false }
  | { enabled: true; granted: boolean; unavailable: boolean };

const DISABLED: AnalyticsConsentView = { enabled: false };

type SessionUser = { id: string; email: string };

async function readSession(): Promise<SessionUser | null> {
  try {
    const session = await getAuthInstance().api.getSession({
      headers: liveRequestHeaders() ?? new Headers(),
    });
    if (!session?.user) {
      return null;
    }
    return { id: session.user.id, email: session.user.email };
  } catch {
    return null;
  }
}

export const getAnalyticsConsent = createServerFn({ method: "GET" }).handler(
  withErrorBoundaryOr(
    async (): Promise<AnalyticsConsentView> => {
      if (!analyticsConsentStorageEnabled()) {
        return DISABLED;
      }
      const session = await readSession();
      if (!session) {
        return DISABLED;
      }
      const state = await readAnalyticsConsent(getDatabasePool(), session.id);
      if (state === "unavailable") {
        return { enabled: true, granted: false, unavailable: true };
      }
      return {
        enabled: true,
        granted: state === "granted",
        unavailable: false,
      };
    },
    () => DISABLED,
  ),
);

export type SetAnalyticsConsentResult = Envelope<{ granted: boolean }>;

const ANALYTICS_CONSENT_ACTION: RateLimitedAction = "analytics-consent";

export const setAnalyticsConsent = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { granted?: boolean })
  .handler(
    withErrorBoundary(async ({ data }): Promise<SetAnalyticsConsentResult> => {
      await guardMutation("app");
      const rejection = payloadRejection(data, ["granted"]);
      if (rejection) {
        return validationError({ [rejection.field]: rejection.problem });
      }
      if (typeof data.granted !== "boolean") {
        return validationError({
          granted: "Choose whether analytics is allowed.",
        });
      }
      if (!analyticsConsentStorageEnabled()) {
        return { ok: true, data: { granted: false } };
      }
      const session = await readSession();
      if (!session) {
        return unauthenticatedError("Sign in to continue.");
      }
      await enforceRateLimits(ANALYTICS_CONSENT_ACTION, session.email);
      const saved = await rememberAnalyticsConsentForUser(
        session.id,
        data.granted,
      );
      if (saved !== "saved") {
        return internalError("Could not save your choice. Try again.");
      }
      return { ok: true, data: { granted: data.granted } };
    }),
  );

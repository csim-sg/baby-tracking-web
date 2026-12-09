/**
 * Auth server functions (issue #24; FR-05–FR-08; ADR-002 §1; SPEC §Server
 * operations error envelope).
 *
 * TanStack Start server functions are the ONLY auth transport (T1 F4: the
 * library HTTP router cannot be mounted on this stack; `/api/auth/**` stays
 * nitro-gated). Every function here:
 * - GET: readiness gate only (no mutation, no origin requirement);
 * - POST (mutation): `guardMutation()` — readiness → same-origin → body
 *   bound — then the action's per-IP and per-email/action rate limits, then
 *   the Better Auth API call with `returnHeaders: true` so its Set-Cookie
 *   values reach the browser via `applyAuthSetCookies` (spike F1).
 *
 * Error contract: expected outcomes are RETURNED as the SPEC error envelope
 * (`{ ok: false, error: { code, message, fields? } }`); only guards throw
 * `Response`s (fail-closed 503/404, 403 origin, 429 rate limit) because the
 * router/SSR layer must send those statuses verbatim.
 *
 * Typed errors (issue #34): this module keeps NO private copy of the
 * envelope — the types, codes and builders come from src/server/envelope.ts
 * (the one code→status table), every envelope-returning handler runs inside
 * `withErrorBoundary` (an unexpected exception becomes the typed INTERNAL /
 * DEPENDENCY_UNAVAILABLE envelope — never the raw error), and every handler
 * that reads a payload property first gates it with `payloadRejection` (a
 * null/array/primitive/unknown-key payload from a direct RPC call answers
 * VALIDATION instead of throwing).
 *
 * Non-disclosure rules (FR-05/AC): duplicate email answers with the SAME
 * generic response shape for every signup in the current mode — the
 * verification-mode shape is the library's own generic duplicate response
 * (F7), and the no-verification shape is identical for new and existing
 * accounts. No email addresses or tokens are logged anywhere.
 *
 * Observability (issue #33; SPEC §Observability "Logs"): the structured
 * events emitted here carry a REASON CODE, never an input value — a
 * failed sign-in logs `auth.signin_failed` with `reason`, a completed reset
 * logs `auth.reset_completed`, a locked account refused anywhere logs
 * `entitlement.denied` with the boundary it hit. `auth.signup` and
 * `auth.verification_sent` are emitted by the runtime instance
 * (./instance.ts), where the account is actually created / the mail
 * actually sent.
 */

import { createServerFn } from "@tanstack/react-start";
import { getRequest, setResponseHeader } from "@tanstack/react-start/server";
import {
  forbiddenError as forbiddenResult,
  internalError,
  unauthenticatedError,
  validationError as validationResult,
  type Envelope,
} from "../envelope";
import { payloadRejection } from "../../domain/care-values";
import {
  applyAuthSetCookies,
  dependencyFailedSurfaceResponse,
  emailVerificationCurrentlyRequired,
  enforceRateLimits,
  guardMutation,
  setDocumentSecurityHeaders,
  withErrorBoundary,
  withErrorBoundaryOr,
} from "./guard";
import { classifyAuthFailure } from "./auth-failure";
import { appUrl, getAuthInstance } from "./instance";
import { logEvent } from "../observability/logger";
import { changePasswordAndRevokeAll } from "./password-change";
import { normalizeEmail, looksLikeEmail } from "./email";
import { readRuntimeConfig } from "../runtime-config";
import {
  rememberAnalyticsConsentForUser,
  syncAnalyticsConsentCookieForUser,
  appendAnalyticsConsentCookie,
} from "../analytics-consent";
import {
  runSignupAnalyticsContext,
  signupAnalyticsCreatedUserId,
} from "../analytics-consent-signup";

export type SessionView = {
  user: { id: string; email: string; emailVerified: boolean };
  session: { expiresAt: string };
} | null;

/** VALIDATION with the standard form message (the shared builder). */
function validationError(fields: Record<string, string>): Envelope<never> {
  return validationResult(fields);
}

/** INTERNAL with the generic retry message. */
function genericError(): Envelope<never> {
  return internalError();
}

/**
 * Issue #34: gates a validator-cast payload before any property access. A
 * direct RPC call can deliver null, an array, a primitive or an unknown
 * key; each answers VALIDATION (TR-12) instead of a TypeError.
 */
function payloadGate(
  data: unknown,
  allowed: readonly string[],
): Envelope<never> | null {
  const rejection = payloadRejection(data, allowed);
  return rejection
    ? validationError({ [rejection.field]: rejection.problem })
    : null;
}

/**
 * Maps a Better Auth APIError to a non-distinguishing envelope through the
 * ONE classification the log reason code uses too (./auth-failure.ts).
 */
function authErrorEnvelope(
  statusName: string | undefined,
  fallback: string,
): Envelope<never> {
  switch (classifyAuthFailure(statusName)) {
    case "invalid_credentials":
      return unauthenticatedError("Invalid email or password.");
    case "email_not_verified":
      return forbiddenResult("Please verify your email before signing in.");
    case "error":
      return internalError(fallback);
  }
}

function requestHeaders(): Headers {
  const request = getRequest();
  return new Headers(request?.headers ?? {});
}

function userIdFromAuthOutcome(outcome: unknown): string | null {
  if (!outcome || typeof outcome !== "object") {
    return null;
  }
  const record = outcome as {
    response?: { user?: { id?: unknown } };
    user?: { id?: unknown };
  };
  const id = record.response?.user?.id ?? record.user?.id;
  return typeof id === "string" && id.length > 0 && id.length <= 256
    ? id
    : null;
}

async function syncAnalyticsCookieForOutcome(outcome: unknown): Promise<void> {
  const userId = userIdFromAuthOutcome(outcome);
  if (!userId) {
    return;
  }
  try {
    await syncAnalyticsConsentCookieForUser(userId);
  } catch {
    appendAnalyticsConsentCookie(false);
  }
}

/** Applies Set-Cookie values whether the endpoint returned headers or a Response. */
function cookiesFromOutcome(outcome: unknown): void {
  if (outcome instanceof Response) {
    for (const cookie of outcome.headers.getSetCookie()) {
      setResponseHeader("Set-Cookie", cookie);
    }
    return;
  }
  const headers = (outcome as { headers?: Headers }).headers;
  if (headers instanceof Headers) {
    applyAuthSetCookies(headers);
  }
}

async function readSession(): Promise<SessionView> {
  const auth = getAuthInstance();
  try {
    const session = await auth.api.getSession({ headers: requestHeaders() });
    if (!session?.user) {
      return null;
    }
    return {
      user: {
        id: session.user.id,
        email: session.user.email,
        emailVerified: session.user.emailVerified,
      },
      session: { expiresAt: session.session.expiresAt.toISOString() },
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// GET functions (readiness gate; no mutation)
// ---------------------------------------------------------------------------

/** The current session view, or null. Server-side only (DB-backed). */
export const getSession = createServerFn({ method: "GET" }).handler(
  withErrorBoundaryOr(
    async (): Promise<SessionView> => readSession(),
    () => null,
  ),
);

/** Derived auth capabilities for pages (booleans only — never env values). */
export type AuthFlags = {
  verificationRequired: boolean;
  /** Cloud only. Self-host and an unknown mode never offer the checkbox. */
  analyticsOptInAvailable: boolean;
};

function analyticsOptInAvailable(): boolean {
  const config = readRuntimeConfig();
  return config.mode.known && config.mode.value === "cloud";
}

export const getAuthFlags = createServerFn({ method: "GET" }).handler(
  withErrorBoundaryOr(
    async (): Promise<AuthFlags> => ({
      verificationRequired: emailVerificationCurrentlyRequired(),
      analyticsOptInAvailable: analyticsOptInAvailable(),
    }),
    // Fail closed: the stricter answer if the flag itself cannot be read.
    () => ({ verificationRequired: true, analyticsOptInAvailable: false }),
  ),
);

/**
 * The /app gate data: session + entitlement + capabilities in one server
 * round trip. Returns the gate payload when the surface is unavailable;
 * the route's beforeLoad throws it as a verbatim Response. Since #29 a
 * locked/non-paying cloud account is refused here (no data surface —
 * FR-11/FR-27/FR-33; OD-01): no read-only experience exists.
 */
export type AppGate =
  | { kind: "unauthenticated" }
  | { kind: "unverified"; email: string }
  | { kind: "locked" }
  | {
      kind: "ok";
      session: NonNullable<SessionView>;
      verificationRequired: boolean;
      /** Derived boolean (FR-26): true only in cloud mode; self-host has no billing UI. */
      billingEnabled: boolean;
    };

export const getAppGate = createServerFn({ method: "GET" }).handler(
  withErrorBoundaryOr(
    async (): Promise<AppGate> => {
      // Readiness/launch gating happens in the nitro digital gate; this
      // function resolves the SESSION boundary only.
      setDocumentSecurityHeaders("app");
      const session = await readSession();
      if (!session) {
        return { kind: "unauthenticated" };
      }
      const verificationRequired = emailVerificationCurrentlyRequired();
      if (verificationRequired && !session.user.emailVerified) {
        return { kind: "unverified", email: session.user.email };
      }
      // Entitlement at the boundary (FR-27/FR-33): a locked/non-paying
      // account is refused any data surface — including through an existing
      // session captured before the transition (defense in depth; the
      // transition itself already revoked the session rows server-side).
      const { resolveAccess } = await import("../billing/entitlement");
      if ((await resolveAccess(session.user.id)) === "locked") {
        logEvent("entitlement.denied", { surface: "app", access: "locked" });
        return { kind: "locked" };
      }
      const config = readRuntimeConfig();
      const billingEnabled = config.mode.known && config.mode.value === "cloud";
      return { kind: "ok", session, verificationRequired, billingEnabled };
    },
    // A dependency that fails while the gate is being resolved (the mirror
    // read, a session lookup) fails closed exactly as an unready surface
    // does: the gate's own 503, never a half-decided gate and never the
    // raw error (issue #34).
    async () => {
      throw await dependencyFailedSurfaceResponse("app");
    },
  ),
);

// ---------------------------------------------------------------------------
// POST functions (mutations: guard → rate limit → auth API)
// ---------------------------------------------------------------------------

function normalizeInputEmail(raw: unknown): string {
  return typeof raw === "string" ? normalizeEmail(raw) : "";
}

export type SignUpResult = Envelope<{
  /** Response shape depends only on the mode, never on account existence. */
  message: string;
}>;

/**
 * Sign-up (FR-05). Email trimmed + lowercased at this boundary (F9);
 * password 12–128 enforced by the library. The generic response shape is
 * uniform per mode (non-disclosure, F7/C08).
 */
export const signUp = createServerFn({ method: "POST" })
  .validator(
    (d: unknown) =>
      d as { email?: string; password?: string; analyticsOptIn?: boolean },
  )
  .handler(
    withErrorBoundary(async ({ data }): Promise<SignUpResult> => {
      await guardMutation();
      const gate = payloadGate(data, ["email", "password", "analyticsOptIn"]);
      if (gate) {
        return gate;
      }
      const email = normalizeInputEmail(data.email);
      const password = typeof data.password === "string" ? data.password : "";
      const fields: Record<string, string> = {};
      if (!looksLikeEmail(email)) {
        fields.email = "Enter a valid email address.";
      }
      if (password.length < 12 || password.length > 128) {
        fields.password = "Password must be 12–128 characters.";
      }
      if (Object.keys(fields).length > 0) {
        return validationError(fields);
      }
      await enforceRateLimits("sign-up", email);

      const auth = getAuthInstance();
      const optedIn = analyticsOptInAvailable() && data.analyticsOptIn === true;
      try {
        let outcome: unknown;
        await runSignupAnalyticsContext(optedIn, async () => {
          outcome = await auth.api.signUpEmail({
            body: { email, password, name: "" },
            headers: requestHeaders(),
            returnHeaders: true,
          });
          cookiesFromOutcome(outcome);
          // The create hook is the precise "a new row exists" signal. If
          // that mark is empty, fall back to the response user id. A real
          // create returns the new row. A verification-mode duplicate
          // returns a synthetic id that is not in `user`; the consent
          // insert's foreign key rejects it, so the existing account is
          // left unchanged. A store failure must not fail account creation
          // or change the generic response — analytics simply stays off.
          const createdUserId =
            signupAnalyticsCreatedUserId() ??
            (optedIn ? userIdFromAuthOutcome(outcome) : null);
          if (createdUserId) {
            await rememberAnalyticsConsentForUser(createdUserId, true).catch(
              () => undefined,
            );
          }
        });
        const verificationRequired = emailVerificationCurrentlyRequired();
        return {
          ok: true,
          data: {
            message: verificationRequired
              ? "Check your inbox to verify your email, then sign in."
              : "Your account is ready — sign in to continue.",
          },
        };
      } catch (error) {
        const e = error as {
          status?: string | number;
          code?: string;
          body?: { code?: string };
        };
        // F7: with verification required, duplicates already return a generic
        // ok response; any USER_ALREADY_EXISTS arriving here (no-verification
        // mode) maps to the SAME generic shape a new account gets. The
        // library's own message names the existence — never surfaced.
        const code = e.code ?? e.body?.code ?? "";
        if (code.includes("USER_ALREADY_EXISTS")) {
          return {
            ok: true,
            data: { message: "Your account is ready — sign in to continue." },
          };
        }
        if (typeof e.status === "string" || typeof e.status === "number") {
          return authErrorEnvelope(
            typeof e.status === "string" ? e.status : undefined,
            "Sign-up failed. Try again.",
          );
        }
        return genericError();
      }
    }),
  );

export type SignInResult = Envelope<{ email: string }>;

/**
 * Sign-in (FR-05/FR-06). Unverified cloud sign-ins are blocked by the
 * library. Since #29 (FR-33/AC-10; OD-01), a locked/non-paying cloud
 * account is refused BEFORE a session is minted: the pre-check resolves
 * the mirror (reconciling a stale/past_due one with the bounded call) and
 * answers the SAME generic invalid-credentials envelope, so no account
 * existence or state is disclosed and no session row is ever created for
 * a locked account. There is deliberately NO locked-user login exception.
 */
export const signIn = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { email?: string; password?: string })
  .handler(
    withErrorBoundary(async ({ data }): Promise<SignInResult> => {
      await guardMutation();
      const gate = payloadGate(data, ["email", "password"]);
      if (gate) {
        return gate;
      }
      const email = normalizeInputEmail(data.email);
      const password = typeof data.password === "string" ? data.password : "";
      const fields: Record<string, string> = {};
      if (!looksLikeEmail(email)) {
        fields.email = "Enter a valid email address.";
      }
      if (password.length === 0) {
        fields.password = "Enter your password.";
      }
      if (Object.keys(fields).length > 0) {
        return validationError(fields);
      }
      await enforceRateLimits("sign-in", email).catch((error: unknown) => {
        // The limiter's 429 is a failed sign-in. It is also what the limiter
        // answers when its store errors (fail closed) — the same envelope, so
        // not a separate reason here; a failing store shows up as a failed
        // `database` check in `readiness.changed`.
        logEvent("auth.signin_failed", { reason: "rate_limited" });
        throw error;
      });

      // Locked/non-paying refusal (before the library mints a session).
      const { signInAllowedForEmail } = await import("../billing/entitlement");
      if (!(await signInAllowedForEmail(email))) {
        logEvent("entitlement.denied", {
          surface: "sign_in",
          access: "locked",
        });
        // The SAME uniform reason an unknown email or wrong password gets:
        // the auth log line never says the account exists or is locked —
        // only the correlated entitlement event does.
        logEvent("auth.signin_failed", { reason: "invalid_credentials" });
        return authErrorEnvelope("UNAUTHORIZED", "Sign-in failed. Try again.");
      }

      const auth = getAuthInstance();
      try {
        const outcome = await auth.api.signInEmail({
          body: { email, password },
          headers: requestHeaders(),
          returnHeaders: true,
        });
        cookiesFromOutcome(outcome);
        await syncAnalyticsCookieForOutcome(outcome);
        return { ok: true, data: { email } };
      } catch (error) {
        const e = error as { status?: string | number; code?: string };
        if (typeof e.status === "string" || typeof e.status === "number") {
          const statusName =
            typeof e.status === "string" ? e.status : undefined;
          logEvent("auth.signin_failed", {
            reason: classifyAuthFailure(statusName),
          });
          return authErrorEnvelope(statusName, "Sign-in failed. Try again.");
        }
        logEvent("auth.signin_failed", { reason: "error" });
        return genericError();
      }
    }),
  );

export type SignOutResult = Envelope<{ signedOut: boolean }>;

/** Sign out the current session (FR-08): cookie cleared, session row deleted. */
export const signOut = createServerFn({ method: "POST" }).handler(
  withErrorBoundary(async (): Promise<SignOutResult> => {
    await guardMutation();
    const auth = getAuthInstance();
    try {
      const outcome = await auth.api.signOut({
        headers: requestHeaders(),
        returnHeaders: true,
      });
      cookiesFromOutcome(outcome);
      appendAnalyticsConsentCookie(false);
      return { ok: true, data: { signedOut: true } };
    } catch {
      return genericError();
    }
  }),
);

export type SignOutAllResult = Envelope<{ revoked: boolean }>;

/** Sign out ALL sessions (FR-08) via the library's `revokeSessions` (F8). */
export const signOutAll = createServerFn({ method: "POST" }).handler(
  withErrorBoundary(async (): Promise<SignOutAllResult> => {
    await guardMutation();
    const auth = getAuthInstance();
    try {
      const outcome = await auth.api.revokeSessions({
        headers: requestHeaders(),
        returnHeaders: true,
      });
      cookiesFromOutcome(outcome);
      appendAnalyticsConsentCookie(false);
      return { ok: true, data: { revoked: true } };
    } catch {
      return genericError();
    }
  }),
);

export type ForgotPasswordResult = Envelope<{
  /** Identical whether or not the account exists (non-disclosure). */
  message: string;
}>;

/**
 * Password reset request (FR-07). Rate-limited per IP and per email; the
 * response never confirms existence. SMTP absent (self-host no-SMTP):
 * no mail can be sent — the generic message points at the operator reset
 * command limitation instead, still without existence disclosure.
 */
export const forgotPassword = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { email?: string })
  .handler(
    withErrorBoundary(async ({ data }): Promise<ForgotPasswordResult> => {
      await guardMutation();
      const gate = payloadGate(data, ["email"]);
      if (gate) {
        return gate;
      }
      const email = normalizeInputEmail(data.email);
      if (!looksLikeEmail(email)) {
        return validationError({ email: "Enter a valid email address." });
      }
      await enforceRateLimits("password-reset", email);

      const smtpConfigured = emailVerificationCurrentlyRequired();
      if (!smtpConfigured) {
        return {
          ok: true,
          data: {
            message:
              "This instance does not send email. If the account exists, its password can only be reset by the operator's recovery command.",
          },
        };
      }
      const auth = getAuthInstance();
      try {
        const base = appUrl()?.origin ?? "";
        await auth.api.requestPasswordReset({
          body: {
            email,
            redirectTo: `${base}/reset-password`,
          },
          headers: requestHeaders(),
          returnHeaders: true,
        });
      } catch {
        // Swallowed: the generic response below never confirms existence.
      }
      return {
        ok: true,
        data: {
          message:
            "If an account exists for that email, a reset link has been sent. The link works once and expires in 60 minutes.",
        },
      };
    }),
  );

export type ResetPasswordResult = Envelope<{ reset: boolean }>;

/**
 * Password reset completion (FR-07): the runtime instance runs with
 * `emailAndPassword.revokeSessionsOnPasswordReset: true` (instance.ts), so
 * the library consumes the single-use token, writes the new password and
 * deletes EVERY session row of the user inside ONE adapter transaction
 * (utils/password.mjs `resetCredentialPassword`). A failure anywhere rolls
 * all three back — the old password and every session survive together and
 * this handler returns its error, never a success without revocation
 * (review loop 1 P1: the previous app-side post-reset revoke was a separate
 * write and could lag a committed credential change).
 */
export const resetPassword = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { token?: string; newPassword?: string })
  .handler(
    withErrorBoundary(async ({ data }): Promise<ResetPasswordResult> => {
      await guardMutation();
      const gate = payloadGate(data, ["token", "newPassword"]);
      if (gate) {
        return gate;
      }
      const token = typeof data.token === "string" ? data.token : "";
      const newPassword =
        typeof data.newPassword === "string" ? data.newPassword : "";
      const fields: Record<string, string> = {};
      if (token.trim() === "") {
        fields.token = "This reset link is missing its token.";
      }
      if (newPassword.length < 12 || newPassword.length > 128) {
        fields.newPassword = "Password must be 12–128 characters.";
      }
      if (Object.keys(fields).length > 0) {
        return validationError(fields);
      }

      const auth = getAuthInstance();
      try {
        const outcome = await auth.api.resetPassword({
          body: { newPassword, token },
          headers: requestHeaders(),
          returnHeaders: true,
        });
        cookiesFromOutcome(outcome);
        logEvent("auth.reset_completed", {});
        return { ok: true, data: { reset: true } };
      } catch (error) {
        const e = error as { status?: string | number; code?: string };
        if (e.code === "INVALID_TOKEN" || e.status === "BAD_REQUEST") {
          return {
            ok: false,
            error: {
              code: "VALIDATION",
              message: "This reset link is invalid or has expired.",
            },
          };
        }
        return genericError();
      }
    }),
  );

export type ChangePasswordResult = Envelope<{ changed: boolean }>;

/**
 * Password change (FR-08): the atomic `changePasswordAndRevokeAll` pairing
 * (password-change.ts — credential write + full session revocation in ONE
 * transaction) — success means the new password is committed AND every
 * session (this device included) is revoked; the caller is signed out
 * everywhere and must re-authenticate. Any failure rolls the credential
 * write back, so a wrong current password (aborts before any write) and a
 * failed revocation (rolls the write back) both leave the account exactly
 * as it was.
 */
export const changePassword = createServerFn({ method: "POST" })
  .validator(
    (d: unknown) => d as { currentPassword?: string; newPassword?: string },
  )
  .handler(
    withErrorBoundary(async ({ data }): Promise<ChangePasswordResult> => {
      await guardMutation();
      const gate = payloadGate(data, ["currentPassword", "newPassword"]);
      if (gate) {
        return gate;
      }
      const currentPassword =
        typeof data.currentPassword === "string" ? data.currentPassword : "";
      const newPassword =
        typeof data.newPassword === "string" ? data.newPassword : "";
      const fields: Record<string, string> = {};
      if (currentPassword.length === 0) {
        fields.currentPassword = "Enter your current password.";
      }
      if (newPassword.length < 12 || newPassword.length > 128) {
        fields.newPassword = "Password must be 12–128 characters.";
      }
      if (Object.keys(fields).length > 0) {
        return validationError(fields);
      }
      const session = await readSession();
      if (!session) {
        return {
          ok: false,
          error: { code: "UNAUTHENTICATED", message: "Sign in first." },
        };
      }
      await enforceRateLimits("password-change", session.user.email);

      try {
        // Clearing cookies are applied only after the transaction committed.
        const { clearingSetCookies } = await changePasswordAndRevokeAll(
          currentPassword,
          newPassword,
          requestHeaders(),
        );
        for (const cookie of clearingSetCookies) {
          setResponseHeader("Set-Cookie", cookie);
        }
        return { ok: true, data: { changed: true } };
      } catch (error) {
        const e = error as { status?: string | number; code?: string };
        if (
          e.code === "INVALID_PASSWORD" ||
          e.code === "INVALID_EMAIL_OR_PASSWORD" ||
          e.status === "UNAUTHORIZED"
        ) {
          return validationError({
            currentPassword: "Current password is incorrect.",
          });
        }
        return genericError();
      }
    }),
  );

export type VerifyEmailResult = Envelope<{ verified: boolean }>;

/** Verification-link completion (FR-06): consumes the 24 h single token. */
export const verifyEmailToken = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { token?: string })
  .handler(
    withErrorBoundary(async ({ data }): Promise<VerifyEmailResult> => {
      await guardMutation();
      const gate = payloadGate(data, ["token"]);
      if (gate) {
        return gate;
      }
      const token = typeof data.token === "string" ? data.token.trim() : "";
      if (token === "") {
        return validationError({ token: "Missing verification token." });
      }
      const auth = getAuthInstance();
      try {
        const outcome = await auth.api.verifyEmail({
          query: { token },
          headers: requestHeaders(),
          returnHeaders: true,
        });
        // autoSignInAfterVerification issues the session cookie here.
        cookiesFromOutcome(outcome);
        await syncAnalyticsCookieForOutcome(outcome);
        return { ok: true, data: { verified: true } };
      } catch (error) {
        const e = error as { status?: string | number; code?: string };
        if (typeof e.status === "string" || typeof e.status === "number") {
          return {
            ok: false,
            error: {
              code: "VALIDATION",
              message: "This verification link is invalid or has expired.",
            },
          };
        }
        return genericError();
      }
    }),
  );

export type ResendVerificationResult = Envelope<{
  /** Identical whether or not the account exists (non-disclosure). */
  message: string;
}>;

/** Verification resend (FR-06 "resends are rate-limited"). */
export const resendVerification = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { email?: string })
  .handler(
    withErrorBoundary(async ({ data }): Promise<ResendVerificationResult> => {
      await guardMutation();
      const gate = payloadGate(data, ["email"]);
      if (gate) {
        return gate;
      }
      const email = normalizeInputEmail(data.email);
      if (!looksLikeEmail(email)) {
        return validationError({ email: "Enter a valid email address." });
      }
      await enforceRateLimits("verification-resend", email);

      const auth = getAuthInstance();
      try {
        await auth.api.sendVerificationEmail({
          body: { email, callbackURL: "/" },
          headers: requestHeaders(),
          returnHeaders: true,
        });
      } catch {
        // Swallowed: generic response regardless of existence/state.
      }
      return {
        ok: true,
        data: {
          message:
            "If an unverified account exists for that email, a new verification link has been sent.",
        },
      };
    }),
  );

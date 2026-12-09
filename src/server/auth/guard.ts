/**
 * Application-boundary guards for the digital server functions and routes
 * (issue #24; ADR-002 §1 controls 1–2; FR-40/FR-43/FR-44 fail-closed; TR-12;
 * issue #34 hardening).
 *
 * These helpers are the equivalent fail-closed boundary that replaces the
 * `vite.config.ts` handler entries for the now-real HTML routes: every
 * `/app` and auth route's `beforeLoad` runs `throwUnlessSurfaceReady()` (a
 * GET server function, server-side), and every mutating server function
 * runs `guardMutation()` (readiness + same-origin + body bound) before any
 * state change. A not-ready or launch-disabled surface therefore never
 * falls through to the SSR catch-all (which would return 200 text/html —
 * the #22-proven trap): it throws a `Response` that the SSR layer sends
 * verbatim, with the same statuses and bodies the nitro gate handler
 * produced in #22 (`gateResponseFor`).
 *
 * Issue #34 hardening layered on top — each has a matching unit or
 * production-build check (tests/unit/security-*.test.ts,
 * scripts/e2e/security.mjs):
 * - the envelope module is the ONE typed source of error codes/statuses;
 *   `throwEnvelope` delivers a guard's envelope with its SPEC status;
 * - the per-IP rate-limit key is resolved through the trusted-proxy model
 *   (`./client-ip`), never through the first `X-Forwarded-For` entry;
 * - `withErrorBoundary` / `withErrorBoundaryOr` turn an unexpected exception
 *   inside ANY server-function handler into a typed, generic result — the
 *   `INTERNAL` / `DEPENDENCY_UNAVAILABLE` envelope, or the handler's own
 *   fail-closed value — and one sanitized `server_function.failed` line
 *   through issue #33's catalog, so a database error (statement text, bound
 *   parameters, stack) reaches neither the client nor the console.
 *
 * The same-origin and body-bound decisions are ALSO enforced before this
 * module runs, at the RPC boundary in `handlers/security-middleware.ts`
 * (Nitro, before the framework parses the body). The per-handler checks
 * below stay as defense in depth and for direct handler calls.
 */

import {
  getRequest,
  getRequestHeader,
  setResponseHeader,
  setResponseHeaders,
  setResponseStatus,
} from "@tanstack/react-start/server";
import { getDatabasePool } from "../db/pool";
import { gateResponseFor, type DigitalSurface } from "../digital-gate";
import { MAX_BODY_BYTES } from "../body-limit";
import {
  dependencyUnavailableError,
  envelopeResponse,
  forbiddenError,
  httpStatusFor,
  internalError,
  payloadTooLargeResponse,
  rateLimitedError,
  type Envelope,
  type ErrorEnvelope,
} from "../envelope";
import { logEvent } from "../observability/logger";
import type { ServerFunctionFailureCode } from "../observability/events";
import { getDigitalReadiness } from "../readiness";
import { emailVerificationRequired } from "./mailer";
import {
  liveRequestHeaders,
  originIsAllowed,
  requestOrigin,
} from "./origin";
import {
  resolveClientIp,
  trustedProxyHops,
} from "./client-ip";
import {
  consumeRateLimit,
  type RateLimitedAction,
  RATE_LIMIT_POLICIES,
} from "./rate-limit";

/**
 * TR-12: request bodies are bounded (JSON ≤ 64 KB). The constant lives with
 * the bound helpers (../body-limit) so the RPC middleware enforces it without
 * importing this DB-backed module; re-exported for the existing importers.
 */
export { MAX_BODY_BYTES };

/** TR-14: security headers carried by every delivered app/auth HTML page. */
export function securityHeaders(): Record<string, string> {
  return {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Frame-Options": "DENY",
  };
}

function jsonHeaders(): Record<string, string> {
  return { "content-type": "application/json", "cache-control": "no-store" };
}

/**
 * Records `status` as the response status through the framework helper.
 * On the real client path (`x-tsr-serverFn`) the framework reconciles a
 * handler-thrown `Response` to HTTP 200 and keeps only its body and
 * non-protocol headers, so without this the SPEC status never reaches the
 * wire (issue #34 measured on the production build). A no-op outside a
 * request context (unit/integration calls that exercise a guard directly).
 */
export function markResponseStatus(status: number): void {
  try {
    setResponseStatus(status);
  } catch {
    // No Start request context: nothing to record.
  }
}

/**
 * The fail-closed gate for a digital surface. Returns (resolving) only when
 * the surface is ready; otherwise THROWS the gate `Response` (503 when not
 * ready, 404 when launch-disabled — the identical statuses/bodies the #22
 * handler served, proven by built-server smoke). Server-side only.
 */
export async function throwUnlessSurfaceReady(
  surface: DigitalSurface,
): Promise<void> {
  const readiness = await getDigitalReadiness();
  // Cloud-only billing/webhook surfaces must never serve outside cloud mode,
  // even when self-host digital readiness is otherwise true (FR-26/AC-12).
  const cloudOnlyBlocked =
    (surface === "billing" || surface === "webhook") &&
    readiness.mode !== "cloud";
  // Ready (and not launch-disabled, and allowed in this mode): return.
  if (readiness.ready && !readiness.launchDisabled && !cloudOnlyBlocked) {
    return;
  }
  // Not ready, launch-disabled, or cloud-only in self-host/unknown mode:
  // send the exact gate response (503 naming the failure, or 404).
  const { status, body } = gateResponseFor(surface, readiness);
  markResponseStatus(status);
  throw new Response(JSON.stringify(body), {
    status,
    headers: jsonHeaders(),
  });
}

/**
 * The fail-closed answer for a digital surface whose dependency failed
 * MID-REQUEST (issue #34) — the fallback of a gate view's error boundary.
 * The status is 503 whatever a fresh readiness evaluation says: it may
 * still read "ready" for the instant between its own probe and the failure,
 * and a surface that just failed must not serve. The body is the gate's own
 * when it names the failure, and otherwise the gate's generic reason.
 */
export async function dependencyFailedSurfaceResponse(
  surface: DigitalSurface,
): Promise<Response> {
  const readiness = await getDigitalReadiness();
  const { status, body } = gateResponseFor(surface, readiness);
  const failed = status === 503;
  markResponseStatus(503);
  return new Response(
    JSON.stringify(
      failed
        ? body
        : {
            error: "digital_unavailable",
            detail: "digital dependencies are not ready",
            checks: readiness.checks,
          },
    ),
    { status: 503, headers: jsonHeaders() },
  );
}

/**
 * Same as `throwUnlessSurfaceReady`, for server functions that must also
 * carry the TR-14 security headers on the HTML document they belong to.
 */
export async function setDocumentSecurityHeaders(
  surface: DigitalSurface,
): Promise<void> {
  await throwUnlessSurfaceReady(surface);
  setResponseHeaders(
    securityHeaders() as unknown as Parameters<typeof setResponseHeaders>[0],
  );
}

/**
 * Throws an envelope error as the `Response` a guard must deliver, with
 * the SPEC status of its code (plus any extra headers such as
 * `retry-after`). Never returns.
 */
export function throwEnvelope(
  error: ErrorEnvelope,
  extraHeaders: Record<string, string> = {},
): never {
  markResponseStatus(httpStatusFor(error.error.code));
  throw envelopeResponse(error, extraHeaders);
}

/** 403 JSON envelope Response (never distinguishes more than "rejected"). */
export function forbiddenEnvelope(message: string): Response {
  markResponseStatus(403);
  return envelopeResponse(forbiddenError(message));
}

/**
 * 429 JSON envelope Response for a tripped rate limit. The SPEC envelope's
 * documented codes do not enumerate 429; the Error Handling table requires
 * 429 for repeated auth actions, so RATE_LIMITED→429 is the recorded
 * extension.
 */
export function rateLimitEnvelope(
  action: RateLimitedAction,
  retryAfterSeconds: number,
): Response {
  markResponseStatus(429);
  return envelopeResponse(
    rateLimitedError(
      `Too many ${action.replace("-", " ")} attempts. Try again later.`,
    ),
    { "retry-after": String(Math.max(1, retryAfterSeconds)) },
  );
}

/**
 * The combined mutation guard: readiness gate → same-origin → body bound.
 * Throws the fail-closed `Response` (readiness) or a 403/422 envelope
 * Response before the handler body runs. `surface` selects the gate context
 * for the readiness evaluation (identical responses for app/auth).
 */
export async function guardMutation(
  surface: DigitalSurface = "auth",
): Promise<void> {
  await throwUnlessSurfaceReady(surface);

  const headers = liveRequestHeaders();
  const origin = headers ? requestOrigin(headers) : null;
  if (!headers || !originIsAllowed(origin, headers)) {
    throw forbiddenEnvelope("Request origin is not allowed.");
  }

  // Defense in depth: the RPC boundary (security-middleware.ts) already
  // bounded the bytes the framework parsed. This declared-length check
  // only covers a direct handler invocation that bypasses that middleware.
  const contentLength = Number(getRequest()?.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    markResponseStatus(422);
    throw payloadTooLargeResponse();
  }
}

/**
 * Client IP for rate limiting, resolved through the trusted-proxy model
 * (./client-ip — SPEC §Security: forwarded client IPs are trusted only from
 * the configured proxy). With the default `TRUST_PROXY_HOPS=0` the direct
 * peer address is the client and `X-Forwarded-For` is ignored, so a client
 * cannot mint fresh per-IP buckets with a spoofed header. The peer comes
 * from the server request (`ip` / `context.clientAddress`); requests whose
 * address cannot be determined share one placeholder bucket.
 */
export function clientIpForRateLimit(): string {
  const request = getRequest() as unknown as
    | { ip?: unknown; context?: { clientAddress?: unknown } }
    | undefined;
  return resolveClientIp({
    peerAddress: request?.context?.clientAddress ?? request?.ip,
    forwardedFor: getRequestHeader("x-forwarded-for") ?? null,
    hops: trustedProxyHops(),
  });
}

/** Applies both per-IP and per-identifier/action limits for one action. */
export async function enforceRateLimits(
  action: RateLimitedAction,
  identifier: string,
): Promise<void> {
  const policy = RATE_LIMIT_POLICIES[action];
  const pool = getDatabasePool();
  const ip = clientIpForRateLimit();
  const perIp = await consumeRateLimit(
    pool,
    `${action}:ip`,
    ip,
    policy.ip.limit,
    policy.ip.windowSeconds,
  );
  if (!perIp.allowed) {
    throw rateLimitEnvelope(action, perIp.retryAfterSeconds);
  }
  const perIdentifier = await consumeRateLimit(
    pool,
    `${action}:id`,
    identifier,
    policy.identifier.limit,
    policy.identifier.windowSeconds,
  );
  if (!perIdentifier.allowed) {
    throw rateLimitEnvelope(action, perIdentifier.retryAfterSeconds);
  }
}

/**
 * True when the current mode requires verified email before `/app` data
 * access (FR-06): SMTP settings present (cloud always; self-host when the
 * operator configured SMTP).
 */
export function emailVerificationCurrentlyRequired(): boolean {
  return emailVerificationRequired();
}

/**
 * Applies Better Auth's Set-Cookie values (from `returnHeaders: true`
 * responses) to the live SSR/RPC response. Spike-proven propagation path
 * (F1/C11/C16).
 */
export function applyAuthSetCookies(headers: Headers): void {
  for (const cookie of headers.getSetCookie()) {
    setResponseHeader("Set-Cookie", cookie);
  }
}

// ---------------------------------------------------------------------------
// Server-function error boundary (issue #34; typed error handling)
// ---------------------------------------------------------------------------

/**
 * True for errors that mean a backing dependency could not serve the
 * request — the `DEPENDENCY_UNAVAILABLE` (503) class of the SPEC envelope.
 * Recognizes the node/pg connection failures and the PostgreSQL "server
 * unavailable / retryable" SQLSTATE classes, through Drizzle's
 * `DrizzleQueryError` wrapper (`cause`). Everything else is an `INTERNAL`.
 */
export function isDependencyOutage(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") {
      if (
        NODE_CONNECTION_ERROR_CODES.has(code) ||
        PG_UNAVAILABLE_SQLSTATE_CLASSES.has(code.slice(0, 2)) ||
        PG_UNAVAILABLE_SQLSTATES.has(code)
      ) {
        return true;
      }
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

const NODE_CONNECTION_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "PROTOCOL_CONNECTION_LOST",
]);

/** SQLSTATE classes 08 (connection exception) and 53 (insufficient resources). */
const PG_UNAVAILABLE_SQLSTATE_CLASSES = new Set(["08", "53"]);

const PG_UNAVAILABLE_SQLSTATES = new Set([
  "40001", // serialization_failure — retryable
  "40P01", // deadlock_detected — retryable
  "55006", // object_in_use
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now
]);

/**
 * The sanitized record of one unexpected exception: the envelope code the
 * client receives, through the structured catalog (issue #33) — nothing
 * about the exception itself. This is the "log a sanitized error" of SPEC
 * §Error Handling's save-failure row.
 */
function reportServerFunctionFailure(code: ServerFunctionFailureCode): void {
  logEvent("server_function.failed", { code });
}

/** The envelope code an unexpected exception is answered with. */
function failureCodeOf(error: unknown): ServerFunctionFailureCode {
  return isDependencyOutage(error) ? "DEPENDENCY_UNAVAILABLE" : "INTERNAL";
}

/**
 * Wraps an envelope-returning server-function handler so an unexpected
 * exception can never leave the server: a guard's `Response` (fail-closed
 * 503/404, 403, 429) passes through untouched, and any other thrown value
 * becomes the typed `DEPENDENCY_UNAVAILABLE` or `INTERNAL` envelope — a
 * generic message, never the error text (a database error carries the
 * statement and its bound parameters) — plus one `server_function.failed`
 * line. Applied to every handler whose result is an `Envelope<…>` (asserted
 * by tests/unit/security-boundaries.test.ts).
 *
 * Why a boundary at all: an exception the handler lets escape is not an
 * error to the framework — it becomes the call's RESULT. The framework
 * returns it from the server function and serializes it into the HTTP 200
 * response to the client, and writes nothing to the log. Measured on the
 * production build with this boundary removed: a failed insert answered
 * `Failed query: insert into "child_profile" (…) params: …` — the whole
 * statement and its bound values, in the client's response
 * (scripts/e2e/security.mjs, "an exception inside a server function").
 */
export function withErrorBoundary<Ctx, T>(
  handler: (ctx: Ctx) => Promise<Envelope<T>>,
): (ctx: Ctx) => Promise<Envelope<T>> {
  return async (ctx: Ctx): Promise<Envelope<T>> => {
    try {
      return await handler(ctx);
    } catch (error) {
      if (error instanceof Response) {
        throw error;
      }
      const code = failureCodeOf(error);
      reportServerFunctionFailure(code);
      return code === "DEPENDENCY_UNAVAILABLE"
        ? dependencyUnavailableError()
        : internalError();
    }
  };
}

/**
 * The same boundary for a handler whose result is NOT an envelope (the GET
 * views): an unexpected exception answers `fallback(code)` — the handler's
 * own fail-closed value, or a gate `Response` it throws — after the same
 * `server_function.failed` line. Without it the framework serializes the
 * exception into the client's response, as described above.
 */
export function withErrorBoundaryOr<Ctx, T>(
  handler: (ctx: Ctx) => Promise<T>,
  fallback: (code: ServerFunctionFailureCode) => T | Promise<T>,
): (ctx: Ctx) => Promise<T> {
  return async (ctx: Ctx): Promise<T> => {
    try {
      return await handler(ctx);
    } catch (error) {
      if (error instanceof Response) {
        throw error;
      }
      const code = failureCodeOf(error);
      reportServerFunctionFailure(code);
      return fallback(code);
    }
  };
}

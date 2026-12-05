// Digital-surface gate middleware (issue #24; FR-40/FR-43/FR-44; TR-09;
// #24 carry-forward #1: "replace an entry only together with an equivalent
// fail-closed guard").
//
// The #22 nitro entries for /app and the auth pages were replaced by real
// SSR routes rendered by the framework renderer. This handler is registered
// as a nitro MIDDLEWARE (`middleware: true`, route "/**" — vite.config.ts)
// so it runs before the renderer and carries the fail-closed contract with
// REAL statuses (the renderer streams only the SSR response body — every
// document leaves it as 200 text/html — so statuses must be produced here,
// the same reason /readyz is a nitro handler):
//
// - digital path while the surface is not ready → 503 JSON naming the
//   failure (the #22 gate body);
// - digital path with `CLOUD_APP_ENABLED=false` → 404 JSON (intentional
//   launch state);
// - ready but unknown subpath under a digital prefix (e.g. /app/xyz) → 404
//   JSON — never the SSR catch-all 200 HTML;
// - ready `/app` or `/app/settings` without a session → 302 to /sign-in
//   with a LOCAL return path (FR-08; the route's beforeLoad re-checks);
// - ready `/app` with an unverified cloud email → 302 to the
//   verification-pending state (FR-06; re-checked in the route);
// - ready exact digital pages → return `undefined` so the request falls
//   through to the renderer (h3's `isUnhandledResponse` contract).
//
// Non-digital paths (including `/` and the server-function RPC namespace)
// return `undefined` immediately and never compute readiness (FR-02: the
// free product never touches digital modules). Server functions invoked by
// the rendered pages gate themselves (src/server/auth/guard.ts) — a direct
// RPC call cannot bypass this gate.
import { defineEventHandler } from "nitro/h3";

// Side-effect imports: register the `database` (#23), `auth` and `smtp`
// (#24) and `stripe` (#29) checks at server start so the gate's readiness
// evaluation includes live dependency state (idempotent by name+modes on
// the process-wide registry; registered by every server-start handler
// graph).
import "../db/register-database-check";
import "../auth/register-checks";
import "../billing/register-checks";

import { getAuthInstance } from "../auth/instance";
import { emailVerificationRequired } from "../auth/mailer";
import { gateResponseFor, type DigitalSurface } from "../digital-gate";
import { getDigitalReadiness } from "../readiness";

/** The exact digital document paths this slice serves (SPEC route table). */
const DIGITAL_EXACT_PATHS = new Set([
  "/app",
  "/app/settings",
  "/sign-in",
  "/sign-up",
  "/forgot-password",
  "/reset-password",
  "/verify-email",
]);

/**
 * The bounded #25 template-route matcher: `/app/templates` (list) and
 * `/app/templates/<one segment>` (editor id) only. Every deeper or
 * adjacent path (/app/templates/a/b, /app/templates/) stays an unknown
 * digital subpath and keeps returning 404 JSON — the gate stays
 * fail-closed by enumeration, not by prefix.
 */
function isTemplatePath(pathname: string): boolean {
  if (pathname === "/app/templates") {
    return true;
  }
  const rest = pathname.slice("/app/templates/".length);
  return (
    pathname.startsWith("/app/templates/") &&
    rest.length > 0 &&
    !rest.includes("/")
  );
}

/**
 * The bounded #26 log-route matcher (D1): `/app/logs` (history) and
 * `/app/logs/<one segment>` (the $date editor) only. Deeper or
 * trailing-slash paths keep returning 404 JSON — except the exact print
 * path below, which #27 admits with its own bounded matcher. Same
 * fail-closed-by-enumeration contract as the template matcher.
 */
function isLogPath(pathname: string): boolean {
  if (pathname === "/app/logs") {
    return true;
  }
  const rest = pathname.slice("/app/logs/".length);
  return (
    pathname.startsWith("/app/logs/") && rest.length > 0 && !rest.includes("/")
  );
}

/**
 * The bounded #27 filled-print matcher: `/app/logs/<one segment>/print`
 * only. `/app/logs/print` (a one-segment $date value, never matched as
 * print), `/app/logs/<date>/print/` (trailing slash), `/app/logs/<date>/
 * print/x` and `/app/logs//print` all stay UNADMITTED here and keep their
 * 404 JSON. Same fail-closed-by-enumeration contract as the sibling
 * matchers.
 */
function isLogPrintPath(pathname: string): boolean {
  if (!pathname.startsWith("/app/logs/")) {
    return false;
  }
  const rest = pathname.slice("/app/logs/".length);
  if (!rest.endsWith("/print")) {
    return false;
  }
  const date = rest.slice(0, -"/print".length);
  return date.length > 0 && !date.includes("/");
}

/**
 * The bounded #28 export matcher: the EXACT path `/app/settings/export`
 * only. Every other `/app/settings/*` subpath (`/app/settings/export/…`,
 * `/app/settings/exportx`, `/app/settings/anything`) stays an unknown
 * digital subpath and keeps returning 404 JSON when ready — the same
 * fail-closed-by-enumeration contract as the sibling matchers.
 */
function isExportPath(pathname: string): boolean {
  return pathname === "/app/settings/export";
}

/**
 * The bounded #30 cloud billing matcher: the EXACT path `/app/billing` only.
 * Cloud-only (FR-26/AC-12): in self-host and unknown modes `/app/billing`
 * (and any `/app/billing/*` subpath) returns 404 JSON without reading Stripe
 * or redirecting to sign-in. In ready cloud mode `/app/billing` requires an
 * authenticated, email-verified session; adjacent subpaths stay 404 JSON.
 */
function isBillingPath(pathname: string): boolean {
  return pathname === "/app/billing";
}

/**
 * The bounded #29 webhook matcher: the EXACT path `/api/stripe/webhook`
 * only. The path has NO session and NO origin guard (Stripe is the
 * caller); it is admitted when the digital surface is ready and the mode
 * is cloud, and it fails closed like every digital path otherwise (404 in
 * self-host/unknown modes, 503 when cloud dependencies are down, 404 when
 * launch-disabled). The real handler re-checks readiness and the mode
 * itself (defense in depth).
 */
function isWebhookPath(pathname: string): boolean {
  return pathname === "/api/stripe/webhook";
}

/** Unknown subpaths under these prefixes stay inside the digital gate. */
const DIGITAL_PREFIXES = [
  "/app/",
  "/sign-in/",
  "/sign-up/",
  "/forgot-password/",
  "/reset-password/",
  "/verify-email/",
];

function isDigitalPath(pathname: string): boolean {
  return (
    DIGITAL_EXACT_PATHS.has(pathname) ||
    isTemplatePath(pathname) ||
    isLogPath(pathname) ||
    isExportPath(pathname) ||
    isBillingPath(pathname) ||
    isWebhookPath(pathname) ||
    DIGITAL_PREFIXES.some((prefix) => pathname.startsWith(prefix))
  );
}

function surfaceForPath(pathname: string): DigitalSurface {
  if (pathname === "/api/stripe/webhook") {
    return "webhook";
  }
  if (pathname === "/app/billing" || pathname.startsWith("/app/billing/")) {
    return "billing";
  }
  if (pathname === "/app" || pathname.startsWith("/app/")) {
    return "app";
  }
  return "auth";
}

const GATE_JSON_HEADERS: Record<string, string> = {
  "content-type": "application/json",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "DENY",
};

function redirect(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: { location, "cache-control": "no-store" },
  });
}

export default defineEventHandler(async (event) => {
  const pathname = event.url.pathname;
  if (!isDigitalPath(pathname)) {
    // Fall through: free surfaces and non-document requests are untouched.
    return undefined;
  }

  const surface = surfaceForPath(pathname);
  const readiness = await getDigitalReadiness();
  if (
    !readiness.ready ||
    readiness.launchDisabled ||
    ((surface === "billing" || surface === "webhook") &&
      readiness.mode !== "cloud")
  ) {
    // Fail-closed: the exact #22/#29/#30 gate responses, verbatim (404 in
    // self-host/unknown modes for billing & webhook even when self-host is
    // ready, 404 when launch-disabled, 503 when dependencies are unready).
    const { status, body } = gateResponseFor(surface, readiness);
    return new Response(JSON.stringify(body), {
      status,
      headers: GATE_JSON_HEADERS,
    });
  }

  // Ready: unknown subpaths never reach the renderer's catch-all. The
  // bounded template (#25), log (#26), filled-print (#27), export (#28),
  // cloud billing (#30) and webhook (#29) routes are admitted exactly.
  if (
    !DIGITAL_EXACT_PATHS.has(pathname) &&
    !isTemplatePath(pathname) &&
    !isLogPath(pathname) &&
    !isLogPrintPath(pathname) &&
    !isExportPath(pathname) &&
    !isBillingPath(pathname) &&
    !isWebhookPath(pathname)
  ) {
    return new Response(
      JSON.stringify({ error: "not_found", detail: "Page not found" }),
      {
        status: 404,
        headers: GATE_JSON_HEADERS,
      },
    );
  }

  // Session boundary for the app surface (real 302s; the route's beforeLoad
  // re-checks for defense in depth and client-side navigations). The #28
  // export endpoint and #30 cloud billing route are admitted here too: an
  // unauthenticated request 302s to /sign-in with the LOCAL pathname return
  // path before the route or nitro handler runs.
  if (
    pathname === "/app" ||
    pathname === "/app/settings" ||
    isTemplatePath(pathname) ||
    isLogPath(pathname) ||
    isLogPrintPath(pathname) ||
    isExportPath(pathname) ||
    isBillingPath(pathname)
  ) {
    try {
      const session = await getAuthInstance().api.getSession({
        headers: event.req.headers,
      });
      if (!session?.user) {
        return redirect(`/sign-in?return=${encodeURIComponent(pathname)}`);
      }
      if (emailVerificationRequired() && !session.user.emailVerified) {
        return redirect(
          `/verify-email?status=pending&email=${encodeURIComponent(session.user.email)}`,
        );
      }
    } catch {
      // Session resolution failed: fail closed to the sign-in redirect.
      return redirect(`/sign-in?return=${encodeURIComponent(pathname)}`);
    }
  }

  // Ready exact page: fall through. Exact document pages render; the #28
  // export path and the #29 webhook path continue to their registered
  // nitro handlers (vite.config.ts), which re-check readiness (and, for
  // the export handler, the session; for the webhook, the mode and the
  // signature).
  return undefined;
});

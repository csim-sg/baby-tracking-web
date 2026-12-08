/**
 * The analytics boundary as ONE pure decision (FR-03/FR-38/FR-42; AC-12/
 * AC-17; ARCH-002 "Analytics boundary"; issues #33 / #63).
 *
 * Founder scope (8 Dec 2026, #63): on cloud, GTM may load on public
 * marketing/disclosure pages and on the admin/app surface (`/app/*`). It
 * never loads on auth pages, `/api`, marketing-withdraw, health probes,
 * self-host, or when `DEPLOYMENT_MODE` is missing/unknown.
 *
 * Consent-gating (registration opt-in + profile uncheck) is a separate
 * #63 follow-up; this module only decides *where* the tag is allowed to
 * render. Pure: no runtime import, so nothing new can reach the client
 * bundle through ./server-flags.ts.
 */
import type { RuntimeConfig } from "./runtime-config";

/** Cloud public pages that may carry GTM (exact path match). */
const PUBLIC_GTM_PATHS = new Set([
  "/",
  "/pricing",
  "/privacy",
  "/terms",
  "/support",
]);

function isAuthPath(pathname: string): boolean {
  return (
    pathname === "/sign-in" ||
    pathname === "/sign-up" ||
    pathname === "/forgot-password" ||
    pathname === "/reset-password" ||
    pathname === "/verify-email" ||
    pathname.startsWith("/sign-in/") ||
    pathname.startsWith("/sign-up/") ||
    pathname.startsWith("/forgot-password/") ||
    pathname.startsWith("/reset-password/") ||
    pathname.startsWith("/verify-email/")
  );
}

function isAppPath(pathname: string): boolean {
  return pathname === "/app" || pathname.startsWith("/app/");
}

function isExcludedPath(pathname: string): boolean {
  return (
    pathname.startsWith("/api") ||
    pathname.startsWith("/marketing") ||
    pathname === "/healthz" ||
    pathname === "/readyz" ||
    isAuthPath(pathname)
  );
}

/**
 * True when cloud GTM may render for this document pathname (no query).
 */
export function gtmEnabledForPath(
  config: RuntimeConfig,
  pathname: string,
): boolean {
  if (!config.mode.known || config.mode.value !== "cloud") {
    return false;
  }
  if (isExcludedPath(pathname)) {
    return false;
  }
  return PUBLIC_GTM_PATHS.has(pathname) || isAppPath(pathname);
}

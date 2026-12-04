/**
 * The analytics boundary as ONE pure decision (FR-03/FR-38/FR-42; AC-12/
 * AC-17; ARCH-002 "Analytics boundary"; issue #33 evidence).
 *
 * GTM may load on cloud `/` ONLY. It never loads on `/app`, the auth pages,
 * anything under `/api`, or any other path — and it never loads AT ALL in
 * self-host or when `DEPLOYMENT_MODE` is missing/unknown: there is no
 * analytics request, consent banner or tag on a self-host instance.
 *
 * This is the same expression that lived inline in the render-flag server
 * function (./server-flags.ts, the #22/#24 implementation). It was moved
 * here — unchanged — so the decision is unit-testable across the whole
 * mode/path matrix without a request runtime (tests/unit/
 * observability-boundaries.test.ts). Pure: no runtime import, so nothing
 * new can reach the client bundle through ./server-flags.ts.
 */
import type { RuntimeConfig } from "./runtime-config";

/** Paths that must NEVER carry analytics, whatever the mode (FR-03/FR-38). */
function isDigitalPath(pathname: string): boolean {
  return (
    pathname.startsWith("/app") ||
    pathname.startsWith("/api") ||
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

/**
 * True only for the exact cloud root document. `pathname` is the route's
 * pathname (no query string).
 */
export function gtmEnabledForPath(
  config: RuntimeConfig,
  pathname: string,
): boolean {
  return (
    config.mode.known &&
    config.mode.value === "cloud" &&
    pathname === "/" &&
    !isDigitalPath(pathname)
  );
}

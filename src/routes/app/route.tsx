/**
 * /app layout and session gate (issue #24; FR-08, FR-22, FR-27, FR-44;
 * AC-01/AC-02).
 *
 * The readiness/launch gate for the whole /app subtree lives in the
 * request middleware (src/server/digital-request-middleware.ts — the
 * equivalent of the removed nitro entries; proven by built-server smoke).
 * beforeLoad owns the SESSION boundary: unauthenticated requests are
 * redirected to /sign-in with a LOCAL return path, and cloud users with an
 * unverified email go to the verification-pending state (FR-06) instead of
 * any data surface.
 *
 * The shell renders navigation and the account entry point; child pages
 * render inside the Outlet. No GTM/analytics is loaded here (route-aware
 * root flag) and the TR-14 security headers are applied to every delivered
 * app document by the middleware.
 */
import { createFileRoute, redirect, Outlet } from "@tanstack/react-router";

import { getAppGate } from "../../server/auth/fns";
import type { SessionView } from "../../server/auth/fns";

export type AppRouteContext = {
  session: NonNullable<SessionView>;
  verificationRequired: boolean;
  billingEnabled: boolean;
};

export const Route = createFileRoute("/app")({
  beforeLoad: async ({ location }) => {
    const gate = await getAppGate();
    if (gate.kind === "unauthenticated") {
      throw redirect({
        to: "/sign-in",
        search: { return: location.pathname },
      });
    }
    if (gate.kind === "unverified") {
      throw redirect({
        to: "/verify-email",
        search: { token: undefined, status: "pending", email: gate.email },
      });
    }
    if (gate.kind === "locked") {
      // Locked/non-paying (issue #29; FR-11/FR-27/FR-33; OD-01): no data
      // surface — not even a read-only one. The session row has already
      // been revoked server-side at the transition; the redirect to
      // /sign-in is the refusal path (sign-in itself refuses a locked
      // account — there is deliberately NO locked-user login exception).
      // Care server functions deny the same account directly, so a stale
      // session cannot read, write, export or print (AC-10).
      throw redirect({
        to: "/sign-in",
        search: { return: location.pathname },
      });
    }
    return {
      session: gate.session,
      verificationRequired: gate.verificationRequired,
      billingEnabled: gate.billingEnabled,
    } satisfies AppRouteContext;
  },
  component: AppShell,
});

const NAV_LINK_CLASS =
  "inline-flex min-h-11 min-w-11 items-center justify-center rounded px-1 font-medium text-ui-green underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ui-green";

function AppShell() {
  const { session, billingEnabled } = Route.useRouteContext();
  return (
    <div className="min-h-screen bg-stone-50">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-10 focus:rounded-lg focus:bg-white focus:px-4 focus:py-3 focus:text-sm focus:font-semibold focus:text-ui-green focus:shadow"
      >
        Skip to main content
      </a>
      <header className="border-b border-line bg-white">
        <div className="mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-2">
          <a
            href="/app"
            className="inline-flex min-h-11 items-center font-display text-lg font-extrabold text-stone-900"
          >
            Toddlebook
          </a>
          <nav
            aria-label="App"
            className="flex flex-wrap items-center gap-x-3 text-sm"
          >
            <a href="/app" className={NAV_LINK_CLASS}>
              Dashboard
            </a>
            <a href="/app/logs" className={NAV_LINK_CLASS}>
              Logs
            </a>
            <a href="/app/templates" className={NAV_LINK_CLASS}>
              Templates
            </a>
            {billingEnabled && (
              <a href="/app/billing" className={NAV_LINK_CLASS}>
                Billing
              </a>
            )}
            <a href="/app/settings" className={NAV_LINK_CLASS}>
              Settings
            </a>
          </nav>
        </div>
      </header>
      <main
        id="main-content"
        tabIndex={-1}
        className="mx-auto max-w-3xl px-4 py-8 focus:outline-none"
      >
        <Outlet />
      </main>
      <footer className="mx-auto max-w-3xl px-4 pb-10 text-xs text-ui-ink">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="break-all">Signed in as {session.user.email}</span>
          <span aria-hidden="true">·</span>
          <a
            href="/"
            className="inline-flex min-h-11 items-center font-medium text-ui-green underline-offset-2 hover:underline"
          >
            Free printable sheet
          </a>
        </div>
        <nav
          aria-label="Policies and support"
          className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1"
        >
          <a
            href="/pricing"
            className="inline-flex min-h-11 items-center font-medium text-ui-green underline-offset-2 hover:underline"
          >
            Pricing
          </a>
          <a
            href="/privacy"
            className="inline-flex min-h-11 items-center font-medium text-ui-green underline-offset-2 hover:underline"
          >
            Privacy
          </a>
          <a
            href="/terms"
            className="inline-flex min-h-11 items-center font-medium text-ui-green underline-offset-2 hover:underline"
          >
            Terms
          </a>
          <a
            href="/support"
            className="inline-flex min-h-11 items-center font-medium text-ui-green underline-offset-2 hover:underline"
          >
            Support
          </a>
          <a
            href="/about"
            className="inline-flex min-h-11 items-center font-medium text-ui-green underline-offset-2 hover:underline"
          >
            About us
          </a>
        </nav>
      </footer>
    </div>
  );
}

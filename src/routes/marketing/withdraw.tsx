/**
 * GET /marketing/withdraw — the login-free withdrawal CONFIRMATION page
 * (SPEC-003 S3, issue #53; FR-16/FR-21; ADR-003 §7, acceptance conditions
 * 6–7).
 *
 * Contract:
 * - GET renders a confirmation document only; it NEVER mutates. The state
 *   change is the POST form below, handled by the registered nitro POST
 *   handler (vite.config.ts) — email scanners and link prefetchers that
 *   follow GET cannot withdraw anything.
 * - No session, no account-existence leak: the view checks the token's
 *   signature/expiry only; "not valid" covers every failure mode uniformly.
 * - While `MARKETING_ENABLED` is absent/false the page renders an inert
 *   notice (no form, no verification, no store access).
 * - The page must never carry GTM/analytics (condition 7): the root render
 *   flag is computed from the ROUTE pathname and enables GTM on cloud `/`
 *   only, so this route is in the no-analytics path set; the E2E asserts
 *   the rendered HTML directly.
 * - `Cache-Control: no-store` + `Referrer-Policy: no-referrer` are carried
 *   by the nitro route rules for `/marketing/**` (vite.config.ts — the
 *   renderer does not forward SSR-set headers).
 */
import { createFileRoute } from "@tanstack/react-router";

import { getWithdrawalPageView } from "../../server/marketing/withdraw-page";

export const Route = createFileRoute("/marketing/withdraw")({
  validateSearch: (search: Record<string, unknown>) => ({
    token: typeof search.token === "string" ? search.token : undefined,
  }),
  loaderDeps: ({ search }) => ({ token: search.token }),
  loader: async ({ deps }) => {
    return getWithdrawalPageView({ data: { token: deps.token } });
  },
  component: WithdrawPage,
  head: () => ({
    meta: [
      { title: "Withdraw marketing consent — Toddlebook" },
      {
        name: "description",
        content: "Withdraw marketing data consent without signing in.",
      },
    ],
  }),
});

function WithdrawPage() {
  const view = Route.useLoaderData();

  if (!view.active) {
    // Inert before activation — no marketing surface exists yet.
    return (
      <main className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center gap-4 px-4 py-10">
        <h1 className="font-[family-name:var(--font-display)] text-xl font-extrabold text-stone-900">
          Withdraw marketing consent
        </h1>
        <p className="text-sm text-stone-700">
          This page is not available right now.
        </p>
        <p className="text-xs text-stone-500">
          <a href="/" className="underline underline-offset-2">
            Back to Toddlebook
          </a>
        </p>
      </main>
    );
  }

  if (view.tokenState === "invalid") {
    return (
      <main className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center gap-4 px-4 py-10">
        <h1 className="font-[family-name:var(--font-display)] text-xl font-extrabold text-stone-900">
          Withdraw marketing consent
        </h1>
        <p className="text-sm text-stone-700">
          This withdrawal link is not valid or has expired. Links work once and
          for 30 days after they are created. A current link is available in
          Settings after signing in.
        </p>
        <p className="text-xs text-stone-500">
          <a href="/" className="underline underline-offset-2">
            Back to Toddlebook
          </a>
        </p>
      </main>
    );
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center gap-4 px-4 py-10">
      <h1 className="font-[family-name:var(--font-display)] text-xl font-extrabold text-stone-900">
        Withdraw marketing consent
      </h1>
      <p className="text-sm text-stone-700">
        This will withdraw consent to use that account&rsquo;s care-routine data
        for optional product suggestions. Nothing is withdrawn until you confirm
        below; you can grant consent again later in Settings.
      </p>
      <p className="text-xs text-stone-500">
        No sign-in is required. This link works once.
      </p>
      <form
        method="post"
        action="/marketing/withdraw"
        className="flex flex-col gap-3"
      >
        <input
          type="hidden"
          name="token"
          value={Route.useSearch().token ?? ""}
        />
        <button
          type="submit"
          className="self-start rounded-lg border border-[--color-control-line] bg-white px-4 py-2 text-sm font-semibold text-stone-800 hover:bg-stone-50"
        >
          Confirm withdrawal
        </button>
      </form>
      <p className="text-xs text-stone-500">
        <a href="/" className="underline underline-offset-2">
          Back to Toddlebook
        </a>
      </p>
    </main>
  );
}

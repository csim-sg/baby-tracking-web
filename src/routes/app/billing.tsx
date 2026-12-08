/**
 * /app/billing — Cloud-only subscription, Checkout, and Billing Portal page
 * (issue #30; AC-09, AC-10, AC-11, AC-12; FR-26, FR-27, FR-28, FR-29, FR-31,
 * FR-32, FR-33, FR-34).
 *
 * Self-host never reaches this route: `digital-gate-middleware.ts` and
 * `getBillingStatusFn` return 404 outside cloud mode without reading Stripe.
 *
 * On Stripe Checkout return (`?checkout=success&session_id=…`), the page
 * strips `session_id` from the browser URL immediately (FR-38 URL/referrer
 * hygiene) and invokes `verifyCheckoutReturnFn` (POST, same-origin) to verify
 * session ownership and reconcile the mirror before displaying active access.
 *
 * Policy copy follows founder decisions (OD-01/OD-02) and issue #30
 * guardrails: one cloud plan, paid-period access after cancellation,
 * seven-day failed-renewal grace, locked/non-paying state with no
 * post-subscription read-only or reopen promise, case-by-case refunds, no
 * trials/annual/localized plans/automatic refunds, and no GST/tax text.
 *
 * The price is never typed here: every amount and billing cadence is rendered
 * from `CLOUD_PLAN_COPY`, the same contract the server verifies the Stripe
 * Price against before creating a Checkout session (`plan-contract.ts`).
 *
 * Issue #40 links `/pricing`, `/privacy`, `/terms` and `/support` from this
 * page (and the /app shell/settings) before live charging. On this page those
 * four links render above Subscribe. Strategist-authored public copy is not
 * rewritten here.
 */
import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

import type { BillingStatusView } from "../../server/billing/checkout-portal";
import {
  createCheckoutSessionFn,
  createPortalSessionFn,
  getBillingStatusFn,
  verifyCheckoutReturnFn,
} from "../../server/billing/fns";
import { CLOUD_PLAN_COPY } from "../../server/billing/plan-contract";
import { envelopeMessage } from "../-auth-ui";

type BillingSearch = {
  checkout?: "success" | "canceled";
  session_id?: string;
};

export const Route = createFileRoute("/app/billing")({
  head: () => ({ meta: [{ title: "Billing — Toddlebook" }] }),
  validateSearch: (search: Record<string, unknown>): BillingSearch => ({
    checkout:
      search.checkout === "success" || search.checkout === "canceled"
        ? search.checkout
        : undefined,
    session_id:
      typeof search.session_id === "string" && search.session_id.length > 0
        ? search.session_id
        : undefined,
  }),
  loader: () => getBillingStatusFn(),
  component: BillingPage,
});

function formatBillingDate(iso: string | null): string | null {
  if (!iso) {
    return null;
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return new Intl.DateTimeFormat("en-SG", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(date);
}

type ReturnBanner =
  | { tone: "info" | "success" | "error"; text: string; showDashboardLink?: boolean }
  | null;

function BillingPage() {
  const initial = Route.useLoaderData();
  const { checkout, session_id: sessionId } = Route.useSearch();

  const [status, setStatus] = useState<BillingStatusView | null>(
    initial.ok ? initial.data : null,
  );
  const [error, setError] = useState<string | null>(
    initial.ok ? null : initial.error.message,
  );
  const [returnBanner, setReturnBanner] = useState<ReturnBanner>(() => {
    if (checkout === "canceled") {
      return {
        tone: "info",
        text: "Checkout was canceled. No charge was made.",
      };
    }
    if (checkout === "success" && sessionId) {
      return {
        tone: "info",
        text: "Confirming your subscription with Stripe…",
      };
    }
    return null;
  });
  const [pendingAction, setPendingAction] = useState<
    "checkout" | "portal" | "verify" | null
  >(null);

  const initialReturnRef = useRef({ checkout, sessionId });
  const verifiedRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const { checkout: initialCheckout, sessionId: initialSessionId } =
      initialReturnRef.current;
    if (
      initialCheckout !== "success" ||
      !initialSessionId ||
      verifiedRef.current
    ) {
      return () => {
        mountedRef.current = false;
      };
    }
    verifiedRef.current = true;
    // Remove Stripe's session_id from the address bar so it does not linger in
    // browser history or referrers (FR-38). Because this effect is mount-only,
    // TanStack Router observing replaceState does not cancel verification.
    if (typeof window !== "undefined") {
      window.history.replaceState(null, "", "/app/billing?checkout=success");
    }

    setPendingAction("verify");
    setError(null);
    verifyCheckoutReturnFn({ data: { sessionId: initialSessionId } })
      .then((result) => {
        if (!mountedRef.current) {
          return;
        }
        if (result.ok) {
          setStatus(result.data.status);
          if (result.data.outcome === "activated") {
            setReturnBanner({
              tone: "success",
              text: "Your cloud subscription is active. You now have full access to your digital care logs.",
              showDashboardLink: true,
            });
          } else if (result.data.outcome === "expired") {
            setReturnBanner({
              tone: "info",
              text: "That checkout session expired before payment completed. Start a new checkout below.",
            });
          } else {
            setReturnBanner({
              tone: "info",
              text: "Your payment is still processing. Refresh this page in a moment once Stripe confirms it.",
            });
          }
        } else {
          setReturnBanner({
            tone: "error",
            text: result.error.message,
          });
        }
      })
      .catch((caught) => {
        if (mountedRef.current) {
          setReturnBanner({
            tone: "error",
            text: envelopeMessage(
              caught,
              "Could not confirm checkout right now. Refresh in a moment.",
            ),
          });
        }
      })
      .finally(() => {
        if (mountedRef.current) {
          setPendingAction(null);
        }
      });

    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function refreshStatus(): Promise<void> {
    try {
      const next = await getBillingStatusFn();
      if (next.ok) {
        setStatus(next.data);
        setError(null);
      } else {
        setError(next.error.message);
      }
    } catch (caught) {
      setError(envelopeMessage(caught, "Could not load billing status."));
    }
  }

  async function onStartCheckout() {
    setPendingAction("checkout");
    setError(null);
    try {
      const result = await createCheckoutSessionFn();
      if (result.ok) {
        window.location.assign(result.data.url);
        return;
      }
      // Duplicate active/trialing/past_due subscription: route straight to the
      // Stripe Billing Portal when the server minted a Portal URL (FR-32/AC-09).
      if (
        result.error.code === "CONFLICT" &&
        result.error.fields?.action === "portal"
      ) {
        const portalUrl = result.error.fields.portalUrl;
        if (portalUrl) {
          window.location.assign(portalUrl);
          return;
        }
        setError(result.error.message);
        await refreshStatus();
        return;
      }
      setError(result.error.message);
    } catch (caught) {
      setError(
        envelopeMessage(caught, "Could not start Checkout. Try again."),
      );
    } finally {
      setPendingAction(null);
    }
  }

  async function onOpenPortal() {
    setPendingAction("portal");
    setError(null);
    try {
      const result = await createPortalSessionFn({
        data: { returnPath: "/app/billing" },
      });
      if (result.ok) {
        window.location.assign(result.data.url);
        return;
      }
      setError(result.error.message);
    } catch (caught) {
      setError(
        envelopeMessage(
          caught,
          "Could not open the Billing Portal. Try again.",
        ),
      );
    } finally {
      setPendingAction(null);
    }
  }

  const periodEndLabel = formatBillingDate(status?.currentPeriodEnd ?? null);
  const graceEndLabel = formatBillingDate(status?.graceEndsAt ?? null);
  const statusKind = deriveUiState(status);

  return (
    <div className="flex flex-col gap-8">
      <section aria-labelledby="billing-heading" className="flex flex-col gap-2">
        <h1
          id="billing-heading"
          className="font-display text-xl font-extrabold text-stone-900"
        >
          Billing &amp; subscription
        </h1>
        <p className="text-sm text-stone-600">
          Cloud digital care-log plan:{" "}
          <strong>{CLOUD_PLAN_COPY.perPeriod}</strong>, billed{" "}
          {CLOUD_PLAN_COPY.cadence} through Stripe.
        </p>
      </section>

      {returnBanner && (
        <div className="flex flex-col gap-3">
          <BillingNotice tone={returnBanner.tone}>
            {returnBanner.text}
          </BillingNotice>
          {returnBanner.showDashboardLink && (
            <div>
              <a
                href="/app"
                className="inline-flex min-h-11 items-center rounded-lg bg-ui-green px-4 py-2.5 text-sm font-semibold text-white hover:opacity-90"
              >
                Go to Dashboard
              </a>
            </div>
          )}
        </div>
      )}

      {error && <BillingNotice tone="error">{error}</BillingNotice>}

      {/* Checkout leaves for Stripe from Subscribe; these four links come first. */}
      <section
        aria-labelledby="billing-disclosures-heading"
        className="flex flex-col gap-3 rounded-xl border border-line bg-white p-5"
      >
        <h2
          id="billing-disclosures-heading"
          className="font-display text-lg font-extrabold text-stone-900"
        >
          Policies and support
        </h2>
        <p className="text-sm text-stone-600">
          Read these pages before subscribing. They cover the initial launch
          price, privacy notice, terms, refunds, merchant details and how to
          contact support.
        </p>
        <nav
          aria-label="Billing disclosures"
          className="flex flex-wrap gap-x-4 gap-y-2 text-sm"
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
        </nav>
      </section>

      {status && (
        <section
          aria-labelledby="plan-status-heading"
          className="flex flex-col gap-4 rounded-xl border border-line bg-white p-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2
              id="plan-status-heading"
              className="font-display text-lg font-extrabold text-stone-900"
            >
              Current plan
            </h2>
            <StatusBadge state={statusKind} />
          </div>

          {statusKind === "not_subscribed" && (
            <>
              <p className="text-sm text-stone-700">
                An active cloud subscription (
                <strong>{CLOUD_PLAN_COPY.perPeriod}</strong>) is required to
                create and view digital care logs. The printable 24-hour sheet
                on the{" "}
                <a
                  href="/"
                  className="font-medium text-ui-green underline-offset-2 hover:underline"
                >
                  home page
                </a>{" "}
                remains free without an account.
              </p>
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={onStartCheckout}
                  disabled={pendingAction !== null}
                  className="min-h-11 cursor-pointer rounded-lg bg-ui-green px-4 py-2.5 text-sm font-semibold text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ui-green disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {pendingAction === "checkout"
                    ? "Opening Stripe Checkout…"
                    : `Subscribe — ${CLOUD_PLAN_COPY.perPeriodCompact}`}
                </button>
              </div>
              <p className="text-xs text-ui-ink">
                You will complete payment on Stripe-hosted Checkout. Card
                details never touch Toddlebook.
              </p>
            </>
          )}

          {statusKind === "incomplete" && (
            <>
              <p className="text-sm text-stone-700">
                Your previous checkout did not finish activating a subscription.
                Start a new Stripe Checkout session below for{" "}
                <strong>{CLOUD_PLAN_COPY.perPeriod}</strong>.
              </p>
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={onStartCheckout}
                  disabled={pendingAction !== null}
                  className="min-h-11 cursor-pointer rounded-lg bg-ui-green px-4 py-2.5 text-sm font-semibold text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ui-green disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {pendingAction === "checkout"
                    ? "Opening Stripe Checkout…"
                    : `Subscribe — ${CLOUD_PLAN_COPY.perPeriodCompact}`}
                </button>
              </div>
              <p className="text-xs text-ui-ink">
                Payment is handled on Stripe-hosted Checkout. Card details never
                touch Toddlebook.
              </p>
            </>
          )}

          {statusKind === "active" && (
            <>
              <p className="text-sm text-stone-700">
                Your cloud subscription is active at{" "}
                <strong>{CLOUD_PLAN_COPY.perPeriod}</strong>.
                {periodEndLabel
                  ? ` Your current paid period ends on ${periodEndLabel} (UTC).`
                  : ""}
              </p>
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={onOpenPortal}
                  disabled={pendingAction !== null}
                  className="min-h-11 cursor-pointer rounded-lg bg-ui-green px-4 py-2.5 text-sm font-semibold text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ui-green disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {pendingAction === "portal"
                    ? "Opening Billing Portal…"
                    : "Manage billing in Stripe"}
                </button>
              </div>
              <p className="text-xs text-ui-ink">
                Use the Stripe Billing Portal to update your payment method,
                view invoices and receipts, or cancel at the end of your current
                paid period.
              </p>
            </>
          )}

          {statusKind === "canceling" && (
            <>
              <div
                role="status"
                className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-900"
              >
                Cancellation is scheduled for the end of your paid period
                {periodEndLabel ? ` (${periodEndLabel} UTC)` : ""}. You keep
                full access — including history, filled printing, and JSON
                export — until your paid period ends. After that date without an
                active subscription, sign-in and account access will be
                unavailable.
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={onOpenPortal}
                  disabled={pendingAction !== null}
                  className="min-h-11 cursor-pointer rounded-lg border border-control-line bg-white px-4 py-2.5 text-sm font-semibold text-stone-800 hover:bg-stone-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ui-green disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {pendingAction === "portal"
                    ? "Opening Billing Portal…"
                    : "Manage billing in Stripe"}
                </button>
                <a
                  href="/app/settings"
                  className="text-sm font-medium text-ui-green underline-offset-2 hover:underline"
                >
                  Export your data in Settings
                </a>
              </div>
            </>
          )}

          {statusKind === "past_due_grace" && (
            <>
              <div
                role="alert"
                className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2.5 text-sm text-amber-950"
              >
                <strong>Renewal payment failed.</strong> Full access continues
                during the 7-day failed-renewal grace period
                {graceEndLabel ? ` (through ${graceEndLabel} UTC)` : ""}. Update
                your payment method in the Stripe Billing Portal before the
                grace period ends; once grace ends without payment, your account
                becomes locked/non-paying and sign-in will be unavailable.
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={onOpenPortal}
                  disabled={pendingAction !== null}
                  className="min-h-11 cursor-pointer rounded-lg bg-ui-green px-4 py-2.5 text-sm font-semibold text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ui-green disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {pendingAction === "portal"
                    ? "Opening Billing Portal…"
                    : "Update payment method in Stripe"}
                </button>
              </div>
            </>
          )}
        </section>
      )}

      <section
        aria-labelledby="billing-policy-heading"
        className="flex flex-col gap-3 rounded-xl border border-line bg-white p-5"
      >
        <h2
          id="billing-policy-heading"
          className="font-display text-lg font-extrabold text-stone-900"
        >
          How cloud billing works
        </h2>
        <dl className="flex flex-col gap-3 text-sm text-stone-700">
          <div>
            <dt className="font-semibold text-stone-900">Plan and payment</dt>
            <dd className="mt-0.5 text-stone-600">
              One {CLOUD_PLAN_COPY.cadence} cloud plan at{" "}
              {CLOUD_PLAN_COPY.perPeriodCompact}, billed{" "}
              {CLOUD_PLAN_COPY.cadence} through Stripe. Card details are entered
              only on Stripe-hosted Checkout and Billing Portal pages.
            </dd>
          </div>
          <div>
            <dt className="font-semibold text-stone-900">
              Cancellation and paid-period access
            </dt>
            <dd className="mt-0.5 text-stone-600">
              You may cancel at any time in the Stripe Billing Portal.
              Cancellation takes effect at the end of your current paid period;
              full access (including logs, history, filled printing, and JSON
              export) continues until that paid period ends. Subscription
              cancellation is separate from immediate account deletion.
            </dd>
          </div>
          <div>
            <dt className="font-semibold text-stone-900">
              Failed renewal payments (7-day grace)
            </dt>
            <dd className="mt-0.5 text-stone-600">
              If a {CLOUD_PLAN_COPY.cadence} renewal payment fails, full access
              continues for 7 days from the first failed renewal payment while
              you update your payment method in the Stripe Billing Portal.
            </dd>
          </div>
          <div>
            <dt className="font-semibold text-stone-900">
              After access ends (locked/non-paying)
            </dt>
            <dd className="mt-0.5 text-stone-600">
              Once your paid period or 7-day failed-renewal grace ends without
              an active subscription, your account enters the locked/non-paying
              state: sign-in is unavailable and existing sessions end. There is
              no post-subscription read-only access and no self-service reopen
              path — export a JSON copy from{" "}
              <a
                href="/app/settings"
                className="font-medium text-ui-green underline-offset-2 hover:underline"
              >
                Settings
              </a>{" "}
              before your access ends if you want a local copy.
            </dd>
          </div>
          <div>
            <dt className="font-semibold text-stone-900">Refunds</dt>
            <dd className="mt-0.5 text-stone-600">
              Refunds are considered case by case; automatic refunds and
              proration are not offered.
            </dd>
          </div>
        </dl>
      </section>
    </div>
  );
}

function BillingNotice({
  tone,
  children,
}: {
  tone: "info" | "success" | "error";
  children: string;
}) {
  const toneClass =
    tone === "error"
      ? "border-red-200 bg-red-50 text-red-800"
      : tone === "success"
        ? "border-active-line bg-active-wash text-active-green"
        : "border-stone-200 bg-stone-50 text-stone-700";
  return (
    <p
      role={tone === "error" ? "alert" : "status"}
      className={`rounded-lg border px-3 py-2 text-sm ${toneClass}`}
    >
      {children}
    </p>
  );
}

type UiBillingState =
  | "not_subscribed"
  | "incomplete"
  | "active"
  | "canceling"
  | "past_due_grace";

function deriveUiState(status: BillingStatusView | null): UiBillingState {
  if (!status || status.accessKind === "billing_only") {
    return status?.subscriptionStatus === "incomplete"
      ? "incomplete"
      : "not_subscribed";
  }
  if (status.subscriptionStatus === "past_due") {
    return "past_due_grace";
  }
  if (status.cancelAtPeriodEnd) {
    return "canceling";
  }
  return "active";
}

function StatusBadge({ state }: { state: UiBillingState }) {
  switch (state) {
    case "active":
      return (
        <span className="rounded-full border border-active-line bg-active-wash px-2.5 py-0.5 text-xs font-semibold text-active-green">
          Active
        </span>
      );
    case "canceling":
      return (
        <span className="rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-xs font-semibold text-amber-900">
          Canceling at period end
        </span>
      );
    case "past_due_grace":
      return (
        <span className="rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-xs font-semibold text-amber-950">
          Payment failed — 7-day grace
        </span>
      );
    case "incomplete":
      return (
        <span className="rounded-full border border-stone-300 bg-stone-100 px-2.5 py-0.5 text-xs font-semibold text-stone-700">
          Checkout incomplete
        </span>
      );
    case "not_subscribed":
      return (
        <span className="rounded-full border border-stone-300 bg-stone-100 px-2.5 py-0.5 text-xs font-semibold text-stone-700">
          Not subscribed
        </span>
      );
  }
}

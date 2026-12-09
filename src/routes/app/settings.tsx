/**
 * /app settings (issue #24; export control added by issue #28; account
 * deletion added by issue #31; billing link added by issue #30; marketing
 * consent control added by issue #53; S4 suggestion card added by issue
 * #61): the account-settings entry point — account email display, password
 * change (atomic credential write + full session revocation), sign-out,
 * sign-out-all (FR-08/FR-11), the JSON data export link (FR-35;
 * `account.export`), the link to the cloud-only billing page `/app/billing`
 * (rendered only while the app gate reports `billingEnabled`; FR-26),
 * re-authenticated immediate account deletion (FR-10/FR-37; `account.delete`),
 * the OPTIONAL marketing-data consent control (FR-12/FR-16) and the OPTIONAL
 * at-most-one product-suggestion card (FR-13a/FR-15), both of which render
 * only while `MARKETING_ENABLED` is on (cloud mode) and, for the card, only
 * for a granted account; the flag is absent/false by default, so these
 * slices ship inert.
 */
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";

import {
  deleteAccountFn,
  getAccountDeleteContextFn,
  type AccountDeleteContext,
} from "../../server/auth/account-delete-fns";
import {
  getAppGate,
  signOut,
  signOutAll,
  changePassword,
} from "../../server/auth/fns";
import {
  getAnalyticsConsent,
  setAnalyticsConsent,
} from "../../server/analytics-consent-fns";
import {
  getMarketingSettings,
  grantMarketingConsent,
} from "../../server/marketing/settings-fns";
import {
  SUGGESTION_CARD_DISCLAIMER,
  SUGGESTION_CARD_TITLE,
} from "../../server/marketing/suggestion-copy";
import { envelopeMessage, Field, Notice, SubmitButton } from "../-auth-ui";

export const Route = createFileRoute("/app/settings")({
  head: () => ({ meta: [{ title: "Account settings — Toddlebook" }] }),
  loader: async () => {
    const gate = await getAppGate();
    const deleteContext = await getAccountDeleteContextFn();
    // Marketing consent control (issue #53). While MARKETING_ENABLED is
    // absent/false this returns { enabled: false } WITHOUT any session or
    // store read, and the marketing section below is not rendered at all
    // (ADR-003 acceptance condition 2: inert before activation).
    const marketing = await getMarketingSettings();
    const analytics = await getAnalyticsConsent();
    return { gate, deleteContext, marketing, analytics };
  },
  component: SettingsPage,
});

function SettingsPage() {
  const { gate, deleteContext, marketing, analytics } = Route.useLoaderData();
  const session = gate.kind === "ok" ? gate.session : null;

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [fields, setFields] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  const [pending, setPending] = useState(false);
  const [signOutNotice, setSignOutNotice] = useState<string | null>(null);

  if (!session) {
    // The layout gate guarantees a session; this is a type-narrowing fallback.
    return <Notice tone="error">Not signed in.</Notice>;
  }

  async function onChangePassword(event: React.FormEvent) {
    event.preventDefault();
    setPending(true);
    setFields({});
    setMessage(null);
    setChanged(false);
    try {
      const result = await changePassword({
        data: { currentPassword, newPassword },
      });
      if (result.ok) {
        // Every session was revoked in the same transaction as the password
        // change: the current cookie is dead, so the user must sign in
        // again. Full-document navigation (FR-03).
        window.location.assign("/sign-in?return=%2Fapp");
        return;
      }
      setFields(result.error.fields ?? {});
      setMessage(result.error.message);
    } catch (error) {
      setMessage(envelopeMessage(error, "Could not change password."));
    } finally {
      setPending(false);
    }
  }

  async function onSignOut(event: React.FormEvent) {
    event.preventDefault();
    setPending(true);
    try {
      await signOut();
      window.location.assign("/");
    } catch (error) {
      setSignOutNotice(envelopeMessage(error, "Sign-out failed. Try again."));
      setPending(false);
    }
  }

  async function onSignOutAll(event: React.FormEvent) {
    event.preventDefault();
    setPending(true);
    try {
      await signOutAll();
      window.location.assign("/");
    } catch (error) {
      setSignOutNotice(envelopeMessage(error, "Sign-out failed. Try again."));
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col gap-8">
      <section
        aria-labelledby="account-heading"
        className="flex flex-col gap-2"
      >
        <h1
          id="account-heading"
          className="font-[family-name:var(--font-display)] text-xl font-extrabold text-stone-900"
        >
          Account
        </h1>
        <p className="text-sm text-stone-700">
          {session.user.email}
          {gate.kind === "ok" &&
            gate.verificationRequired &&
            (session.user.emailVerified ? (
              <span className="ml-2 rounded-full border border-[--color-active-line] bg-[--color-active-wash] px-2 py-0.5 text-xs font-medium text-[--color-active-green]">
                verified
              </span>
            ) : null)}
        </p>
      </section>

      <section
        aria-labelledby="password-heading"
        className="flex flex-col gap-4"
      >
        <h2
          id="password-heading"
          className="font-[family-name:var(--font-display)] text-lg font-extrabold text-stone-900"
        >
          Change password
        </h2>
        <p className="text-sm text-stone-600">
          Changing your password signs you out on every device.
        </p>
        <form
          onSubmit={onChangePassword}
          className="flex max-w-sm flex-col gap-4"
          noValidate
        >
          <Field
            label="Current password"
            name="current-password"
            type="password"
            value={currentPassword}
            onChange={setCurrentPassword}
            error={fields.currentPassword}
            autoComplete="current-password"
            required
          />
          <Field
            label="New password"
            name="settings-new-password"
            type="password"
            value={newPassword}
            onChange={setNewPassword}
            error={fields.newPassword}
            autoComplete="new-password"
            required
          />
          <p className="text-xs text-ui-ink">12–128 characters.</p>
          {message && <Notice tone="error">{message}</Notice>}
          <SubmitButton pending={pending}>Change password</SubmitButton>
        </form>
      </section>

      <section aria-labelledby="export-heading" className="flex flex-col gap-4">
        <h2
          id="export-heading"
          className="font-[family-name:var(--font-display)] text-lg font-extrabold text-stone-900"
        >
          Export your data
        </h2>
        <p className="text-sm text-stone-600">
          Download a JSON copy of your account email, children, templates, logs
          and entries.
        </p>
        <div>
          <a
            href="/app/settings/export"
            className="inline-block rounded-lg border border-[--color-control-line] bg-white min-h-11 px-4 py-2 text-sm font-semibold text-stone-800 hover:bg-stone-50"
          >
            Download export (JSON)
          </a>
        </div>
        <p className="text-xs text-ui-ink">
          The file is generated fresh on each download and is never cached.
        </p>
      </section>

      {gate.kind === "ok" && gate.billingEnabled && (
        <section
          aria-labelledby="settings-billing-heading"
          className="flex flex-col gap-3"
        >
          <h2
            id="settings-billing-heading"
            className="font-[family-name:var(--font-display)] text-lg font-extrabold text-stone-900"
          >
            Billing &amp; subscription
          </h2>
          <p className="text-sm text-stone-600">
            View your cloud plan status, subscribe, update your payment method,
            view invoices, or cancel at period end.
          </p>
          <div>
            <a
              href="/app/billing"
              className="inline-block rounded-lg border border-control-line bg-white min-h-11 px-4 py-2 text-sm font-semibold text-stone-800 hover:bg-stone-50"
            >
              Manage billing
            </a>
          </div>
        </section>
      )}

      <section
        aria-labelledby="settings-disclosures-heading"
        className="flex flex-col gap-3"
      >
        <h2
          id="settings-disclosures-heading"
          className="font-[family-name:var(--font-display)] text-lg font-extrabold text-stone-900"
        >
          Policies and support
        </h2>
        <p className="text-sm text-stone-600">
          Pricing, privacy notice, terms, refunds, merchant details and support
          contacts.
        </p>
        <nav
          aria-label="Policies and support"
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

      {analytics.enabled && <AnalyticsConsentSection analytics={analytics} />}

      {marketing.enabled && <MarketingConsentSection marketing={marketing} />}

      <section
        aria-labelledby="sessions-heading"
        className="flex flex-col gap-4"
      >
        <h2
          id="sessions-heading"
          className="font-[family-name:var(--font-display)] text-lg font-extrabold text-stone-900"
        >
          Sessions
        </h2>
        {signOutNotice && <Notice tone="error">{signOutNotice}</Notice>}
        <div className="flex flex-wrap gap-2">
          <form onSubmit={onSignOut}>
            <button
              type="submit"
              disabled={pending}
              className="rounded-lg border border-[--color-control-line] bg-white min-h-11 px-4 py-2 text-sm font-semibold text-stone-800 hover:bg-stone-50 disabled:opacity-60"
            >
              Sign out
            </button>
          </form>
          <form onSubmit={onSignOutAll}>
            <button
              type="submit"
              disabled={pending}
              className="rounded-lg border border-[--color-control-line] bg-white min-h-11 px-4 py-2 text-sm font-semibold text-stone-800 hover:bg-stone-50 disabled:opacity-60"
            >
              Sign out everywhere
            </button>
          </form>
        </div>
        <p className="text-xs text-ui-ink">
          “Sign out everywhere” revokes every session on every device.
        </p>
      </section>

      {deleteContext && <DeleteAccountSection context={deleteContext} />}
    </div>
  );
}

/**
 * Re-authenticated immediate account deletion section (issue #31;
 * FR-10/FR-11/FR-37; AC-12/AC-14).
 *
 * Requires typing "DELETE" and recent re-authentication (either a password
 * entered here or a session authenticated within the previous 15 minutes).
 * In cloud mode, any non-terminal Stripe subscription is cancelled first and
 * cancellation failure aborts with zero local deletion; in self-host mode,
 * deletion runs locally with no Stripe requirement and warns that operator-
 * held backups are not reached.
 */
function DeleteAccountSection({ context }: { context: AccountDeleteContext }) {
  const [confirm, setConfirm] = useState("");
  const [password, setPassword] = useState("");
  const [fields, setFields] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function onDeleteAccount(event: React.FormEvent) {
    event.preventDefault();
    setPending(true);
    setFields({});
    setMessage(null);
    try {
      const payload: { confirm: string; password?: string } = { confirm };
      if (password.length > 0) {
        payload.password = password;
      }
      const result = await deleteAccountFn({ data: payload });
      if (result.ok) {
        // Full-document navigation to `/` after server-side deletion and
        // cookie clearing (FR-03/FR-10).
        window.location.assign("/");
        return;
      }
      setFields(result.error.fields ?? {});
      setMessage(result.error.message);
    } catch (error) {
      setMessage(
        envelopeMessage(error, "Could not delete your account. Try again."),
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <section
      aria-labelledby="delete-account-heading"
      className="flex flex-col gap-4 rounded-lg border border-red-200 bg-red-50/40 p-5"
    >
      <h2
        id="delete-account-heading"
        className="font-[family-name:var(--font-display)] text-lg font-extrabold text-red-900"
      >
        Delete account
      </h2>
      <p className="text-sm text-stone-700">
        Permanently delete your account, child profiles, templates, day logs,
        care entries, and active sessions immediately. This cannot be undone.
      </p>
      {context.isSelfHost ? (
        <p className="text-xs text-stone-600">
          Self-host notice: deleting your account removes primary database rows
          immediately, but cannot reach backups controlled by your self-host
          operator.
        </p>
      ) : (
        <p className="text-xs text-stone-600">
          {context.hasNonTerminalSubscription
            ? "Your active subscription will be cancelled first; if cancellation fails, no account data is deleted. "
            : ""}
          Weekly cloud backups remain stored in Singapore for 14 days.
        </p>
      )}
      <form
        onSubmit={onDeleteAccount}
        className="flex max-w-sm flex-col gap-4"
        noValidate
      >
        <Field
          label='Type "DELETE" to confirm'
          name="delete-account-confirm"
          type="text"
          value={confirm}
          onChange={setConfirm}
          error={fields.confirm}
          autoComplete="off"
          required
        />
        <Field
          label={
            context.recentlyAuthenticated
              ? "Current password (optional — signed in within 15 minutes)"
              : "Current password (required)"
          }
          name="delete-account-password"
          type="password"
          value={password}
          onChange={setPassword}
          error={fields.password}
          autoComplete="current-password"
          required={!context.recentlyAuthenticated}
        />
        {message && <Notice tone="error">{message}</Notice>}
        <div>
          <button
            type="submit"
            disabled={pending}
            className="rounded-lg bg-red-700 min-h-11 px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-60"
          >
            {pending ? "Deleting account…" : "Delete account permanently"}
          </button>
        </div>
      </form>
    </section>
  );
}

/**
 * Optional page-view analytics (issue #63). Cloud only. Unchecked until the
 * account has granted consent. Changing it never blocks the rest of
 * settings: a failed save shows an error and leaves the account usable.
 */
function AnalyticsConsentSection({
  analytics,
}: {
  analytics: Extract<
    Awaited<ReturnType<typeof getAnalyticsConsent>>,
    { enabled: true }
  >;
}) {
  const [granted, setGranted] = useState(analytics.granted);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onToggle(next: boolean) {
    setPending(true);
    setError(null);
    setGranted(next);
    try {
      const result = await setAnalyticsConsent({ data: { granted: next } });
      if (result.ok) {
        window.location.assign("/app/settings");
        return;
      }
      setGranted(analytics.granted);
      setError(result.error.message);
    } catch (caught) {
      setGranted(analytics.granted);
      setError(envelopeMessage(caught, "Could not save your choice."));
    } finally {
      setPending(false);
    }
  }

  return (
    <section
      aria-labelledby="analytics-heading"
      className="flex flex-col gap-3"
    >
      <h2
        id="analytics-heading"
        className="font-[family-name:var(--font-display)] text-lg font-extrabold text-stone-900"
      >
        Page-view analytics
      </h2>
      <p className="text-sm text-stone-600">
        Optional. When checked, cloud pages may load Google Analytics to count
        page views. Unchecking stops that. Toddlebook stays fully usable either
        way, including this page.
      </p>
      {analytics.unavailable && (
        <Notice tone="error">
          Analytics preferences are temporarily unavailable. You can keep using
          Toddlebook and try again later.
        </Notice>
      )}
      {error && <Notice tone="error">{error}</Notice>}
      <label className="flex min-h-11 items-start gap-3 text-sm text-stone-800">
        <input
          type="checkbox"
          name="analyticsConsent"
          checked={granted}
          disabled={pending || analytics.unavailable}
          onChange={(event) => {
            void onToggle(event.target.checked);
          }}
          className="mt-1 size-4 shrink-0"
        />
        <span>Allow page-view analytics</span>
      </label>
    </section>
  );
}

/**
 * The marketing-data consent control (issue #53; FR-12/FR-16). Rendered
 * ONLY when the server reported `enabled: true` (the flag-on state): while
 * `MARKETING_ENABLED` is absent/false this component never mounts and no
 * consent surface exists (ADR-003 acceptance condition 2).
 *
 * Grant is an affirmative purpose-specific action recorded under the active
 * text version; withdrawal always goes through the login-free token flow
 * (`GET` confirmation + `POST`), so this control only opens that flow. A
 * `stale_version` state shows as not consented: a grant recorded under an
 * older text version is not consent until re-granted.
 */
function MarketingConsentSection({
  marketing,
}: {
  marketing: Extract<
    Awaited<ReturnType<typeof getMarketingSettings>>,
    { enabled: true }
  >;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const consented = marketing.state === "granted";
  const available =
    marketing.state !== "unavailable" && marketing.state !== "granted";

  async function onGrant(event: React.FormEvent) {
    event.preventDefault();
    setPending(true);
    setError(null);
    try {
      const result = await grantMarketingConsent();
      if (result.ok) {
        if (!result.data.applied) {
          // Flag turned off between render and submit: stay silent and
          // reload so the section disappears (non-committal no-op).
          window.location.reload();
          return;
        }
        // Full-document reload so the section reflects the appended event.
        window.location.reload();
        return;
      }
      setError(result.error.message);
    } catch (caught) {
      setError(envelopeMessage(caught, "Could not save your choice."));
    } finally {
      setPending(false);
    }
  }

  return (
    <section
      aria-labelledby="marketing-heading"
      className="flex flex-col gap-4"
    >
      <h2
        id="marketing-heading"
        className="font-[family-name:var(--font-display)] text-lg font-extrabold text-stone-900"
      >
        Product suggestions (optional)
      </h2>
      {error && <Notice tone="error">{error}</Notice>}
      {marketing.state === "unavailable" ? (
        <Notice tone="error">
          Preferences are temporarily unavailable. Try again later.
        </Notice>
      ) : (
        <>
          <p className="text-sm text-stone-600">{marketing.consentText}</p>
          <p className="text-xs text-ui-ink">
            Consent text version {marketing.textVersion}.
            {consented
              ? " Consent granted — you can withdraw it at any time."
              : " Currently not allowed."}
          </p>
          {consented && marketing.suggestion ? (
            <SuggestionCard suggestion={marketing.suggestion} />
          ) : null}
          {consented && marketing.withdrawToken ? (
            <div>
              <a
                href={`/marketing/withdraw?token=${encodeURIComponent(marketing.withdrawToken)}`}
                className="inline-block rounded-lg border border-[--color-control-line] bg-white min-h-11 px-4 py-2 text-sm font-semibold text-stone-800 hover:bg-stone-50"
              >
                Withdraw consent
              </a>
              <p className="mt-2 text-xs text-ui-ink">
                The withdrawal link works without signing in and can be used
                once.
              </p>
            </div>
          ) : (
            available && (
              <form onSubmit={onGrant} className="flex flex-col gap-3">
                <SubmitButton pending={pending}>
                  Allow product suggestions
                </SubmitButton>
                <p className="text-xs text-ui-ink">
                  You can withdraw this at any time from this page.
                </p>
              </form>
            )
          )}
        </>
      )}
    </section>
  );
}

/**
 * The S4 suggestion card (issue #61; FR-13a/FR-15; ADR-003 §6). Rendered
 * ONLY for an eligible granted account (the flag-on, consented state) and
 * shows the generic category and sample ONLY — no care label, count,
 * child nickname or account identifier, and no clinical wording (the copy
 * is guarded by tests/unit/marketing-suggestion-copy.test.ts).
 *
 * Deliberately NO destination link: no vendor destination has been
 * approved, and FR-14 permits but does not require linking. Adding an
 * unapproved destination would exceed this slice; the card is purely
 * informational text, so the payload carries no URL and makes no outbound
 * request at selection or render (FR-14; AC-08).
 */
function SuggestionCard({
  suggestion,
}: {
  suggestion: { category: string; sample: string };
}) {
  return (
    <div
      aria-labelledby="suggestion-heading"
      className="flex max-w-sm flex-col gap-2 rounded-lg border border-[--color-control-line] bg-white p-4"
    >
      <h3
        id="suggestion-heading"
        className="font-[family-name:var(--font-display)] text-sm font-extrabold text-stone-900"
      >
        {SUGGESTION_CARD_TITLE}
      </h3>
      <p className="text-sm text-stone-700">
        <span className="font-semibold">{suggestion.category}</span>
        {" — "}
        {suggestion.sample}
      </p>
      <p className="text-xs text-ui-ink">{SUGGESTION_CARD_DISCLAIMER}</p>
    </div>
  );
}

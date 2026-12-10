/**
 * Shared frame for the four public disclosure pages (SPEC-003 S1a/S1b,
 * issue #57). Non-route file (TanStack Router `-` prefix), the same
 * convention as -auth-ui.tsx.
 *
 * One frame, rendered from the -public-content.ts module: header with the
 * public nav landmark (cross-links between the four pages), a single main
 * landmark per page, the page-level effective date (data-effective-date, S8),
 * and a footer with the F-01 merchant facts. Claim sentences render from
 * the typed segment/link model — no raw HTML strings, no markdown, no
 * absolute URLs except typed `ext` vendor privacy links. Internal targets
 * are PublicPagePath values. Bare email addresses linkify to mailto: only
 * where the copy contains them (contained to /support by test). Plain
 * anchors — full-document loads. GTM is decided by the root pathname flag
 * (cloud public + `/app` after #63); this frame imports no digital module.
 *
 * Pending slots must stay empty after S8. Styling uses existing Tailwind
 * theme tokens; app.css is unchanged and the `/` parity surface is untouched.
 */
import type { ReactNode } from "react";

import {
  BRAND_WORDMARK,
  EFFECTIVE_DATE,
  FOOTER_MERCHANT_CLAIM,
  FOOTER_POLICY_LINKS,
  HOME_LINK_LABEL,
  NAV_ARIA_LABEL,
  PUBLIC_NAV_LINKS,
  SKIP_LINK_LABEL,
  type Claim,
  type ClaimSegment,
  type PendingSlot,
  type PublicPage,
} from "./-public-content";

const EMAIL_PATTERN = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

/** Renders a text segment, turning bare email addresses into mailto links. */
function SegmentText({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  for (const match of text.matchAll(EMAIL_PATTERN)) {
    const start = match.index ?? 0;
    if (start > lastIndex) parts.push(text.slice(lastIndex, start));
    const email = match[0];
    parts.push(
      <a
        key={email}
        href={`mailto:${email}`}
        className="text-control-green underline underline-offset-2 hover:no-underline"
      >
        {email}
      </a>,
    );
    lastIndex = start + email.length;
  }
  if (lastIndex < text.length) parts.push(text.slice(lastIndex));
  return <>{parts}</>;
}

function ClaimParagraph({ claim }: { claim: Claim }) {
  return (
    <p className="text-[15px] leading-relaxed text-stone-700">
      {claim.segments.map((segment: ClaimSegment, index: number) => {
        if (segment.kind === "link") {
          return (
            <a
              key={`${claim.id}:${index}`}
              href={segment.target}
              className="text-control-green underline underline-offset-2 hover:no-underline"
            >
              {segment.text}
            </a>
          );
        }
        if (segment.kind === "ext") {
          return (
            <a
              key={`${claim.id}:${index}`}
              href={segment.href}
              target="_blank"
              rel="noopener noreferrer"
              className="text-control-green underline underline-offset-2 hover:no-underline"
            >
              {segment.text}
            </a>
          );
        }
        return (
          <SegmentText key={`${claim.id}:${index}`} text={segment.text} />
        );
      })}
    </p>
  );
}

function PendingSlotBox({ slot }: { slot: PendingSlot }) {
  return (
    <div
      data-pending-slot={slot.id}
      className="mt-3 rounded-lg border border-dashed border-stone-300 bg-white p-4"
    >
      <p className="text-xs font-semibold tracking-wide text-chip-ink">
        {slot.label}
      </p>
      <p className="mt-1 text-sm text-stone-600">{slot.note}</p>
    </div>
  );
}

export function PublicPageFrame({ page }: { page: PublicPage }) {
  return (
    <div className="flex min-h-screen flex-col">
      <a
        href="#public-main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-10 focus:rounded-lg focus:bg-white focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-control-green focus:shadow"
      >
        {SKIP_LINK_LABEL.text}
      </a>
      <header className="border-b border-line bg-white">
        <div className="mx-auto flex w-full max-w-2xl flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-4">
          <span className="font-[family-name:var(--font-display)] text-lg font-extrabold text-stone-900">
            {BRAND_WORDMARK.text}
          </span>
          <nav aria-label={NAV_ARIA_LABEL.text}>
            <ul className="flex flex-wrap items-center gap-x-4 gap-y-1">
              {PUBLIC_NAV_LINKS.map((link) => (
                <li key={link.path}>
                  <a
                    href={link.path}
                    className="text-sm font-medium text-control-green underline-offset-2 hover:underline"
                  >
                    {link.label}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        </div>
      </header>
      <main
        id="public-main"
        tabIndex={-1}
        className="mx-auto w-full max-w-2xl flex-1 px-4 py-10"
      >
        <h1 className="font-[family-name:var(--font-display)] text-2xl font-extrabold text-stone-900">
          {page.h1.text}
        </h1>
        <p className="mt-2 text-sm text-stone-600">{page.purpose.text}</p>
        <p
          data-effective-date={EFFECTIVE_DATE.text}
          className="mt-4 text-xs font-medium text-stone-600"
        >
          {EFFECTIVE_DATE.text}
        </p>
        {page.sections.map((section) => (
          <section key={section.heading.id} className="mt-8">
            <h2 className="font-[family-name:var(--font-display)] text-base font-extrabold text-stone-900">
              {section.heading.text}
            </h2>
            <div className="mt-2 flex flex-col gap-2">
              {(section.claims ?? []).map((claim) => (
                <ClaimParagraph key={claim.id} claim={claim} />
              ))}
              {(section.pendingSlots ?? []).map((slot) => (
                <PendingSlotBox key={slot.id} slot={slot} />
              ))}
            </div>
          </section>
        ))}
      </main>
      <footer className="border-t border-line bg-white">
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-3 px-4 py-6">
          <nav
            aria-label="Policies and about"
            className="flex flex-wrap items-center gap-x-4 gap-y-1"
          >
            {FOOTER_POLICY_LINKS.map((link) => (
              <a
                key={link.path}
                href={link.path}
                className="text-sm font-medium text-control-green underline-offset-2 hover:underline"
              >
                {link.label}
              </a>
            ))}
          </nav>
          <p className="text-xs leading-relaxed text-chip-ink">
            <SegmentText text={FOOTER_MERCHANT_CLAIM.segments[0]!.text} />
          </p>
          <a
            href="/"
            className="text-sm font-medium text-control-green underline-offset-2 hover:underline"
          >
            {HOME_LINK_LABEL.text}
          </a>
        </div>
      </footer>
    </div>
  );
}

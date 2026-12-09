/**
 * /terms — public terms disclosure (SPEC-003 S1a/S1b, issue #57).
 * Copy is the Strategist-authored S1b terms body as corrected on #57
 * (rows TE-01–TE-13, TE-18–TE-20 and TE-22–TE-29 plus editorial IDs,
 * including the corrected TE-03), provenance-mapped in
 * -public-content.ts. No tax, uptime or indemnity wording is added beyond
 * the deck; TE-27 governing-law wording is draft legal text pending S6.
 * Free-surface route: no digital gate, no readiness coupling, no GTM, no
 * DB/auth/billing import.
 */
import { createFileRoute } from "@tanstack/react-router";

import { TERMS_PAGE } from "./-public-content";
import { PublicPageFrame } from "./-public-frame";

export const Route = createFileRoute("/terms")({
  component: TermsPage,
  head: () => ({
    meta: [
      { title: TERMS_PAGE.metaTitle.text },
      { name: "description", content: TERMS_PAGE.metaDescription.text },
    ],
  }),
});

function TermsPage() {
  return <PublicPageFrame page={TERMS_PAGE} />;
}

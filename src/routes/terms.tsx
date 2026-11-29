/**
 * /terms — public terms disclosure (SPEC-003 S1a, issue #57).
 * Rendered claims are limited to the founder-approved FR-05 access-policy
 * points; the full terms/obligation text is owned by SPEC-002 #40 and
 * renders as an explicit pending slot — see -public-content.ts. No tax,
 * liability or governing-law characterisation beyond the FR-03 merchant
 * facts. Free-surface route: no digital gate, no readiness coupling, no
 * GTM, no DB/auth/billing import.
 */
import { createFileRoute } from "@tanstack/react-router";

import { TERMS_PAGE } from "./-public-content";
import { PublicPageFrame } from "./-public-frame";

export const Route = createFileRoute("/terms")({
  component: TermsPage,
  head: () => ({
    meta: [
      { title: TERMS_PAGE.metaTitle },
      { name: "description", content: TERMS_PAGE.metaDescription },
    ],
  }),
});

function TermsPage() {
  return <PublicPageFrame page={TERMS_PAGE} />;
}

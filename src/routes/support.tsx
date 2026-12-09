/**
 * /support — public support disclosure (SPEC-003 S1a/S1b, issue #57).
 * Copy is the Strategist-authored S1b support page (rows SU-01–SU-09 plus
 * editorial IDs), provenance-mapped in -public-content.ts. The literal
 * support addresses render only here (containment-tested); no Discord is
 * published (FR-06) and no response-time promise is made. Free-surface
 * route: no digital gate, no readiness coupling, no GTM, no DB/auth/
 * billing import.
 */
import { createFileRoute } from "@tanstack/react-router";

import { SUPPORT_PAGE } from "./-public-content";
import { PublicPageFrame } from "./-public-frame";

export const Route = createFileRoute("/support")({
  component: SupportPage,
  head: () => ({
    meta: [
      { title: SUPPORT_PAGE.metaTitle.text },
      { name: "description", content: SUPPORT_PAGE.metaDescription.text },
    ],
  }),
});

function SupportPage() {
  return <PublicPageFrame page={SUPPORT_PAGE} />;
}

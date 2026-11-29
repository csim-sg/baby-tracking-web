/**
 * /support — public support disclosure (SPEC-003 S1a, issue #57).
 * Rendered claims are limited to the founder-approved FR-06 addresses; no
 * Discord is published (FR-06) and no response-time promise is made.
 * Free-surface route: no digital gate, no readiness coupling, no GTM, no
 * DB/auth/billing import.
 */
import { createFileRoute } from "@tanstack/react-router";

import { SUPPORT_PAGE } from "./-public-content";
import { PublicPageFrame } from "./-public-frame";

export const Route = createFileRoute("/support")({
  component: SupportPage,
  head: () => ({
    meta: [
      { title: SUPPORT_PAGE.metaTitle },
      { name: "description", content: SUPPORT_PAGE.metaDescription },
    ],
  }),
});

function SupportPage() {
  return <PublicPageFrame page={SUPPORT_PAGE} />;
}

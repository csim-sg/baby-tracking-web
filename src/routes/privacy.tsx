/**
 * /privacy — public privacy disclosure (SPEC-003 S1a, issue #57).
 * Rendered claims are limited to the founder-approved FR-12/FR-14 and
 * FR-08/FR-11 policy sources; processors, locations, backups, operator
 * access, the full notice body (#40) and the analytics runtime statement
 * (S2/#54) render as explicit pending slots — see -public-content.ts.
 * Free-surface route: no digital gate, no readiness coupling, no GTM, no
 * DB/auth/billing import.
 */
import { createFileRoute } from "@tanstack/react-router";

import { PRIVACY_PAGE } from "./-public-content";
import { PublicPageFrame } from "./-public-frame";

export const Route = createFileRoute("/privacy")({
  component: PrivacyPage,
  head: () => ({
    meta: [
      { title: PRIVACY_PAGE.metaTitle },
      { name: "description", content: PRIVACY_PAGE.metaDescription },
    ],
  }),
});

function PrivacyPage() {
  return <PublicPageFrame page={PRIVACY_PAGE} />;
}

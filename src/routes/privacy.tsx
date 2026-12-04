/**
 * /privacy — public privacy disclosure (SPEC-003 S1a/S1b, issue #57).
 * Copy is the Strategist-authored S1b privacy notice as corrected on #57
 * (rows PV-01–PV-08, PV-10, PV-23, PV-24 and PV-28–PV-35 plus editorial
 * IDs), provenance-mapped in -public-content.ts. The four
 * localized factual slots (service inventory, analytics copy, retention
 * details, processor facts) render here as visible tripwires — S8 must
 * reject any page that still carries one. Free-surface route: no digital
 * gate, no readiness coupling, no GTM, no DB/auth/billing import.
 */
import { createFileRoute } from "@tanstack/react-router";

import { PRIVACY_PAGE } from "./-public-content";
import { PublicPageFrame } from "./-public-frame";

export const Route = createFileRoute("/privacy")({
  component: PrivacyPage,
  head: () => ({
    meta: [
      { title: PRIVACY_PAGE.metaTitle.text },
      { name: "description", content: PRIVACY_PAGE.metaDescription.text },
    ],
  }),
});

function PrivacyPage() {
  return <PublicPageFrame page={PRIVACY_PAGE} />;
}

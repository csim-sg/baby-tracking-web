/**
 * /pricing — public pricing disclosure (SPEC-003 S1a/S1b, issue #57).
 * Copy is the Strategist-authored S1b deck (rows PR-01–PR-08 plus
 * editorial IDs), provenance-mapped in -public-content.ts. Free-surface
 * route: no digital gate, no readiness coupling, no GTM (the root render
 * flag is cloud `/` only), no DB/auth/billing import.
 */
import { createFileRoute } from "@tanstack/react-router";

import { PRICING_PAGE } from "./-public-content";
import { PublicPageFrame } from "./-public-frame";

export const Route = createFileRoute("/pricing")({
  component: PricingPage,
  head: () => ({
    meta: [
      { title: PRICING_PAGE.metaTitle.text },
      { name: "description", content: PRICING_PAGE.metaDescription.text },
    ],
  }),
});

function PricingPage() {
  return <PublicPageFrame page={PRICING_PAGE} />;
}

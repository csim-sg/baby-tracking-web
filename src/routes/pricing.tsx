/**
 * /pricing — public pricing disclosure (SPEC-003 S1a, issue #57).
 * Rendered claims are limited to the founder-approved FR-02/FR-04/FR-03
 * sources; the claim→source map lives in -public-content.ts. Free-surface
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
      { title: PRICING_PAGE.metaTitle },
      { name: "description", content: PRICING_PAGE.metaDescription },
    ],
  }),
});

function PricingPage() {
  return <PublicPageFrame page={PRICING_PAGE} />;
}

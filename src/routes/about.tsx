/**
 * /about — public about page (founder footer request).
 * Merchant identity reuses approved F-01; product blurb is strategist-draft.
 * Free-surface route: no digital gate, no DB/auth/billing import.
 */
import { createFileRoute } from "@tanstack/react-router";

import { ABOUT_PAGE } from "./-public-content";
import { PublicPageFrame } from "./-public-frame";

export const Route = createFileRoute("/about")({
  component: AboutPage,
  head: () => ({
    meta: [
      { title: ABOUT_PAGE.metaTitle.text },
      { name: "description", content: ABOUT_PAGE.metaDescription.text },
    ],
  }),
});

function AboutPage() {
  return <PublicPageFrame page={ABOUT_PAGE} />;
}

/**
 * Single content source for the public disclosure pages (SPEC-003 S1a,
 * issue #57).
 *
 * Every rendered disclosure string lives here and carries its approved
 * source ID. S1b (content completion, gated on SPEC-002 #40 wording and the
 * verified #38/#39/#42 + Mailgun facts) replaces copy in THIS FILE only —
 * no route restructure. The Content Permission Boundary table on issue #57
 * is the hard scope line:
 *
 * - Rendered claims below restate founder-approved SPEC-003 policy points
 *   (FR-02–FR-06, FR-08/11/12/14, Constraints) and nothing beyond them.
 * - Content with NO approved source renders as an explicit pending slot —
 *   visible, greppable, test-asserted, free of legal characterisation. A
 *   banner over unverified copy is not acceptable; a visible pending slot
 *   without the claim is.
 * - Tax treatment, processor names (other than the FR-04 Checkout
 *   statement), processing locations, backup/RPO claims, operator access,
 *   analytics runtime/consent-gate claims, PDPA/compliance claims and
 *   Discord MUST NOT appear anywhere. They are forbidden-pattern tested.
 */

/** Page paths, in navigation order. Exactly these four; no other public page. */
export const PUBLIC_PAGE_PATHS = [
  "/pricing",
  "/privacy",
  "/terms",
  "/support",
] as const;

export type PublicPagePath = (typeof PUBLIC_PAGE_PATHS)[number];

/**
 * Approved source citations (SPEC-003, founder-approved 29 Nov 2026).
 * Claims must cite one of these — the boundary test enforces it.
 */
export const SOURCE_IDS = [
  "SPEC-003 FR-02 (price, self-host parity)",
  "SPEC-003 FR-03 (merchant identity; Constraints: Merchant)",
  "SPEC-003 FR-04 (Stripe-hosted Checkout, case-by-case refunds)",
  "SPEC-003 FR-05 (access policy; Constraints: Access policy)",
  "SPEC-003 FR-06 (support addresses, no Discord)",
  "SPEC-003 FR-08 + FR-11 (consent separation as policy)",
  "SPEC-003 FR-12 + FR-14 (marketing-data optionality; Constraints: Marketing)",
] as const;

export type SourceId = (typeof SOURCE_IDS)[number];

/**
 * Pending-slot identifiers (greppable tripwires). S1b removes every slot;
 * S8 asserts their absence live. Tests pin which page carries which slot.
 */
export const PENDING_SLOT_IDS = [
  "pending-fr07-processor-facts",
  "pending-s2-analytics-copy",
  "pending-40-privacy-notice",
  "pending-40-terms-text",
] as const;

export type PendingSlotId = (typeof PENDING_SLOT_IDS)[number];

export type Claim = {
  /** Approved source citation — every rendered disclosure carries one. */
  source: SourceId;
  /** The disclosure text, within the approved claim only. */
  text: string;
};

export type PendingSlot = {
  id: PendingSlotId;
  /** Visible tripwire label. */
  label: string;
  /** What is missing and why — factual, no legal characterisation, no claim. */
  note: string;
};

export type PublicPageSection = {
  heading: string;
  claims?: Claim[];
  pendingSlots?: PendingSlot[];
};

export type PublicPage = {
  path: PublicPagePath;
  metaTitle: string;
  metaDescription: string;
  h1: string;
  /** One-sentence purpose statement under the h1 (FR-01). */
  purpose: string;
  sections: PublicPageSection[];
};

/** Shared navigation entries (header cross-links, all four pages). */
export const PUBLIC_NAV_LINKS: { path: PublicPagePath; label: string }[] = [
  { path: "/pricing", label: "Pricing" },
  { path: "/privacy", label: "Privacy" },
  { path: "/terms", label: "Terms" },
  { path: "/support", label: "Support" },
];

/**
 * Merchant identity facts (FR-03), rendered verbatim in the shared footer of
 * every public page. Facts only — no added legal characterisation; counsel
 * wording lands with S1b.
 */
export const FOOTER_MERCHANT_CLAIM: Claim = {
  source: "SPEC-003 FR-03 (merchant identity; Constraints: Merchant)",
  text: "Toddlebook is a product of Antpolis Pte Ltd (UEN 201535855M), Blk 129, Kim Tian Road #10-133, Singapore 160129. Governing jurisdiction: Singapore.",
};

export const PRICING_PAGE: PublicPage = {
  path: "/pricing",
  metaTitle: "Pricing — Toddlebook",
  metaDescription:
    "What the Toddlebook cloud subscription costs and what it pays for.",
  h1: "Toddlebook pricing",
  purpose:
    "What the Toddlebook cloud subscription costs, and what the fee pays for.",
  sections: [
    {
      heading: "What the subscription costs",
      claims: [
        {
          source: "SPEC-003 FR-02 (price, self-host parity)",
          text: "Toddlebook Cloud costs SGD 5 per month. SGD 5 per month is the final amount you pay.",
        },
        {
          source: "SPEC-003 FR-02 (price, self-host parity)",
          text: "The subscription covers the operated cloud service — the paid convenience of having Toddlebook hosted and run for you.",
        },
        {
          source: "SPEC-003 FR-02 (price, self-host parity)",
          text: "Self-hosting Toddlebook is free of Toddlebook subscription charges and has the same product features.",
        },
      ],
    },
    {
      heading: "Payments and refunds",
      claims: [
        {
          source:
            "SPEC-003 FR-04 (Stripe-hosted Checkout, case-by-case refunds)",
          text: "Checkout is hosted by Stripe. Toddlebook does not collect or store card details.",
        },
        {
          source:
            "SPEC-003 FR-04 (Stripe-hosted Checkout, case-by-case refunds)",
          text: "Refunds are considered case by case. No response time and no refund is guaranteed.",
        },
      ],
    },
  ],
};

export const PRIVACY_PAGE: PublicPage = {
  path: "/privacy",
  metaTitle: "Privacy — Toddlebook",
  metaDescription: "How the Toddlebook cloud service handles data.",
  h1: "Privacy",
  purpose: "How the Toddlebook cloud service handles data.",
  sections: [
    {
      heading: "Optional marketing-data use",
      claims: [
        {
          source:
            "SPEC-003 FR-12 + FR-14 (marketing-data optionality; Constraints: Marketing)",
          text: "Optional marketing-data use is available only on the cloud service, is off by default, and is never required to use Toddlebook.",
        },
        {
          source:
            "SPEC-003 FR-12 + FR-14 (marketing-data optionality; Constraints: Marketing)",
          text: "If an account owner opts in, Antpolis selects product suggestions internally. Product vendors receive no user-level care data.",
        },
      ],
    },
    {
      heading: "Analytics and marketing choices are separate",
      claims: [
        {
          source: "SPEC-003 FR-08 + FR-11 (consent separation as policy)",
          text: "Choices about analytics and choices about marketing-data use are separate. Both are optional, and neither is required to use Toddlebook.",
        },
      ],
      pendingSlots: [
        {
          id: "pending-s2-analytics-copy",
          label: "To be completed before publication",
          note: "The detailed analytics disclosure will be added here before publication.",
        },
      ],
    },
    {
      heading: "Service facts",
      pendingSlots: [
        {
          id: "pending-fr07-processor-facts",
          label: "To be completed before publication",
          note: "Verification pending: the service's providers, where data is processed, recovery arrangements, and operational access will be disclosed here before publication.",
        },
      ],
    },
    {
      heading: "Full privacy notice",
      pendingSlots: [
        {
          id: "pending-40-privacy-notice",
          label: "To be completed before publication",
          note: "The complete privacy notice text will be published here before purchase is available.",
        },
      ],
    },
  ],
};

export const TERMS_PAGE: PublicPage = {
  path: "/terms",
  metaTitle: "Terms — Toddlebook",
  metaDescription:
    "The published policy points that apply to a Toddlebook cloud subscription.",
  h1: "Terms of service",
  purpose:
    "The published policy points that apply to a Toddlebook cloud subscription.",
  sections: [
    {
      heading: "Subscription lifecycle",
      claims: [
        {
          source: "SPEC-003 FR-05 (access policy; Constraints: Access policy)",
          text: "You can cancel at any time. Cancellation takes effect at the end of the paid period.",
        },
        {
          source: "SPEC-003 FR-05 (access policy; Constraints: Access policy)",
          text: "If a payment fails, full access continues for seven days. After the grace period, sign-in is locked.",
        },
        {
          source: "SPEC-003 FR-05 (access policy; Constraints: Access policy)",
          text: "The data of a locked account is retained for two calendar months after access ends, then deleted.",
        },
        {
          source: "SPEC-003 FR-05 (access policy; Constraints: Access policy)",
          text: "During the retention period, support can help you export your data.",
        },
        {
          source: "SPEC-003 FR-05 (access policy; Constraints: Access policy)",
          text: "If you subscribe again before deletion, access is restored and the scheduled deletion is cancelled.",
        },
      ],
    },
    {
      heading: "Full terms text",
      pendingSlots: [
        {
          id: "pending-40-terms-text",
          label: "To be completed before publication",
          note: "The complete terms text will be published here before purchase is available.",
        },
      ],
    },
  ],
};

export const SUPPORT_PAGE: PublicPage = {
  path: "/support",
  metaTitle: "Support — Toddlebook",
  metaDescription: "How to reach Toddlebook support.",
  h1: "Support",
  purpose: "How to reach Toddlebook support.",
  sections: [
    {
      heading: "Contact",
      claims: [
        {
          source: "SPEC-003 FR-06 (support addresses, no Discord)",
          text: "Product support: support@antpolis.com",
        },
        {
          source: "SPEC-003 FR-06 (support addresses, no Discord)",
          text: "Billing questions: billing@antpolis.com",
        },
      ],
    },
  ],
};

/** All four pages, keyed by path (navigation order). */
export const PUBLIC_PAGES: Record<PublicPagePath, PublicPage> = {
  "/pricing": PRICING_PAGE,
  "/privacy": PRIVACY_PAGE,
  "/terms": TERMS_PAGE,
  "/support": SUPPORT_PAGE,
};

/**
 * The complete claim→source map for every rendered disclosure on the four
 * pages, in render order (footer merchant claim included). This is the
 * machine-readable map attached to the PR; the boundary test asserts each
 * rendered claim cites an approved source and each pending slot is one of
 * the known slot IDs.
 */
export type ClaimSourceMapRow = {
  page: PublicPagePath;
  where: string;
  status: "rendered" | "pending";
  source: string;
  text: string;
};

export function collectClaimSourceMap(): ClaimSourceMapRow[] {
  const rows: ClaimSourceMapRow[] = [];
  for (const path of PUBLIC_PAGE_PATHS) {
    const page = PUBLIC_PAGES[path];
    for (const section of page.sections) {
      for (const claim of section.claims ?? []) {
        rows.push({
          page: path,
          where: section.heading,
          status: "rendered",
          source: claim.source,
          text: claim.text,
        });
      }
      for (const slot of section.pendingSlots ?? []) {
        rows.push({
          page: path,
          where: section.heading,
          status: "pending",
          source: `PENDING SLOT ${slot.id} — no approved source yet`,
          text: slot.note,
        });
      }
    }
  }
  rows.push({
    page: "/pricing",
    where: "Footer (all pages)",
    status: "rendered",
    source: FOOTER_MERCHANT_CLAIM.source,
    text: FOOTER_MERCHANT_CLAIM.text,
  });
  return rows;
}

/**
 * Single content source for the public disclosure pages (SPEC-003, issue
 * #57). S1a established the routes/frame; S1b replaces the copy with the
 * complete Strategist-authored four-page deck (issue #57 comment
 * 7272183778) plus its TE-03 correction (comment 7272466337).
 *
 * Provenance rules (SPEC-003 @ docs commit 8321db2, "Content authorship
 * and provenance"):
 *
 * - Every rendered string carries an `id` and a `source` that is either an
 *   approved SPEC-003 source ID (the seven strings in SOURCE_IDS — deck
 *   shorthands P2/P3/P4/P5/P6/C/M) or the explicit `strategist-draft`
 *   class (deck shorthand D) with a stable row ID. Deck claim rows keep
 *   their deck row IDs (PR-01…, PV-01…, TE-01…, SU-01…, F-01); editorial
 *   strings the deck leaves unnumbered (meta title/description, H1,
 *   purpose, section headings, navigation labels, skip link, home link,
 *   wordmark, draft notice) get stable module IDs (e.g. PR-META, PR-H1,
 *   PR-S1, NAV-PRICING, DRAFT-NOTICE).
 * - `strategist-draft` is not an approved source, a factual certification
 *   or legal approval. The tests freeze the exact draft row-ID set; it is
 *   never a blanket exemption.
 * - Factual gaps stay visible localized pending slots (data-pending-slot).
 *   Exactly four exist, all on /privacy; the retired S1a ownership-slot
 *   identifiers must not return. A slot must not be removed to
 *   declare completion; S8 rejects any page that still renders one.
 * - Banned content (providers/regions/backup/RPO/operator access, tax,
 *   compliance/PDPA, Discord, consent-gated analytics, uptime/SLA,
 *   refund/uptime/recovery guarantees, software-licence premise) must not
 *   appear anywhere; forbidden-pattern tests enforce this.
 * - No effective date is invented anywhere; the page-level draft notice is
 *   release metadata, not a cure for inaccurate copy.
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
 * The deck maps rows to these via the shorthands P2/P3/P4/P5/P6/C/M.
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

/** Deck shorthand for the explicit strategist-draft provenance class (D). */
export const STRATEGIST_DRAFT = "strategist-draft" as const;

export type Provenance = SourceId | typeof STRATEGIST_DRAFT;

/**
 * Localized factual pending-slot identifiers (greppable tripwires). The
 * four remaining slots are all on /privacy; the retired S1a ownership-slot
 * identifiers must not return. S8 asserts their absence live.
 */
export const PENDING_SLOT_IDS = [
  "pending-fr07-service-inventory",
  "pending-s2-analytics-copy",
  "pending-fr07-retention-details",
  "pending-fr07-processor-facts",
] as const;

export type PendingSlotId = (typeof PENDING_SLOT_IDS)[number];

/**
 * A rendered piece of copy with provenance. Used for editorial strings
 * (meta title/description, H1, purpose, headings, nav/skip/notice labels).
 */
export type ProvenanceString = {
  /** Stable provenance row ID (deck row ID or module editorial ID). */
  id: string;
  source: Provenance;
  text: string;
};

/**
 * Inline-link segment model. Claim sentences render from explicit typed
 * segments — no raw HTML strings, no markdown parser, no absolute URLs.
 * Link targets are typed to PublicPagePath, so an untyped or external
 * target cannot be expressed.
 */
export type ClaimSegment =
  | { kind: "text"; text: string }
  | { kind: "link"; text: string; target: PublicPagePath };

/** A rendered claim row: deck row ID + provenance + ordered segments. */
export type Claim = {
  id: string;
  source: Provenance;
  segments: ClaimSegment[];
};

/** Plain text of a claim (segments concatenated) — the exact deck sentence. */
export function claimText(claim: Claim): string {
  return claim.segments.map((segment) => segment.text).join("");
}

/** Single-text-segment claim factory (deck rows without inline links). */
function text(id: string, source: Provenance, text: string): Claim {
  return { id, source, segments: [{ kind: "text", text }] };
}

/** Claim factory with inline internal links (typed PublicPagePath targets). */
function linked(
  id: string,
  source: Provenance,
  ...segments: ClaimSegment[]
): Claim {
  return { id, source, segments };
}

const t = (value: string): ClaimSegment => ({ kind: "text", text: value });
const a = (label: string, target: PublicPagePath): ClaimSegment => ({
  kind: "link",
  text: label,
  target,
});

export type PendingSlot = {
  id: PendingSlotId;
  /** Visible tripwire label (deck-exact). */
  label: string;
  /** What is missing — the deck's exact note wording. */
  note: string;
};

export type PublicPageSection = {
  heading: ProvenanceString;
  claims?: Claim[];
  pendingSlots?: PendingSlot[];
};

export type PublicPage = {
  path: PublicPagePath;
  metaTitle: ProvenanceString;
  metaDescription: ProvenanceString;
  h1: ProvenanceString;
  /** One-sentence purpose statement under the h1. */
  purpose: ProvenanceString;
  sections: PublicPageSection[];
};

/* ------------------------------------------------------------------ */
/* Shared frame strings                                                */
/* ------------------------------------------------------------------ */

const D = STRATEGIST_DRAFT;

/** Shared navigation entries (header cross-links, all four pages). */
export const PUBLIC_NAV_LINKS: {
  id: string;
  path: PublicPagePath;
  label: string;
}[] = [
  { id: "NAV-PRICING", path: "/pricing", label: "Pricing" },
  { id: "NAV-PRIVACY", path: "/privacy", label: "Privacy" },
  { id: "NAV-TERMS", path: "/terms", label: "Terms" },
  { id: "NAV-SUPPORT", path: "/support", label: "Support" },
];

/** Accessibility label of the header nav landmark. */
export const NAV_ARIA_LABEL: ProvenanceString = {
  id: "NAV-ARIA",
  source: D,
  text: "Public pages",
};

/** Header wordmark. */
export const BRAND_WORDMARK: ProvenanceString = {
  id: "BRAND-WORDMARK",
  source: D,
  text: "Toddlebook",
};

/** Skip link label. */
export const SKIP_LINK_LABEL: ProvenanceString = {
  id: "SKIP-LINK",
  source: D,
  text: "Skip to content",
};

/** Footer home-link label. */
export const HOME_LINK_LABEL: ProvenanceString = {
  id: "NAV-HOME",
  source: D,
  text: "Back to Toddlebook",
};

/**
 * Page-level draft notice, rendered on every public page (data-draft-notice).
 * A workflow label — not a cure for inaccurate copy and not an effective
 * date. No date is invented anywhere; S8 removes the notice.
 */
export const DRAFT_NOTICE: ProvenanceString = {
  id: "DRAFT-NOTICE",
  source: D,
  text: "Draft — not yet in effect",
};

/**
 * Merchant identity facts (FR-03), rendered verbatim in the shared footer
 * of every public page. Deck row F-01 (approved source P3).
 */
export const FOOTER_MERCHANT_CLAIM: Claim = text(
  "F-01",
  "SPEC-003 FR-03 (merchant identity; Constraints: Merchant)",
  "Toddlebook is a product of Antpolis Pte Ltd (UEN 201535855M), Blk 129, Kim Tian Road #10-133, Singapore 160129. Governing jurisdiction: Singapore.",
);

/* ------------------------------------------------------------------ */
/* Shared approved-sentence constants                                  */
/*                                                                    */
/* The deck repeats approved FR-02/FR-04/FR-05 sentences byte-identically */
/* across pages (PR-01=TE-09, PR-06=TE-18=SU-05, PV-23..27=TE-11..15).  */
/* Each repetition cites the same approved source and shares ONE constant */
/* so the wording cannot drift.                                        */
/* ------------------------------------------------------------------ */

/** P2 — deck rows PR-01 and TE-09. */
const PRICE_CLAIM_SEGMENTS: ClaimSegment[] = [
  t("Toddlebook Cloud costs SGD 5 per month. SGD 5 per month is the final amount you pay."),
];

/** P4 — deck rows PR-06, TE-18 and SU-05. */
const REFUND_CLAIM_SEGMENTS: ClaimSegment[] = [
  t("Refund requests are considered case by case. A refund is not guaranteed, and no response time is promised."),
];

/** P5 — deck rows PV-23 and TE-11. */
const CANCEL_CLAIM_SEGMENTS: ClaimSegment[] = [
  t("You can cancel at any time. Cancellation takes effect at the end of the paid period."),
];

/** P5 — deck rows PV-24 and TE-12. */
const GRACE_CLAIM_SEGMENTS: ClaimSegment[] = [
  t("If a payment fails, full access continues for seven days. After that grace period, sign-in is locked."),
];

/** P5 — deck rows PV-25 and TE-13. */
const RETENTION_CLAIM_SEGMENTS: ClaimSegment[] = [
  t("A locked account's data is retained for two calendar months after access ends, then deleted."),
];

/** P5 — deck rows PV-26 and TE-14. */
const EXPORT_CLAIM_SEGMENTS: ClaimSegment[] = [
  t("During that retention period, support can help you export your data."),
];

/** P5 — deck rows PV-27 and TE-15. */
const RESUBSCRIBE_CLAIM_SEGMENTS: ClaimSegment[] = [
  t("Resubscribing before deletion restores access and cancels the scheduled deletion."),
];

const P2: Provenance = "SPEC-003 FR-02 (price, self-host parity)";
const P4: Provenance =
  "SPEC-003 FR-04 (Stripe-hosted Checkout, case-by-case refunds)";
const P5: Provenance =
  "SPEC-003 FR-05 (access policy; Constraints: Access policy)";
const P6: Provenance = "SPEC-003 FR-06 (support addresses, no Discord)";
const C: Provenance = "SPEC-003 FR-08 + FR-11 (consent separation as policy)";
const M: Provenance =
  "SPEC-003 FR-12 + FR-14 (marketing-data optionality; Constraints: Marketing)";

/* ------------------------------------------------------------------ */
/* /pricing                                                            */
/* ------------------------------------------------------------------ */

export const PRICING_PAGE: PublicPage = {
  path: "/pricing",
  metaTitle: { id: "PR-META", source: D, text: "Pricing — Toddlebook" },
  metaDescription: {
    id: "PR-DESC",
    source: D,
    text: "Toddlebook Cloud pricing, self-hosting, payments and refunds.",
  },
  h1: { id: "PR-H1", source: D, text: "Toddlebook pricing" },
  purpose: {
    id: "PR-PURPOSE",
    source: D,
    text: "Choose cloud convenience or run Toddlebook yourself.",
  },
  sections: [
    {
      heading: {
        id: "PR-S1",
        source: D,
        text: "Cloud convenience, SGD 5 a month",
      },
      claims: [
        { id: "PR-01", source: P2, segments: PRICE_CLAIM_SEGMENTS },
        text(
          "PR-02",
          P2,
          "The subscription pays for the convenience of having Toddlebook hosted and operated for you.",
        ),
      ],
    },
    {
      heading: { id: "PR-S2", source: D, text: "Prefer to self-host?" },
      claims: [
        text(
          "PR-03",
          P2,
          "Self-hosting is free of Toddlebook subscription charges and has the same product features.",
        ),
        text(
          "PR-04",
          D,
          "If you self-host, you are responsible for running your own installation.",
        ),
      ],
    },
    {
      heading: { id: "PR-S3", source: D, text: "Payments and refunds" },
      claims: [
        text(
          "PR-05",
          P4,
          "Checkout is hosted by Stripe. Toddlebook does not collect or store card details.",
        ),
        { id: "PR-06", source: P4, segments: REFUND_CLAIM_SEGMENTS },
        linked(
          "PR-07",
          D,
          t("For payment questions or a refund request, see "),
          a("Support", "/support"),
          t("."),
        ),
      ],
    },
    {
      heading: { id: "PR-S4", source: D, text: "Before you subscribe" },
      claims: [
        linked(
          "PR-08",
          D,
          t("Read the "),
          a("Terms", "/terms"),
          t(" for cancellation, payment-failure grace and account access, and the "),
          a("Privacy", "/privacy"),
          t(" notice for data handling and retention."),
        ),
      ],
    },
  ],
};

/* ------------------------------------------------------------------ */
/* /privacy                                                            */
/* ------------------------------------------------------------------ */

export const PRIVACY_PAGE: PublicPage = {
  path: "/privacy",
  metaTitle: { id: "PV-META", source: D, text: "Privacy — Toddlebook" },
  metaDescription: {
    id: "PV-DESC",
    source: D,
    text: "Toddlebook Cloud data use, optional choices, retention and privacy questions.",
  },
  h1: { id: "PV-H1", source: D, text: "Privacy" },
  purpose: {
    id: "PV-PURPOSE",
    source: D,
    text: "Understand the information involved in Toddlebook Cloud and your choices about it.",
  },
  sections: [
    {
      heading: { id: "PV-S1", source: D, text: "About this notice" },
      claims: [
        text(
          "PV-01",
          D,
          "This notice concerns the Toddlebook Cloud service operated by Antpolis Pte Ltd.",
        ),
        text(
          "PV-02",
          D,
          "It explains service-related information, optional data uses and how to raise a privacy question.",
        ),
        text(
          "PV-03",
          D,
          "If you self-host Toddlebook, you operate that installation and are responsible for its data handling.",
        ),
      ],
    },
    {
      heading: {
        id: "PV-S2",
        source: D,
        text: "Information used for the service",
      },
      claims: [
        text(
          "PV-04",
          D,
          "A cloud account involves account and sign-in information, subscription records, and the child nicknames, sheet settings and care entries you choose to save.",
        ),
        text(
          "PV-05",
          D,
          "Care entries can include dates, times, item labels, values and notes.",
        ),
        text(
          "PV-06",
          D,
          "The service-related purposes are account access, saving and displaying your records, managing the subscription, and handling requests you send to support.",
        ),
        text(
          "PV-07",
          D,
          "Verification and password-reset email use a recipient address, an account-action link and fixed message text, not care-entry content.",
        ),
        text(
          "PV-08",
          D,
          "Please enter only information you are entitled to provide and avoid unnecessary identifying or sensitive details.",
        ),
      ],
      pendingSlots: [
        {
          id: "pending-fr07-service-inventory",
          label: "Service-data details awaiting verification",
          note: "Before publication, this section must also identify the verified account, billing, cookie, session and operational-log data, their purposes and their retention periods.",
        },
      ],
    },
    {
      heading: { id: "PV-S3", source: D, text: "Optional marketing-data use" },
      claims: [
        text(
          "PV-09",
          M,
          "Marketing-data use is a cloud-only, optional feature, off by default and never required to use Toddlebook.",
        ),
        text("PV-10", D, "Product suggestions are not currently enabled."),
        text(
          "PV-11",
          D,
          "If enabled after review, suggestions will require your explicit opt-in before the covered care data is used.",
        ),
        text(
          "PV-12",
          D,
          "The approved initial scope uses only routine labels matching diaper, formula, breastfeeding, food or sleep, together with their log dates.",
        ),
        text(
          "PV-13",
          D,
          "A label qualifies only if it appears on at least three distinct log dates in the preceding 14 days.",
        ),
        text(
          "PV-14",
          D,
          "At most one suggestion will appear in account settings, using the fixed order diaper, formula, breastfeeding, food, then sleep.",
        ),
        text(
          "PV-15",
          D,
          "The corresponding examples are a washable changing mat, a bottle drying rack, a nursing pillow, a silicone suction plate and a cot sheet set.",
        ),
        text(
          "PV-16",
          D,
          "Notes, values, child nicknames, medical labels, symptom or illness labels, and poop entries are outside this initial scope.",
        ),
        text(
          "PV-17",
          M,
          "Antpolis selects suggestions internally. Product vendors receive no user-level care data.",
        ),
        text(
          "PV-18",
          D,
          "The approved initial scope does not send vendors your identity, consent status or an individualized profile, and does not store a derived suggestion profile.",
        ),
        text(
          "PV-19",
          D,
          "These suggestions are informational, not medical advice or an assurance that a product is safe or suitable for your child.",
        ),
        text("PV-20", D, "Marketing email is not part of the initial scope."),
        text(
          "PV-21",
          D,
          "When the feature is enabled, you must be able to withdraw consent and stop future suggestion selection without losing ordinary product access, including when you cannot sign in.",
        ),
      ],
    },
    {
      heading: {
        id: "PV-S4",
        source: D,
        text: "Analytics is a separate choice",
      },
      claims: [
        text(
          "PV-22",
          C,
          "The analytics and marketing-data policies require separate, optional choices. Neither choice is a condition of using Toddlebook.",
        ),
      ],
      pendingSlots: [
        {
          id: "pending-s2-analytics-copy",
          label: "Analytics details awaiting verification",
          note: "Before publication, this section must describe the verified analytics provider, information processed, consent controls and withdrawal steps.",
        },
      ],
    },
    {
      heading: {
        id: "PV-S5",
        source: D,
        text: "Cancellation, access and retention",
      },
      claims: [
        { id: "PV-23", source: P5, segments: CANCEL_CLAIM_SEGMENTS },
        { id: "PV-24", source: P5, segments: GRACE_CLAIM_SEGMENTS },
        { id: "PV-25", source: P5, segments: RETENTION_CLAIM_SEGMENTS },
        { id: "PV-26", source: P5, segments: EXPORT_CLAIM_SEGMENTS },
        { id: "PV-27", source: P5, segments: RESUBSCRIBE_CLAIM_SEGMENTS },
        text(
          "PV-28",
          D,
          "The two-calendar-month account policy does not establish when copies in recovery systems or separately retained operational records expire.",
        ),
      ],
      pendingSlots: [
        {
          id: "pending-fr07-retention-details",
          label: "Additional retention details awaiting verification",
          note: "Before publication, this section must state the verified lifecycle of recovery copies, operational records and any minimal withdrawal-suppression record, including any information retained after account deletion and why.",
        },
      ],
    },
    {
      heading: {
        id: "PV-S6",
        source: D,
        text: "Providers, locations and operational access",
      },
      pendingSlots: [
        {
          id: "pending-fr07-processor-facts",
          label: "Provider and service-operation facts awaiting verification",
          note: "Before publication, this section must name the verified service providers, explain what each processes and why, and disclose the relevant processing locations, recovery arrangements and operational access.",
        },
      ],
    },
    {
      heading: { id: "PV-S7", source: D, text: "Questions and requests" },
      claims: [
        text(
          "PV-29",
          D,
          "You can contact product support with a question about your information or a request for access, correction or deletion.",
        ),
        text(
          "PV-30",
          D,
          "Explain what you are asking for, but do not include your password, an account-action link or unnecessary care details.",
        ),
        text(
          "PV-31",
          D,
          "A request may require identity verification before information can be released or changed.",
        ),
        text(
          "PV-32",
          D,
          "This notice does not limit any rights you have under applicable law.",
        ),
        linked(
          "PV-33",
          D,
          t("Contact details are on the "),
          a("Support", "/support"),
          t(" page."),
        ),
      ],
    },
    {
      heading: { id: "PV-S8", source: D, text: "Notice updates" },
      claims: [
        text(
          "PV-34",
          D,
          "The effective date identifies the version of this notice that applies.",
        ),
        text(
          "PV-35",
          D,
          "An update to this notice is not, by itself, consent to a new optional use of your information.",
        ),
      ],
    },
  ],
};

/* ------------------------------------------------------------------ */
/* /terms                                                              */
/* ------------------------------------------------------------------ */

export const TERMS_PAGE: PublicPage = {
  path: "/terms",
  metaTitle: { id: "TE-META", source: D, text: "Terms — Toddlebook" },
  metaDescription: {
    id: "TE-DESC",
    source: D,
    text: "Toddlebook Cloud terms, subscription access, cancellation and refunds.",
  },
  h1: { id: "TE-H1", source: D, text: "Terms of service" },
  purpose: {
    id: "TE-PURPOSE",
    source: D,
    text: "The terms for using Toddlebook Cloud and managing a subscription.",
  },
  sections: [
    {
      heading: { id: "TE-S1", source: D, text: "Who these terms are with" },
      claims: [
        text(
          "TE-01",
          D,
          "These terms govern your use of Toddlebook Cloud and form an agreement between you and Antpolis Pte Ltd.",
        ),
        linked(
          "TE-02",
          D,
          t("Read them together with the "),
          a("Pricing", "/pricing"),
          t(" page and "),
          a("Privacy", "/privacy"),
          t(" notice before subscribing."),
        ),
        // TE-03 as corrected on #57 (comment 7272466337). The removed
        // software-licence clause must NOT be reinstated: no licence is
        // recorded in the repository.
        text(
          "TE-03",
          D,
          "Self-hosting does not create a Toddlebook Cloud subscription.",
        ),
      ],
    },
    {
      heading: { id: "TE-S2", source: D, text: "Your account and records" },
      claims: [
        text(
          "TE-04",
          D,
          "Keep your sign-in credentials private and contact support if you suspect someone else has accessed your account.",
        ),
        text(
          "TE-05",
          D,
          "Provide only information you are entitled to record and use the service lawfully.",
        ),
        text(
          "TE-06",
          D,
          "Do not attempt to access another person's account, bypass access controls or disrupt the service.",
        ),
        text(
          "TE-07",
          D,
          "You retain any rights you have in the information you provide.",
        ),
        text(
          "TE-08",
          D,
          "You permit Antpolis to process that information as needed to provide the service described in the Privacy notice; this does not grant permission for optional marketing-data use.",
        ),
      ],
    },
    {
      heading: {
        id: "TE-S3",
        source: D,
        text: "Subscription price and payment",
      },
      claims: [
        { id: "TE-09", source: P2, segments: PRICE_CLAIM_SEGMENTS },
        linked(
          "TE-10",
          D,
          t("The "),
          a("Pricing", "/pricing"),
          t(" page explains cloud hosting, self-hosting, payment handling and refunds."),
        ),
      ],
    },
    {
      heading: {
        id: "TE-S4",
        source: D,
        text: "Cancellation and payment failure",
      },
      claims: [
        { id: "TE-11", source: P5, segments: CANCEL_CLAIM_SEGMENTS },
        { id: "TE-12", source: P5, segments: GRACE_CLAIM_SEGMENTS },
      ],
    },
    {
      heading: {
        id: "TE-S5",
        source: D,
        text: "Retention, export and resubscription",
      },
      claims: [
        { id: "TE-13", source: P5, segments: RETENTION_CLAIM_SEGMENTS },
        { id: "TE-14", source: P5, segments: EXPORT_CLAIM_SEGMENTS },
        { id: "TE-15", source: P5, segments: RESUBSCRIBE_CLAIM_SEGMENTS },
        text(
          "TE-16",
          D,
          "Contact support about export while the retention period is still open.",
        ),
        linked(
          "TE-17",
          D,
          t("See the "),
          a("Privacy", "/privacy"),
          t(" notice for the separate details about recovery copies and any other retained records."),
        ),
      ],
    },
    {
      heading: { id: "TE-S6", source: D, text: "Refund requests" },
      claims: [
        { id: "TE-18", source: P4, segments: REFUND_CLAIM_SEGMENTS },
        text(
          "TE-19",
          D,
          "Cancelling a subscription is not itself a refund request.",
        ),
        text(
          "TE-20",
          D,
          "These terms do not limit any refund or other remedy required by applicable law.",
        ),
      ],
    },
    {
      heading: {
        id: "TE-S7",
        source: D,
        text: "Optional choices and third-party products",
      },
      claims: [
        text(
          "TE-21",
          C,
          "Analytics and marketing-data choices are separate and optional; neither is a condition of using Toddlebook.",
        ),
        text(
          "TE-22",
          D,
          "Any product suggestion is informational, not medical advice or an assurance of safety or suitability for a child.",
        ),
        text(
          "TE-23",
          D,
          "A purchase from a third-party seller is a separate transaction with that seller.",
        ),
      ],
    },
    {
      heading: {
        id: "TE-S8",
        source: D,
        text: "Service limits and your legal rights",
      },
      claims: [
        text(
          "TE-24",
          D,
          "Toddlebook is a record-keeping tool, not an emergency service or a substitute for professional care advice.",
        ),
        text(
          "TE-25",
          D,
          "Do not rely on a saved record or product suggestion to decide whether urgent care is needed.",
        ),
        text(
          "TE-26",
          D,
          "Nothing in these terms excludes or limits liability, warranties or remedies that cannot lawfully be excluded or limited.",
        ),
      ],
    },
    {
      heading: { id: "TE-S9", source: D, text: "Governing law and questions" },
      claims: [
        text(
          "TE-27",
          D,
          "These terms are governed by the laws of Singapore, subject to any mandatory protections that apply to you.",
        ),
        linked(
          "TE-28",
          D,
          t("Product and billing contact details are on the "),
          a("Support", "/support"),
          t(" page."),
        ),
        text(
          "TE-29",
          D,
          "The effective date identifies the version of these terms that applies.",
        ),
      ],
    },
  ],
};

/* ------------------------------------------------------------------ */
/* /support                                                            */
/* ------------------------------------------------------------------ */

export const SUPPORT_PAGE: PublicPage = {
  path: "/support",
  metaTitle: { id: "SU-META", source: D, text: "Support — Toddlebook" },
  metaDescription: {
    id: "SU-DESC",
    source: D,
    text: "Contact Toddlebook for product help, billing questions or privacy requests.",
  },
  h1: { id: "SU-H1", source: D, text: "Support" },
  purpose: {
    id: "SU-PURPOSE",
    source: D,
    text: "Get help with Toddlebook or your subscription.",
  },
  sections: [
    {
      heading: {
        id: "SU-S1",
        source: D,
        text: "Product help and privacy questions",
      },
      claims: [
        text("SU-01", P6, "Product support: support@antpolis.com"),
        text(
          "SU-02",
          D,
          "Use product support for help with Toddlebook, access problems, export during the retention period, or questions and requests about your information.",
        ),
      ],
    },
    {
      heading: { id: "SU-S2", source: D, text: "Billing and refund requests" },
      claims: [
        text("SU-03", P6, "Billing questions: billing@antpolis.com"),
        text(
          "SU-04",
          D,
          "Use billing support for payment, cancellation or refund questions.",
        ),
        { id: "SU-05", source: P4, segments: REFUND_CLAIM_SEGMENTS },
      ],
    },
    {
      heading: { id: "SU-S3", source: D, text: "What to include" },
      claims: [
        text(
          "SU-06",
          D,
          "Describe the problem and include the email address associated with your account, if you have one.",
        ),
        text(
          "SU-07",
          D,
          "Do not send passwords, full card details, verification or reset links, or unnecessary information about your child.",
        ),
        text(
          "SU-08",
          D,
          "If a screenshot would help, remove private details before sending it.",
        ),
        text(
          "SU-09",
          D,
          "Support is not an emergency or medical-advice service.",
        ),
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

/** Look up a claim row by page and row ID (used by tests and the map). */
export function findClaim(
  pagePath: PublicPagePath,
  id: string,
): Claim | undefined {
  for (const section of PUBLIC_PAGES[pagePath].sections) {
    const found = (section.claims ?? []).find((claim) => claim.id === id);
    if (found) return found;
  }
  return undefined;
}

/* ------------------------------------------------------------------ */
/* Provenance map                                                      */
/* ------------------------------------------------------------------ */

export type ProvenanceStatus = "approved" | "draft" | "pending";

export type ClaimSourceMapRow = {
  /** Page scope, or "shared" for frame strings rendered on every page. */
  scope: PublicPagePath | "shared";
  /** Where the string renders. */
  where: string;
  /** Stable provenance row ID. */
  id: string;
  status: ProvenanceStatus;
  source: string;
  text: string;
};

function provenanceStatus(source: Provenance): ProvenanceStatus {
  return source === STRATEGIST_DRAFT ? "draft" : "approved";
}

/**
 * The complete provenance map for every rendered string on the four pages
 * (footer, navigation, skip link, wordmark, draft notice and slot labels
 * and notes included). This is the machine-readable map attached to the PR:
 * approved rows cite the unchanged SPEC-003 source IDs, draft rows carry
 * their stable row IDs, pending rows carry their slot IDs.
 */
export function collectClaimSourceMap(): ClaimSourceMapRow[] {
  const rows: ClaimSourceMapRow[] = [];
  for (const path of PUBLIC_PAGE_PATHS) {
    const page = PUBLIC_PAGES[path];
    rows.push(
      {
        scope: path,
        where: "Meta title",
        id: page.metaTitle.id,
        status: provenanceStatus(page.metaTitle.source),
        source: page.metaTitle.source,
        text: page.metaTitle.text,
      },
      {
        scope: path,
        where: "Meta description",
        id: page.metaDescription.id,
        status: provenanceStatus(page.metaDescription.source),
        source: page.metaDescription.source,
        text: page.metaDescription.text,
      },
      {
        scope: path,
        where: "H1",
        id: page.h1.id,
        status: provenanceStatus(page.h1.source),
        source: page.h1.source,
        text: page.h1.text,
      },
      {
        scope: path,
        where: "Purpose",
        id: page.purpose.id,
        status: provenanceStatus(page.purpose.source),
        source: page.purpose.source,
        text: page.purpose.text,
      },
    );
    for (const section of page.sections) {
      rows.push({
        scope: path,
        where: "Section heading",
        id: section.heading.id,
        status: provenanceStatus(section.heading.source),
        source: section.heading.source,
        text: section.heading.text,
      });
      for (const claim of section.claims ?? []) {
        rows.push({
          scope: path,
          where: section.heading.text,
          id: claim.id,
          status: provenanceStatus(claim.source),
          source: claim.source,
          text: claimText(claim),
        });
      }
      for (const slot of section.pendingSlots ?? []) {
        rows.push(
          {
            scope: path,
            where: section.heading.text,
            id: `${slot.id}:label`,
            status: "pending",
            source: `PENDING SLOT ${slot.id} — no approved source yet`,
            text: slot.label,
          },
          {
            scope: path,
            where: section.heading.text,
            id: `${slot.id}:note`,
            status: "pending",
            source: `PENDING SLOT ${slot.id} — no approved source yet`,
            text: slot.note,
          },
        );
      }
    }
  }
  rows.push(
    {
      scope: "shared",
      where: "Header wordmark",
      id: BRAND_WORDMARK.id,
      status: provenanceStatus(BRAND_WORDMARK.source),
      source: BRAND_WORDMARK.source,
      text: BRAND_WORDMARK.text,
    },
    {
      scope: "shared",
      where: "Header navigation",
      id: NAV_ARIA_LABEL.id,
      status: provenanceStatus(NAV_ARIA_LABEL.source),
      source: NAV_ARIA_LABEL.source,
      text: NAV_ARIA_LABEL.text,
    },
    ...PUBLIC_NAV_LINKS.map((link) => ({
      scope: "shared" as const,
      where: "Header navigation",
      id: link.id,
      status: provenanceStatus(D),
      source: D,
      text: link.label,
    })),
    {
      scope: "shared",
      where: "Skip link",
      id: SKIP_LINK_LABEL.id,
      status: provenanceStatus(SKIP_LINK_LABEL.source),
      source: SKIP_LINK_LABEL.source,
      text: SKIP_LINK_LABEL.text,
    },
    {
      scope: "shared",
      where: "Draft notice",
      id: DRAFT_NOTICE.id,
      status: provenanceStatus(DRAFT_NOTICE.source),
      source: DRAFT_NOTICE.source,
      text: DRAFT_NOTICE.text,
    },
    {
      scope: "shared",
      where: "Footer home link",
      id: HOME_LINK_LABEL.id,
      status: provenanceStatus(HOME_LINK_LABEL.source),
      source: HOME_LINK_LABEL.source,
      text: HOME_LINK_LABEL.text,
    },
    {
      scope: "shared",
      where: "Footer (all pages)",
      id: FOOTER_MERCHANT_CLAIM.id,
      status: provenanceStatus(FOOTER_MERCHANT_CLAIM.source),
      source: FOOTER_MERCHANT_CLAIM.source,
      text: claimText(FOOTER_MERCHANT_CLAIM),
    },
  );
  return rows;
}

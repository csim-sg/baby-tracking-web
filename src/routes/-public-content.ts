/**
 * Single content source for the public disclosure pages (SPEC-003, issue
 * #57). S1a established the routes/frame; S1b replaces the copy with the
 * complete Strategist-authored four-page deck (issue #57 comment
 * 7272183778) plus its TE-03 correction (comment 7272466337).
 *
 * Strategist copy correction (issue #57 comment 7415326499) is applied on
 * top of the deck. It is row-keyed; no other row is rewritten:
 * - PR-01 and TE-09 read "Initial launch price: SGD 5/month." No GST or
 *   tax wording is added.
 * - PV-09, PV-11–PV-22, PV-25, PV-26, PV-27, TE-14, TE-15, TE-16 and TE-21
 *   are deleted with no replacement text.
 * - SU-02 no longer lists "export during the retention period".
 * - PV-10 is kept: it is true while the MARKETING_ENABLED release flag is
 *   off (its default). It is a present-tense release fact, so it must be
 *   rechecked immediately before publication.
 * - PV-23, PV-24 and TE-11–TE-13 are kept unchanged. Publishing them still
 *   requires matching implemented behaviour and deployment evidence.
 *
 * A second Strategist comment (issue #57 comment 7415926380) supersedes
 * only the residual section text left by that correction:
 * - The PV-S3, PV-S4, TE-S5 and TE-S7 headings read "Product suggestions",
 *   "Analytics", "Account retention" and "Product suggestions and
 *   third-party purchases".
 * - PV-28 and TE-17 are deleted with no replacement.
 * Every other row-level instruction in the first correction stays in force.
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
 * - S8 (#60) fills the former /privacy factual slots with founder-verified
 *   copy (8 Dec 2026). PENDING_SLOT_IDS must stay empty; retired S1a
 *   ownership-slot identifiers must not return.
 * - Still banned in rendered copy: tax/GST, PDPA/GDPR/compliance/
 *   certification/DPO, Discord, consent-gated analytics claims, uptime/SLA,
 *   refund/uptime/recovery guarantees, software-licence premise. Verified
 *   vendor names (Mailgun, Stripe, Google Tag Manager / Google Analytics)
 *   and recovery-copy wording are allowed once founder-verified.
 * - S8 publication (founder 8 Dec 2026): draft notice removed; every public
 *   page shows the effective date `8 December 2026`.
 */

/** Page paths, in navigation order. */
export const PUBLIC_PAGE_PATHS = [
  "/pricing",
  "/privacy",
  "/terms",
  "/support",
  "/about",
] as const;

export type PublicPagePath = (typeof PUBLIC_PAGE_PATHS)[number];

/**
 * Approved source citations (SPEC-003, founder-approved 29 Nov 2026).
 * The deck maps rows to these via the shorthands P2/P3/P4/P5/P6/C/M.
 * No row currently cites C or M: the Strategist copy correction removed
 * every row that did. Both stay in the allowlist.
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
 * Localized factual pending-slot identifiers (greppable tripwires).
 * Empty after S8 slot fill (founder facts, 8 Dec 2026). Retired S1a
 * ownership-slot identifiers must not return.
 */
export const PENDING_SLOT_IDS = [] as const;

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
 * segments — no raw HTML strings, no markdown parser. Internal targets are
 * PublicPagePath; external https URLs are explicit `ext` segments (vendor
 * privacy policies).
 */
export type ClaimSegment =
  | { kind: "text"; text: string }
  | { kind: "link"; text: string; target: PublicPagePath }
  | { kind: "ext"; text: string; href: string };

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
const ext = (label: string, href: string): ClaimSegment => {
  if (!/^https:\/\//.test(href)) {
    throw new Error(`external claim link must be https: ${href}`);
  }
  return { kind: "ext", text: label, href };
};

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

/** Shared navigation entries (header cross-links). */
export const PUBLIC_NAV_LINKS: {
  id: string;
  path: PublicPagePath;
  label: string;
}[] = [
  { id: "NAV-PRICING", path: "/pricing", label: "Pricing" },
  { id: "NAV-PRIVACY", path: "/privacy", label: "Privacy" },
  { id: "NAV-TERMS", path: "/terms", label: "Terms" },
  { id: "NAV-SUPPORT", path: "/support", label: "Support" },
  { id: "NAV-ABOUT", path: "/about", label: "About us" },
];

/**
 * Compact policy links for the free `/` footer and the public-page footer
 * landmark (Pricing covers payment; Privacy; About us). Reuses the same
 * nav row IDs so the provenance map stays single-sourced.
 */
export const FOOTER_POLICY_LINKS = PUBLIC_NAV_LINKS.filter(
  (link) =>
    link.path === "/pricing" ||
    link.path === "/privacy" ||
    link.path === "/about",
);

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
 * Page-level effective date (S8 publication). Founder-directed publish on
 * 8 Dec 2026 (Asia/Singapore). Replaces the former draft notice.
 */
export const EFFECTIVE_DATE: ProvenanceString = {
  id: "EFFECTIVE-DATE",
  source: D,
  text: "Effective date: 8 December 2026",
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
/* across pages (PR-01=TE-09, PR-06=TE-18=SU-05, PV-23=TE-11,             */
/* PV-24=TE-12). Each repetition cites the same approved source and       */
/* shares ONE constant so the wording cannot drift.                       */
/* ------------------------------------------------------------------ */

/**
 * P2 — deck rows PR-01 and TE-09, as replaced by the Strategist copy
 * correction (issue #57 comment 7415326499). The earlier "final amount
 * you pay" sentence overstated permanence and total charge.
 */
const PRICE_CLAIM_SEGMENTS: ClaimSegment[] = [
  t("Initial launch price: SGD 5/month."),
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

/**
 * P5 — deck row TE-13. Its /privacy twin PV-25 was deleted by the
 * Strategist copy correction, which leaves `pending-fr07-retention-details`
 * in place instead.
 */
const RETENTION_CLAIM_SEGMENTS: ClaimSegment[] = [
  t("A locked account's data is retained for two calendar months after access ends, then deleted."),
];

const P2: Provenance = "SPEC-003 FR-02 (price, self-host parity)";
const P4: Provenance =
  "SPEC-003 FR-04 (Stripe-hosted Checkout, case-by-case refunds)";
const P5: Provenance =
  "SPEC-003 FR-05 (access policy; Constraints: Access policy)";
const P6: Provenance = "SPEC-003 FR-06 (support addresses, no Discord)";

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
        // Founder-verified inventory (8 Dec 2026, #60).
        text(
          "PV-40",
          D,
          "Account information is kept for up to 14 days after you deactivate your account or ask us to delete it.",
        ),
        text(
          "PV-41",
          D,
          "Billing records are kept for up to 7 years for accounting and statutory record-keeping.",
        ),
        text(
          "PV-42",
          D,
          "Cookies and sessions that Toddlebook sets are for signing in and keeping you signed in. They last up to 7 days.",
        ),
        text(
          "PV-43",
          D,
          "Operational logs are kept for up to 1 month.",
        ),
      ],
    },
    {
      heading: { id: "PV-S3", source: D, text: "Product suggestions" },
      claims: [
        // PV-09 and PV-11–PV-21 are deleted by the Strategist copy
        // correction, with no replacement. PV-10 stays: it is true while
        // MARKETING_ENABLED is off. Recheck it right before publication.
        text("PV-10", D, "Product suggestions are not currently enabled."),
      ],
    },
    {
      heading: {
        id: "PV-S4",
        source: D,
        text: "Analytics",
      },
      claims: [
        text(
          "PV-44",
          D,
          "On cloud Toddlebook pages where analytics is enabled, we use Google Tag Manager with Google Analytics to understand site use, such as pages viewed.",
        ),
        text(
          "PV-45",
          D,
          "Those analytics scripts run in the browser on the pages where they load and may observe content on those pages. We do not load them on sign-in and related auth pages. We cannot confirm how Google uses information beyond what we configure.",
        ),
        linked(
          "PV-46",
          D,
          t("Google's privacy policy is published at "),
          ext(
            "policies.google.com/privacy",
            "https://policies.google.com/privacy",
          ),
          t("."),
        ),
        text(
          "PV-47",
          D,
          "Cookies that Toddlebook itself sets are for login only. Analytics tools may use their own cookies or similar technologies as described in their policies.",
        ),
      ],
    },
    {
      heading: {
        id: "PV-S5",
        source: D,
        text: "Cancellation, access and retention",
      },
      // PV-26 and PV-27 stay out until #64 and #65 are implemented.
      claims: [
        { id: "PV-23", source: P5, segments: CANCEL_CLAIM_SEGMENTS },
        { id: "PV-24", source: P5, segments: GRACE_CLAIM_SEGMENTS },
        text(
          "PV-48",
          D,
          "Weekly recovery copies are taken for the service. Only the last two copies are kept.",
        ),
        text(
          "PV-49",
          D,
          "If you deactivate your account or request deletion, account information is removed within the account retention period above. Care records follow the locked-account retention rules when access has ended through non-payment or cancellation.",
        ),
        text(
          "PV-50",
          D,
          "After the two-calendar-month locked-account retention period, operators delete eligible account data. There is no automated schedule promise beyond that process.",
        ),
      ],
    },
    {
      heading: {
        id: "PV-S6",
        source: D,
        text: "Providers, locations and operational access",
      },
      claims: [
        linked(
          "PV-51",
          D,
          t("Email delivery uses Mailgun. See "),
          ext(
            "Mailgun's privacy policy",
            "https://www.mailgun.com/legal/privacy-policy/",
          ),
          t("."),
        ),
        linked(
          "PV-52",
          D,
          t("Payments use Stripe. See "),
          ext("Stripe's privacy policy", "https://stripe.com/privacy"),
          t("."),
        ),
        linked(
          "PV-53",
          D,
          t("Analytics uses Google Tag Manager and Google Analytics. See "),
          ext(
            "Google's privacy policy",
            "https://policies.google.com/privacy",
          ),
          t("."),
        ),
        text(
          "PV-54",
          D,
          "Service hosting and the database are in Singapore.",
        ),
        text(
          "PV-55",
          D,
          "Production access is limited to the Toddlebook super-admin operator (currently one person) for running and supporting the service.",
        ),
        text(
          "PV-56",
          D,
          "Recovery copies are taken weekly; only the last two copies are kept.",
        ),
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
          "This notice is effective from 8 December 2026. The effective date identifies the version that applies.",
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
        text: "Account retention",
      },
      // TE-14 and TE-16 (support export) are deleted until #64 is
      // implemented and verified; TE-15 (resubscription restoration) until
      // #65 is. TE-17 is deleted with no replacement as well.
      claims: [
        { id: "TE-13", source: P5, segments: RETENTION_CLAIM_SEGMENTS },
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
        text: "Product suggestions and third-party purchases",
      },
      // TE-21 is deleted while #63 and the deployment evidence stay
      // unresolved.
      claims: [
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
          "These terms are effective from 8 December 2026. The effective date identifies the version that applies.",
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
        // SU-02 as corrected by the Strategist (issue #57 comment
        // 7415326499): "export during the retention period" is removed
        // from the listed support purposes until #64 is implemented.
        text(
          "SU-02",
          D,
          "Use product support for help with Toddlebook, access problems, or questions and requests about your information.",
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

/* ------------------------------------------------------------------ */
/* /about                                                              */
/* ------------------------------------------------------------------ */

export const ABOUT_PAGE: PublicPage = {
  path: "/about",
  metaTitle: { id: "AB-META", source: D, text: "About us — Toddlebook" },
  metaDescription: {
    id: "AB-DESC",
    source: D,
    text: "Who makes Toddlebook and how to reach Antpolis Pte Ltd.",
  },
  h1: { id: "AB-H1", source: D, text: "About us" },
  purpose: {
    id: "AB-PURPOSE",
    source: D,
    text: "Toddlebook is made by Antpolis Pte Ltd in Singapore.",
  },
  sections: [
    {
      heading: { id: "AB-S1", source: D, text: "Who we are" },
      claims: [
        text(
          "AB-00",
          "SPEC-003 FR-03 (merchant identity; Constraints: Merchant)",
          "Antpolis Pte Ltd (UEN 201535855M) operates Toddlebook. Full merchant details appear in the page footer.",
        ),
      ],
    },
    {
      heading: { id: "AB-S2", source: D, text: "What Toddlebook is" },
      claims: [
        text(
          "AB-01",
          D,
          "Toddlebook is a printable 24-hour child-care log for parents and helpers. An optional Toddlebook Cloud subscription adds owner-only digital care logs.",
        ),
      ],
    },
    {
      heading: { id: "AB-S3", source: D, text: "More information" },
      claims: [
        linked(
          "AB-02",
          D,
          t("See "),
          a("Pricing", "/pricing"),
          t(", "),
          a("Privacy", "/privacy"),
          t(", "),
          a("Terms", "/terms"),
          t(", and "),
          a("Support", "/support"),
          t("."),
        ),
      ],
    },
  ],
};

/** All public disclosure pages, keyed by path (navigation order). */
export const PUBLIC_PAGES: Record<PublicPagePath, PublicPage> = {
  "/pricing": PRICING_PAGE,
  "/privacy": PRIVACY_PAGE,
  "/terms": TERMS_PAGE,
  "/support": SUPPORT_PAGE,
  "/about": ABOUT_PAGE,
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
      id: EFFECTIVE_DATE.id,
      status: provenanceStatus(EFFECTIVE_DATE.source),
      source: EFFECTIVE_DATE.source,
      text: EFFECTIVE_DATE.text,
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

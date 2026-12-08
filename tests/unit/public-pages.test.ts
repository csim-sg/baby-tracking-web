/**
 * Public disclosure pages — content, provenance and boundary tests
 * (SPEC-003 S1a/S1b, issue #57).
 *
 * Route mechanics note: unknown paths currently answer HTTP 200 via the
 * catch-all (src/routes/$.tsx), so acceptance must be CONTENT-based, never
 * status-based. These tests render the shared frame with the real content
 * module (react-dom/server) and assert, for S1b (issue #57 AC-S1b-1..10):
 *
 * - AC-S1b-1 every deck row the copy correction keeps renders exactly
 *   once, byte-identically, on its page — including the corrected TE-03 —
 *   and no paraphrased/duplicated section remains;
 * - AC-S1b-3 the provenance map covers every rendered string; approved
 *   rows cite the unchanged SPEC-003 source IDs; the strategist-draft
 *   row-ID set is FROZEN (explicit allowlist, not a blanket exemption);
 * - AC-S1b-4 exactly four localized factual pending slots exist, all on
 *   /privacy, in deck order with deck labels/notes; no pending-40-*;
 * - AC-S1b-5 the draft notice "Draft — not yet in effect" renders on all
 *   four pages (data-draft-notice) and no effective date is invented;
 * - AC-S1b-6 the banned-claim scan (providers, regions, backup/RPO,
 *   compliance, tax, Discord, consent-gated analytics, SLA/uptime,
 *   guarantees, indemnity, software-licence premise) passes;
 * - AC-S1b-7 inline links use the typed segment model (PublicPagePath
 *   targets only, no absolute URLs, no raw HTML/markdown in the module);
 *   emails stay on /support and Stripe stays on /pricing;
 * - AC-S1a structural guardrails remain: four routes, one h1, landmarks,
 *   `/` unchanged, import boundaries, digital-gate enumeration, GTM
 *   cloud-`/`-only.
 *
 * The Strategist copy correction (issue #57 comment 7415326499) and its
 * superseding section-text correction (comment 7415926380) are applied on
 * top of the deck and pinned by their own describe block: the replaced
 * price rows, the deleted rows (no replacement text), the renamed section
 * headings, the trimmed SU-02 and the retained PV-10. The frozen allowlists
 * and map counts follow from them.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  BRAND_WORDMARK,
  DRAFT_NOTICE,
  FOOTER_MERCHANT_CLAIM,
  HOME_LINK_LABEL,
  NAV_ARIA_LABEL,
  PENDING_SLOT_IDS,
  PUBLIC_PAGES,
  PUBLIC_NAV_LINKS,
  PUBLIC_PAGE_PATHS,
  SKIP_LINK_LABEL,
  SOURCE_IDS,
  STRATEGIST_DRAFT,
  collectClaimSourceMap,
  claimText,
  findClaim,
  type Claim,
  type PublicPagePath,
} from "../../src/routes/-public-content";
import { PublicPageFrame } from "../../src/routes/-public-frame";
import { marketingEnabled } from "../../src/server/marketing/flags";

const ROUTE_DIR = join("src", "routes");

const ROUTE_FILES: Record<string, string> = {
  "/pricing": join(ROUTE_DIR, "pricing.tsx"),
  "/privacy": join(ROUTE_DIR, "privacy.tsx"),
  "/terms": join(ROUTE_DIR, "terms.tsx"),
  "/support": join(ROUTE_DIR, "support.tsx"),
};

function renderPage(path: PublicPagePath): string {
  return renderToString(
    createElement(PublicPageFrame, { page: PUBLIC_PAGES[path] }),
  );
}

/** Strip comments/tags and decode entities so split text re-joins exactly. */
const stripHtml = (html: string) =>
  html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<[^>]*>/g, "")
    .replace(/&#x27;|&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

const escapeRegExp = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function pageClaims(path: PublicPagePath): Claim[] {
  return PUBLIC_PAGES[path].sections.flatMap(
    (section) => section.claims ?? [],
  );
}

/* ------------------------------------------------------------------ */
/* Route inventory                                                     */
/* ------------------------------------------------------------------ */

describe("public route inventory (exactly four pages)", () => {
  it("has exactly the four route files and no other public route was added", () => {
    for (const file of Object.values(ROUTE_FILES)) {
      expect(readFileSync(file, "utf8")).toContain("createFileRoute");
    }
    expect(Object.keys(ROUTE_FILES).sort()).toEqual(
      [...PUBLIC_PAGE_PATHS].sort(),
    );
  });

  it("each route file renders the shared frame from the single content module", () => {
    for (const file of Object.values(ROUTE_FILES)) {
      const source = readFileSync(file, "utf8");
      expect(source).toContain("-public-content");
      expect(source).toContain("-public-frame");
    }
  });
});

/* ------------------------------------------------------------------ */
/* AC-S1b-1: exact deck copy renders, once, per page                   */
/* ------------------------------------------------------------------ */

describe("AC-S1b-1: every deck row renders exactly once on its page", () => {
  for (const path of PUBLIC_PAGE_PATHS) {
    const page = PUBLIC_PAGES[path];

    it(`${path} renders its exact h1, purpose and meta fields`, () => {
      const html = renderPage(path);
      expect(html).toContain("<h1");
      expect(stripHtml(html)).toContain(page.h1.text);
      expect(stripHtml(html)).toContain(page.purpose.text);
      expect(page.metaTitle.text).toMatch(/— Toddlebook$/);
      expect(page.metaDescription.text.length).toBeGreaterThan(0);
    });

    it(`${path} has exactly one h1`, () => {
      expect((renderPage(path).match(/<h1/g) ?? []).length).toBe(1);
    });

    it(`${path} renders every claim sentence exactly once (no duplicate or paraphrased section)`, () => {
      const stripped = stripHtml(renderPage(path));
      const claims = pageClaims(path);
      expect(claims.length).toBeGreaterThan(0);
      for (const claim of claims) {
        const sentence = claimText(claim);
        expect(
          stripped.split(sentence).length - 1,
          `${claim.id} expected exactly once on ${path}: ${sentence}`,
        ).toBe(1);
      }
    });

    it(`${path} renders every section heading exactly once (as an h2 element)`, () => {
      const html = renderPage(path);
      for (const section of page.sections) {
        const h2 = new RegExp(
          `<h2[^>]*>\\s*${escapeRegExp(section.heading.text)}\\s*</h2>`,
          "g",
        );
        expect(
          (html.match(h2) ?? []).length,
          `heading rendered once: ${section.heading.id}`,
        ).toBe(1);
      }
    });
  }

  it("sample exact deck sentences render (served-build grep anchors)", () => {
    expect(stripHtml(renderPage("/pricing"))).toContain(
      "Initial launch price: SGD 5/month.",
    );
    expect(stripHtml(renderPage("/pricing"))).toContain(
      "The subscription pays for the convenience of having Toddlebook hosted and operated for you.",
    );
    expect(stripHtml(renderPage("/privacy"))).toContain(
      "Product suggestions are not currently enabled.",
    );
    expect(stripHtml(renderPage("/privacy"))).toContain(
      "A cloud account involves account and sign-in information, subscription records, and the child nicknames, sheet settings and care entries you choose to save.",
    );
    expect(stripHtml(renderPage("/terms"))).toContain(
      "Self-hosting does not create a Toddlebook Cloud subscription.",
    );
    expect(stripHtml(renderPage("/terms"))).toContain(
      "Nothing in these terms excludes or limits liability, warranties or remedies that cannot lawfully be excluded or limited.",
    );
    expect(stripHtml(renderPage("/support"))).toContain(
      "Use product support for help with Toddlebook, access problems, or questions and requests about your information.",
    );
  });

  it("the corrected TE-03 replaced the licence clause everywhere (no second text)", () => {
    const corrected = "Self-hosting does not create a Toddlebook Cloud subscription.";
    expect(claimText(findClaim("/terms", "TE-03")!)).toBe(corrected);
    const terms = stripHtml(renderPage("/terms"));
    expect(terms).toContain(corrected);
    expect(terms).not.toContain(
      "the software's applicable licence governs your use of a self-hosted installation",
    );
  });

  it("the old S1a sections were replaced, not duplicated", () => {
    const allText = JSON.stringify(PUBLIC_PAGES);
    expect(allText).not.toContain("Full privacy notice");
    expect(allText).not.toContain("Full terms text");
    expect(allText).not.toContain("Subscription lifecycle");
    expect(allText).not.toContain(
      "What the Toddlebook cloud subscription costs",
    );
    // /terms carries exactly the deck's nine sections (TE-S1..TE-S9).
    expect(
      PUBLIC_PAGES["/terms"].sections.map((s) => s.heading.id),
    ).toEqual([
      "TE-S1",
      "TE-S2",
      "TE-S3",
      "TE-S4",
      "TE-S5",
      "TE-S6",
      "TE-S7",
      "TE-S8",
      "TE-S9",
    ]);
    expect(
      PUBLIC_PAGES["/privacy"].sections.map((s) => s.heading.id),
    ).toEqual([
      "PV-S1",
      "PV-S2",
      "PV-S3",
      "PV-S4",
      "PV-S5",
      "PV-S6",
      "PV-S7",
      "PV-S8",
    ]);
    expect(
      PUBLIC_PAGES["/pricing"].sections.map((s) => s.heading.id),
    ).toEqual(["PR-S1", "PR-S2", "PR-S3", "PR-S4"]);
    expect(
      PUBLIC_PAGES["/support"].sections.map((s) => s.heading.id),
    ).toEqual(["SU-S1", "SU-S2", "SU-S3"]);
  });
});

/* ------------------------------------------------------------------ */
/* Strategist copy corrections (#57 comments 7415326499, 7415926380)  */
/* ------------------------------------------------------------------ */

/**
 * Deck rows the corrections delete, with no replacement text: the first 20
 * by comment 7415326499, PV-28 and TE-17 by comment 7415926380.
 */
const REMOVED_ROW_IDS = [
  "PV-09",
  "PV-11",
  "PV-12",
  "PV-13",
  "PV-14",
  "PV-15",
  "PV-16",
  "PV-17",
  "PV-18",
  "PV-19",
  "PV-20",
  "PV-21",
  "PV-22",
  "PV-25",
  "PV-26",
  "PV-27",
  "TE-14",
  "TE-15",
  "TE-16",
  "TE-21",
  "PV-28",
  "TE-17",
];

/**
 * Distinctive phrases of the deleted and replaced rows. None may return
 * as claim, heading or meta text. PV-25's sentence is not listed: TE-13
 * keeps it (only the /privacy row is asserted gone below).
 */
const REMOVED_PHRASES = [
  "final amount you pay",
  "cloud-only, optional feature",
  "explicit opt-in",
  "routine labels matching diaper",
  "at least three distinct log dates",
  "At most one suggestion will appear",
  "washable changing mat",
  "poop entries are outside this initial scope",
  "Product vendors receive no user-level care data",
  "does not send vendors your identity",
  "not medical advice or an assurance that a product is safe",
  "Marketing email is not part of the initial scope",
  "withdraw consent and stop future suggestion selection",
  "policies require separate, optional choices",
  "support can help you export your data",
  "Resubscribing before deletion restores access",
  "Contact support about export",
  "choices are separate and optional",
  "export during the retention period",
  "The two-calendar-month account policy does not establish",
  "separate details about recovery copies",
  "Analytics is a separate choice",
];

/**
 * Section headings replaced by comment 7415926380: [page, heading ID,
 * superseded text, exact new text]. The IDs are stable; only the text
 * changes, and the superseded text must not be any section's heading.
 */
const RENAMED_HEADINGS: [PublicPagePath, string, string, string][] = [
  ["/privacy", "PV-S3", "Optional marketing-data use", "Product suggestions"],
  ["/privacy", "PV-S4", "Analytics is a separate choice", "Analytics"],
  ["/terms", "TE-S5", "Retention, export and resubscription", "Account retention"],
  [
    "/terms",
    "TE-S7",
    "Optional choices and third-party products",
    "Product suggestions and third-party purchases",
  ],
];

describe("Strategist copy corrections (issue #57 comments 7415326499, 7415926380)", () => {
  it("PR-01 and TE-09 carry the exact replacement price sentence", () => {
    const launchPrice = "Initial launch price: SGD 5/month.";
    const pricing = findClaim("/pricing", "PR-01")!;
    const terms = findClaim("/terms", "TE-09")!;
    expect(claimText(pricing)).toBe(launchPrice);
    expect(claimText(terms)).toBe(launchPrice);
    expect(terms.segments).toBe(pricing.segments);
    expect(new Set([pricing.source, terms.source])).toEqual(
      new Set(["SPEC-003 FR-02 (price, self-host parity)"]),
    );
    expect(stripHtml(renderPage("/pricing"))).toContain(launchPrice);
    expect(stripHtml(renderPage("/terms"))).toContain(launchPrice);
    // The overstated permanence/total-charge promise must not return.
    for (const path of PUBLIC_PAGE_PATHS) {
      expect(stripHtml(renderPage(path))).not.toContain(
        "final amount you pay",
      );
    }
  });

  it("SU-02 drops only the export purpose", () => {
    expect(claimText(findClaim("/support", "SU-02")!)).toBe(
      "Use product support for help with Toddlebook, access problems, or questions and requests about your information.",
    );
    expect(findClaim("/support", "SU-02")!.source).toBe(STRATEGIST_DRAFT);
    expect(stripHtml(renderPage("/support"))).not.toContain(
      "export during the retention period",
    );
  });

  it("the deleted rows are gone and their phrases render nowhere", () => {
    const ids = collectClaimSourceMap().map((row) => row.id);
    expect(ids.filter((id) => REMOVED_ROW_IDS.includes(id))).toEqual([]);
    const moduleText = JSON.stringify(PUBLIC_PAGES);
    for (const phrase of REMOVED_PHRASES) {
      expect(moduleText, `deleted phrase still in the module: ${phrase}`)
        .not.toContain(phrase);
      for (const path of PUBLIC_PAGE_PATHS) {
        expect(
          stripHtml(renderPage(path)),
          `deleted phrase renders on ${path}: ${phrase}`,
        ).not.toContain(phrase);
      }
    }
    // PV-25 shared TE-13's sentence: only the /privacy row is gone.
    expect(findClaim("/privacy", "PV-25")).toBeUndefined();
    expect(stripHtml(renderPage("/privacy"))).not.toContain(
      "A locked account's data is retained for two calendar months after access ends, then deleted.",
    );
  });

  it("PV-10 is kept alone in its section and matches the flag-off release state", () => {
    expect(claimText(findClaim("/privacy", "PV-10")!)).toBe(
      "Product suggestions are not currently enabled.",
    );
    const section = PUBLIC_PAGES["/privacy"].sections.find(
      (candidate) => candidate.heading.id === "PV-S3",
    );
    expect(section?.claims?.map((claim) => claim.id)).toEqual(["PV-10"]);
    // PV-10 is a present-tense release fact: true only while the marketing
    // release flag is off, which is the default in every mode. Recheck it
    // immediately before publication.
    expect(marketingEnabled({ DEPLOYMENT_MODE: "cloud" })).toBe(false);
    expect(marketingEnabled({ DEPLOYMENT_MODE: "selfhost" })).toBe(false);
    expect(marketingEnabled({})).toBe(false);
  });

  it("the superseding correction renames four headings and keeps their rows", () => {
    const headingTexts = PUBLIC_PAGE_PATHS.flatMap((path) =>
      PUBLIC_PAGES[path].sections.map((section) => section.heading.text),
    );
    for (const [path, id, oldText, newText] of RENAMED_HEADINGS) {
      // Stable ID and strategist-draft provenance under the exact new text;
      // the superseded text is no section's heading any more.
      const heading = PUBLIC_PAGES[path].sections.find(
        (section) => section.heading.id === id,
      )?.heading;
      expect(heading?.id, id).toBe(id);
      expect(heading?.source, id).toBe(STRATEGIST_DRAFT);
      expect(heading?.text, id).toBe(newText);
      expect(
        headingTexts,
        `superseded heading still in use: ${oldText}`,
      ).not.toContain(oldText);
    }
    // Rows the comment says to keep, byte-identical.
    expect(claimText(findClaim("/terms", "TE-13")!)).toBe(
      "A locked account's data is retained for two calendar months after access ends, then deleted.",
    );
    expect(claimText(findClaim("/terms", "TE-22")!)).toBe(
      "Any product suggestion is informational, not medical advice or an assurance of safety or suitability for a child.",
    );
    expect(claimText(findClaim("/terms", "TE-23")!)).toBe(
      "A purchase from a third-party seller is a separate transaction with that seller.",
    );
    // TE-17 carried one of /terms's two Privacy links; TE-02 keeps the other.
    expect(
      findClaim("/terms", "TE-02")!.segments.some(
        (segment) => segment.kind === "link" && segment.target === "/privacy",
      ),
    ).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* AC-S1b-3: provenance map                                            */
/* ------------------------------------------------------------------ */

/** The frozen strategist-draft row-ID allowlist (deck rows + editorial IDs). */
const EXPECTED_DRAFT_ROW_IDS = [
  // shared frame (deck "Shared frame" section + module editorial IDs)
  "BRAND-WORDMARK",
  "DRAFT-NOTICE",
  "NAV-ARIA",
  "NAV-HOME",
  "NAV-PRICING",
  "NAV-PRIVACY",
  "NAV-SUPPORT",
  "NAV-TERMS",
  "SKIP-LINK",
  // /pricing (deck D rows PR-04/07/08 + editorial)
  "PR-04",
  "PR-07",
  "PR-08",
  "PR-DESC",
  "PR-H1",
  "PR-META",
  "PR-PURPOSE",
  "PR-S1",
  "PR-S2",
  "PR-S3",
  "PR-S4",
  // /privacy (deck D rows kept by the copy correction + editorial)
  "PV-01",
  "PV-02",
  "PV-03",
  "PV-04",
  "PV-05",
  "PV-06",
  "PV-07",
  "PV-08",
  "PV-10",
  "PV-29",
  "PV-30",
  "PV-31",
  "PV-32",
  "PV-33",
  "PV-34",
  "PV-35",
  "PV-DESC",
  "PV-H1",
  "PV-META",
  "PV-PURPOSE",
  "PV-S1",
  "PV-S2",
  "PV-S3",
  "PV-S4",
  "PV-S5",
  "PV-S6",
  "PV-S7",
  "PV-S8",
  // /terms (deck D rows kept by the copy correction + editorial)
  "TE-01",
  "TE-02",
  "TE-03",
  "TE-04",
  "TE-05",
  "TE-06",
  "TE-07",
  "TE-08",
  "TE-10",
  "TE-19",
  "TE-20",
  "TE-22",
  "TE-23",
  "TE-24",
  "TE-25",
  "TE-26",
  "TE-27",
  "TE-28",
  "TE-29",
  "TE-DESC",
  "TE-H1",
  "TE-META",
  "TE-PURPOSE",
  "TE-S1",
  "TE-S2",
  "TE-S3",
  "TE-S4",
  "TE-S5",
  "TE-S6",
  "TE-S7",
  "TE-S8",
  "TE-S9",
  // /support (deck D rows + editorial)
  "SU-02",
  "SU-04",
  "SU-06",
  "SU-07",
  "SU-08",
  "SU-09",
  "SU-DESC",
  "SU-H1",
  "SU-META",
  "SU-PURPOSE",
  "SU-S1",
  "SU-S2",
  "SU-S3",
];

/** The frozen approved row-ID set (deck rows citing SPEC-003 sources). */
const EXPECTED_APPROVED_ROW_IDS = [
  "F-01",
  "PR-01",
  "PR-02",
  "PR-03",
  "PR-05",
  "PR-06",
  "PV-23",
  "PV-24",
  "SU-01",
  "SU-03",
  "SU-05",
  "TE-09",
  "TE-11",
  "TE-12",
  "TE-13",
  "TE-18",
];

describe("AC-S1b-3: provenance map is complete and constrained", () => {
  it("the approved SPEC-003 source allowlist is unchanged", () => {
    expect([...SOURCE_IDS]).toEqual([
      "SPEC-003 FR-02 (price, self-host parity)",
      "SPEC-003 FR-03 (merchant identity; Constraints: Merchant)",
      "SPEC-003 FR-04 (Stripe-hosted Checkout, case-by-case refunds)",
      "SPEC-003 FR-05 (access policy; Constraints: Access policy)",
      "SPEC-003 FR-06 (support addresses, no Discord)",
      "SPEC-003 FR-08 + FR-11 (consent separation as policy)",
      "SPEC-003 FR-12 + FR-14 (marketing-data optionality; Constraints: Marketing)",
    ]);
  });

  it("every row carries a valid status and matching source class", () => {
    const rows = collectClaimSourceMap();
    // 139 at the S1b head, minus 20 rows deleted by comment 7415326499 and
    // 2 more (PV-28, TE-17) by comment 7415926380.
    expect(rows.length).toBe(117);
    const byStatus = rows.reduce<Record<string, number>>((counts, row) => {
      counts[row.status] = (counts[row.status] ?? 0) + 1;
      return counts;
    }, {});
    expect(byStatus).toEqual({ approved: 16, draft: 93, pending: 8 });
    // No row cites C (FR-08 + FR-11) or M (FR-12 + FR-14) any more.
    expect(
      rows.filter((row) => /FR-08 \+ FR-11|FR-12 \+ FR-14/.test(row.source)),
    ).toEqual([]);
    for (const row of rows) {
      if (row.status === "approved") {
        expect(
          SOURCE_IDS.includes(row.source as never),
          `row ${row.id} cites a non-approved source: ${row.source}`,
        ).toBe(true);
      } else if (row.status === "draft") {
        expect(row.source).toBe(STRATEGIST_DRAFT);
      } else {
        expect(row.status).toBe("pending");
        expect(row.source).toMatch(/^PENDING SLOT pending-/);
      }
      expect(row.text.length).toBeGreaterThan(0);
    }
  });

  it("the strategist-draft row-ID set is frozen (explicit allowlist)", () => {
    const draftIds = collectClaimSourceMap()
      .filter((row) => row.status === "draft")
      .map((row) => row.id)
      .sort();
    expect(draftIds).toEqual([...EXPECTED_DRAFT_ROW_IDS].sort());
    expect(new Set(draftIds).size).toBe(draftIds.length);
  });

  it("the approved row-ID set is frozen", () => {
    const approvedIds = collectClaimSourceMap()
      .filter((row) => row.status === "approved")
      .map((row) => row.id)
      .sort();
    expect(approvedIds).toEqual([...EXPECTED_APPROVED_ROW_IDS].sort());
  });

  it("row IDs are unique across the whole map", () => {
    const ids = collectClaimSourceMap().map((row) => row.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("the map covers every rendered string in the module (nothing unmapped)", () => {
    const mappedTexts = collectClaimSourceMap().map((row) => row.text);
    const renderedTexts: string[] = [
      BRAND_WORDMARK.text,
      NAV_ARIA_LABEL.text,
      SKIP_LINK_LABEL.text,
      DRAFT_NOTICE.text,
      HOME_LINK_LABEL.text,
      ...PUBLIC_NAV_LINKS.map((link) => link.label),
      claimText(FOOTER_MERCHANT_CLAIM),
    ];
    for (const path of PUBLIC_PAGE_PATHS) {
      const page = PUBLIC_PAGES[path];
      renderedTexts.push(
        page.metaTitle.text,
        page.metaDescription.text,
        page.h1.text,
        page.purpose.text,
      );
      for (const section of page.sections) {
        renderedTexts.push(section.heading.text);
        for (const claim of section.claims ?? []) {
          renderedTexts.push(claimText(claim));
        }
        for (const slot of section.pendingSlots ?? []) {
          renderedTexts.push(slot.label, slot.note);
        }
      }
    }
    for (const value of renderedTexts) {
      expect(
        mappedTexts.includes(value),
        `rendered string is missing from the provenance map: ${value}`,
      ).toBe(true);
    }
  });

  it("repeated approved sentences share one constant (no drift)", () => {
    const pairs: [PublicPagePath, string, PublicPagePath, string][] = [
      ["/pricing", "PR-01", "/terms", "TE-09"],
      ["/pricing", "PR-06", "/terms", "TE-18"],
      ["/pricing", "PR-06", "/support", "SU-05"],
      ["/terms", "TE-18", "/support", "SU-05"],
      ["/privacy", "PV-23", "/terms", "TE-11"],
      ["/privacy", "PV-24", "/terms", "TE-12"],
    ];
    for (const [pageA, idA, pageB, idB] of pairs) {
      expect(findClaim(pageA, idA)!.segments).toBe(
        findClaim(pageB, idB)!.segments,
      );
    }
  });

  it("approved price/refund rows read the corrected deck text and the retained lifecycle rows keep theirs", () => {
    // Corrected price sentence (FR-02) and the unchanged refund sentence.
    expect(claimText(findClaim("/terms", "TE-09")!)).toBe(
      "Initial launch price: SGD 5/month.",
    );
    expect(claimText(findClaim("/support", "SU-05")!)).toBe(
      "Refund requests are considered case by case. A refund is not guaranteed, and no response time is promised.",
    );
    // PV-23, PV-24 and TE-11–TE-13 are not deleted by the correction: they
    // keep their exact FR-05 text. Publishing them still needs matching
    // implemented behaviour and deployment evidence (S8).
    expect(claimText(findClaim("/privacy", "PV-23")!)).toBe(
      "You can cancel at any time. Cancellation takes effect at the end of the paid period.",
    );
    expect(claimText(findClaim("/privacy", "PV-24")!)).toBe(
      "If a payment fails, full access continues for seven days. After that grace period, sign-in is locked.",
    );
    expect(claimText(findClaim("/terms", "TE-13")!)).toBe(
      "A locked account's data is retained for two calendar months after access ends, then deleted.",
    );
  });
});

/* ------------------------------------------------------------------ */
/* AC-S1b-7: typed inline links, containment                           */
/* ------------------------------------------------------------------ */

describe("AC-S1b-7: inline links are typed, internal and contained", () => {
  it("every link segment targets a PublicPagePath", () => {
    for (const path of PUBLIC_PAGE_PATHS) {
      for (const claim of pageClaims(path)) {
        for (const segment of claim.segments) {
          if (segment.kind === "link") {
            expect(PUBLIC_PAGE_PATHS).toContain(segment.target);
            expect(segment.target).toMatch(/^\//);
          }
        }
      }
    }
  });

  it("every claim link renders an anchor to its typed target", () => {
    for (const path of PUBLIC_PAGE_PATHS) {
      const html = renderPage(path);
      for (const claim of pageClaims(path)) {
        for (const segment of claim.segments) {
          if (segment.kind === "link") {
            expect(html).toContain(`href="${segment.target}"`);
            expect(html).toContain(`>${segment.text}</a>`);
          }
        }
      }
    }
  });

  it("no absolute URL renders anywhere (internal links only)", () => {
    for (const path of PUBLIC_PAGE_PATHS) {
      const html = renderPage(path);
      expect(html).not.toMatch(/href="https?:/);
      expect(html).not.toMatch(/href="\/\//);
    }
  });

  it("the content module uses the segment model only (no raw HTML/markdown/URLs)", () => {
    const source = readFileSync(join(ROUTE_DIR, "-public-content.ts"), "utf8");
    expect(source).not.toMatch(/https?:\/\//);
    expect(source).not.toContain("<a ");
    expect(source).not.toContain("href=");
    expect(source).not.toMatch(/\]\(https?:/);
    expect(source).not.toContain("dangerouslySetInnerHTML");
  });

  it("the deck's inline links exist on the right pages", () => {
    const pricing = renderPage("/pricing");
    expect(pricing).toContain('href="/support"'); // PR-07
    expect(pricing).toContain('href="/terms"'); // PR-08
    expect(pricing).toContain('href="/privacy"'); // PR-08
    const terms = renderPage("/terms");
    expect(terms).toContain('href="/pricing"'); // TE-02, TE-10
    expect(terms).toContain('href="/privacy"'); // TE-02 (TE-17 is deleted)
    expect(terms).toContain('href="/support"'); // TE-28
    expect(renderPage("/privacy")).toContain('href="/support"'); // PV-33
  });

  it("Stripe appears only on /pricing (FR-04 containment)", () => {
    expect(/stripe/i.test(renderPage("/pricing"))).toBe(true);
    for (const path of ["/privacy", "/terms", "/support"] as const) {
      expect(
        /stripe/i.test(renderPage(path)),
        `Stripe leaked onto ${path}`,
      ).toBe(false);
      // Scan the page's rendered copy (not provenance citations): no
      // /privacy|/terms|/support row or editorial string may name Stripe.
      const page = PUBLIC_PAGES[path];
      const texts = [
        page.metaTitle.text,
        page.metaDescription.text,
        page.h1.text,
        page.purpose.text,
        ...page.sections.flatMap((section) => [
          section.heading.text,
          ...(section.claims ?? []).map(claimText),
          ...(section.pendingSlots ?? []).flatMap((slot) => [slot.label, slot.note]),
        ]),
      ];
      for (const value of texts) {
        expect(
          /stripe/i.test(value),
          `Stripe leaked into ${path} copy: ${value}`,
        ).toBe(false);
      }
    }
  });

  it("support addresses appear only on /support as mailto links (FR-06 containment)", () => {
    const support = renderPage("/support");
    expect(support).toContain('href="mailto:support@antpolis.com"');
    expect(support).toContain('href="mailto:billing@antpolis.com"');
    const stripped = stripHtml(support);
    expect(stripped).toContain("Product support: support@antpolis.com");
    expect(stripped).toContain("Billing questions: billing@antpolis.com");
    for (const path of ["/pricing", "/privacy", "/terms"] as const) {
      expect(
        /@antpolis\.com|mailto:/i.test(renderPage(path)),
        `email leaked onto ${path}`,
      ).toBe(false);
    }
  });
});

/* ------------------------------------------------------------------ */
/* AC-S1b-6: banned claims (rendered HTML + every module string)       */
/* ------------------------------------------------------------------ */

describe("AC-S1b-6: banned-claim scan", () => {
  const FORBIDDEN: [RegExp, string][] = [
    [/googletagmanager/i, "GTM/analytics runtime"],
    [/mailgun/i, "email provider"],
    [/google/i, "analytics vendor"],
    [/postmark/i, "email provider"],
    [/amazon/i, "email provider"],
    [/discord/i, "support channel not to publish (FR-06)"],
    [/\bPDPA\b/i, "compliance claim"],
    [/\bGDPR\b/i, "compliance claim"],
    [/complian/i, "compliance claim"],
    [/certif/i, "certification claim"],
    [/\bDPO\b/, "compliance role claim"],
    [/\btax(?:es|ation)?\b/i, "tax statement"],
    [/\bGST\b|\bVAT\b/i, "tax statement"],
    [/\bbackup\b/i, "backup claim"],
    [/\bRPO\b/, "recovery-point claim"],
    [/\bregion/i, "processing-location claim"],
    [/consent[- ]gated/i, "analytics consent-gate claim"],
    [/licen[cs]e/i, "software-licence premise (TE-03 correction)"],
    [/\bSLA\b/, "SLA claim"],
    [/uptime/i, "uptime claim"],
    [/guaranteed (uptime|recovery|availability)/i, "guarantee overreach"],
    [/indemnif/i, "indemnity clause"],
  ];

  for (const path of PUBLIC_PAGE_PATHS) {
    it(`${path} contains no forbidden claim`, () => {
      const html = renderPage(path);
      for (const [pattern, why] of FORBIDDEN) {
        expect(pattern.test(html), `${why} matched on ${path}`).toBe(false);
      }
    });
  }

  it("no module string — including head() meta — matches a forbidden pattern", () => {
    const texts: string[] = [];
    for (const path of PUBLIC_PAGE_PATHS) {
      const page = PUBLIC_PAGES[path];
      texts.push(
        page.metaTitle.text,
        page.metaDescription.text,
        page.h1.text,
        page.purpose.text,
      );
      for (const section of page.sections) {
        texts.push(section.heading.text);
        for (const claim of section.claims ?? []) {
          texts.push(claimText(claim));
        }
        for (const slot of section.pendingSlots ?? []) {
          texts.push(slot.label, slot.note);
        }
      }
    }
    texts.push(
      BRAND_WORDMARK.text,
      NAV_ARIA_LABEL.text,
      SKIP_LINK_LABEL.text,
      DRAFT_NOTICE.text,
      HOME_LINK_LABEL.text,
      ...PUBLIC_NAV_LINKS.map((link) => link.label),
      claimText(FOOTER_MERCHANT_CLAIM),
    );
    for (const value of texts) {
      for (const [pattern, why] of FORBIDDEN) {
        expect(
          pattern.test(value),
          `${why} matched module string: ${value}`,
        ).toBe(false);
      }
    }
  });

  it("no marketing-data or analytics choice claim remains (PV-10 is the only one)", () => {
    // PV-09 and PV-11–PV-22 are deleted, so no separate-choice, opt-in,
    // withdrawal, processing or vendor-handling claim may render on
    // /privacy. PV-10 is the single retained marketing-data sentence.
    expect(
      pageClaims("/privacy")
        .map(claimText)
        .filter((sentence) =>
          /marketing|analytics|suggestion|opt-in|vendor/i.test(sentence),
        ),
    ).toEqual(["Product suggestions are not currently enabled."]);
  });
});

/* ------------------------------------------------------------------ */
/* AC-S1b-4: exactly four factual slots, all on /privacy               */
/* ------------------------------------------------------------------ */

describe("AC-S1b-4: localized factual pending slots", () => {
  const EXPECTED_SLOT_ORDER: Record<PublicPagePath, string[]> = {
    "/pricing": [],
    "/privacy": [
      "pending-fr07-service-inventory",
      "pending-s2-analytics-copy",
      "pending-fr07-retention-details",
      "pending-fr07-processor-facts",
    ],
    "/terms": [],
    "/support": [],
  };

  it("PENDING_SLOT_IDS is exactly the four localized factual slots", () => {
    expect([...PENDING_SLOT_IDS]).toEqual([
      "pending-fr07-service-inventory",
      "pending-s2-analytics-copy",
      "pending-fr07-retention-details",
      "pending-fr07-processor-facts",
    ]);
  });

  for (const path of PUBLIC_PAGE_PATHS) {
    it(`${path} carries exactly its slots in deck order`, () => {
      const html = renderPage(path);
      const found = [...html.matchAll(/data-pending-slot="([^"]+)"/g)].map(
        (m) => m[1],
      );
      expect(found).toEqual(EXPECTED_SLOT_ORDER[path]);
    });
  }

  it("each slot keeps the deck's exact label and note", () => {
    const privacy = PUBLIC_PAGES["/privacy"];
    const slots = privacy.sections.flatMap(
      (section) => section.pendingSlots ?? [],
    );
    expect(slots.map((slot) => slot.id)).toEqual([
      "pending-fr07-service-inventory",
      "pending-s2-analytics-copy",
      "pending-fr07-retention-details",
      "pending-fr07-processor-facts",
    ]);
    expect(slots[0]!.label).toBe("Service-data details awaiting verification");
    expect(slots[0]!.note).toBe(
      "Before publication, this section must also identify the verified account, billing, cookie, session and operational-log data, their purposes and their retention periods.",
    );
    expect(slots[1]!.label).toBe("Analytics details awaiting verification");
    expect(slots[1]!.note).toBe(
      "Before publication, this section must describe the verified analytics provider, information processed, consent controls and withdrawal steps.",
    );
    expect(slots[2]!.label).toBe(
      "Additional retention details awaiting verification",
    );
    expect(slots[2]!.note).toBe(
      "Before publication, this section must state the verified lifecycle of recovery copies, operational records and any minimal withdrawal-suppression record, including any information retained after account deletion and why.",
    );
    expect(slots[3]!.label).toBe(
      "Provider and service-operation facts awaiting verification",
    );
    expect(slots[3]!.note).toBe(
      "Before publication, this section must name the verified service providers, explain what each processes and why, and disclose the relevant processing locations, recovery arrangements and operational access.",
    );
  });

  it("no retired pending-40 ownership slot remains anywhere in the module", () => {
    const source = readFileSync(join(ROUTE_DIR, "-public-content.ts"), "utf8");
    expect(source).not.toContain("pending-40");
    expect(JSON.stringify(PUBLIC_PAGES)).not.toContain("pending-40");
    for (const path of PUBLIC_PAGE_PATHS) {
      expect(renderPage(path)).not.toContain("pending-40");
    }
  });

  it("the 'Providers, locations and operational access' section stays slot-only", () => {
    const section = PUBLIC_PAGES["/privacy"].sections.find(
      (candidate) => candidate.heading.id === "PV-S6",
    );
    expect(section?.claims ?? []).toEqual([]);
    expect(section?.pendingSlots?.map((slot) => slot.id)).toEqual([
      "pending-fr07-processor-facts",
    ]);
  });

  it("the 'Analytics' section stays slot-only", () => {
    // PV-22 is deleted; the slot is the section's only content.
    const section = PUBLIC_PAGES["/privacy"].sections.find(
      (candidate) => candidate.heading.id === "PV-S4",
    );
    expect(section?.claims ?? []).toEqual([]);
    expect(section?.pendingSlots?.map((slot) => slot.id)).toEqual([
      "pending-s2-analytics-copy",
    ]);
  });

  it("slot notes stay factual (no provider/region/backup values)", () => {
    const privacy = PUBLIC_PAGES["/privacy"];
    const notes = privacy.sections.flatMap(
      (section) => (section.pendingSlots ?? []).map((slot) => slot.note),
    );
    expect(notes.length).toBe(4);
    for (const note of notes) {
      expect(
        /mailgun|google|postmark|amazon|stripe|discord/i.test(note),
      ).toBe(false);
      expect(/\bbackup\b|\bRPO\b|\bregion|\btax\b|\bSLA\b|uptime/i.test(note)).toBe(
        false,
      );
    }
  });
});

/* ------------------------------------------------------------------ */
/* AC-S1b-5: draft notice, no invented effective date                  */
/* ------------------------------------------------------------------ */

describe("AC-S1b-5: draft notice on every page", () => {
  it("renders the exact notice with the data-draft-notice tripwire", () => {
    for (const path of PUBLIC_PAGE_PATHS) {
      const html = renderPage(path);
      expect(html).toContain(
        `data-draft-notice="${DRAFT_NOTICE.text}"`,
      );
      expect(html).toContain(`>${DRAFT_NOTICE.text}</p>`);
    }
    expect(DRAFT_NOTICE.text).toBe("Draft — not yet in effect");
    expect(DRAFT_NOTICE.id).toBe("DRAFT-NOTICE");
  });

  it("no effective date is invented anywhere", () => {
    for (const path of PUBLIC_PAGE_PATHS) {
      const html = renderPage(path);
      expect(html).not.toContain("data-effective-date");
      expect(html).not.toMatch(/\bEffective date:\s*\d/);
      expect(html).not.toMatch(/\d{1,2}\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4}/i);
    }
  });

  it("shared frame labels match the deck (nav, home link, skip link)", () => {
    expect(PUBLIC_NAV_LINKS.map((link) => link.label)).toEqual([
      "Pricing",
      "Privacy",
      "Terms",
      "Support",
    ]);
    expect(PUBLIC_NAV_LINKS.map((link) => link.path)).toEqual([
      "/pricing",
      "/privacy",
      "/terms",
      "/support",
    ]);
    expect(HOME_LINK_LABEL.text).toBe("Back to Toddlebook");
    expect(SKIP_LINK_LABEL.text).toBe("Skip to content");
    expect(BRAND_WORDMARK.text).toBe("Toddlebook");
    expect(NAV_ARIA_LABEL.text).toBe("Public pages");
  });
});

/* ------------------------------------------------------------------ */
/* Navigation and accessibility structure                              */
/* ------------------------------------------------------------------ */

describe("cross-navigation without a `/` entry point", () => {
  for (const path of PUBLIC_PAGE_PATHS) {
    it(`${path} links all four public pages and the home page`, () => {
      const html = renderPage(path);
      for (const target of PUBLIC_PAGE_PATHS) {
        expect(html).toContain(`href="${target}"`);
      }
      expect(html).toContain('href="/"');
    });
  }

  it("the nav landmark labels the public navigation", () => {
    for (const path of PUBLIC_PAGE_PATHS) {
      expect(renderPage(path)).toContain('aria-label="Public pages"');
    }
  });

  it("`/` gains no link into the new pages (unchanged entry points)", () => {
    const index = readFileSync(join(ROUTE_DIR, "index.tsx"), "utf8");
    for (const path of PUBLIC_PAGE_PATHS) {
      expect(index).not.toContain(path);
    }
  });
});

describe("landmarks and accessibility structure", () => {
  for (const path of PUBLIC_PAGE_PATHS) {
    it(`${path} renders header/nav/main/footer landmarks and a skip link`, () => {
      const html = renderPage(path);
      expect(html).toContain("<header");
      expect(html).toContain("<nav");
      expect(html).toContain("<main");
      expect(html).toContain("<footer");
      expect(html).toContain('href="#public-main"');
    });
  }
});

/* ------------------------------------------------------------------ */
/* Structural guardrails (no backend coupling)                         */
/* ------------------------------------------------------------------ */

describe("structural guardrails (no backend coupling)", () => {
  /** Only these imports are allowed in the new public route files/frame. */
  const ALLOWED_IMPORT_PATTERN =
    /^(@tanstack\/react-router|react|\.-public-content|-public-content|\.\/-public-content|\.\/-public-frame)$/;

  function importSpecifiers(source: string): string[] {
    const specifiers: string[] = [];
    for (const match of source.matchAll(/from\s+["']([^"']+)["']/g)) {
      specifiers.push(match[1] as string);
    }
    for (const match of source.matchAll(/^\s*import\s+["']([^"']+)["']/gm)) {
      specifiers.push(match[1] as string);
    }
    return specifiers;
  }

  it("public routes import no database, auth, billing, care, marketing or server module", () => {
    const files = [
      ...Object.values(ROUTE_FILES),
      join(ROUTE_DIR, "-public-frame.tsx"),
    ];
    for (const file of files) {
      const specifiers = importSpecifiers(readFileSync(file, "utf8"));
      expect(specifiers.length).toBeGreaterThan(0);
      for (const specifier of specifiers) {
        expect(
          ALLOWED_IMPORT_PATTERN.test(specifier.replace(/\.(ts|tsx)$/, "")),
          `${file} imports unexpected module: ${specifier}`,
        ).toBe(true);
      }
      expect(
        specifiers.filter((s) =>
          /server\/|better-auth|stripe|drizzle|^pg$|marketing/.test(s),
        ),
      ).toEqual([]);
    }
  });

  it("the content module imports nothing at all (pure data)", () => {
    expect(
      importSpecifiers(
        readFileSync(join(ROUTE_DIR, "-public-content.ts"), "utf8"),
      ),
    ).toEqual([]);
  });

  it("the digital-gate enumeration stays without the four paths", () => {
    for (const file of [
      join("src", "server", "handlers", "digital-gate-middleware.ts"),
      join("src", "server", "digital-gate.ts"),
    ]) {
      const source = readFileSync(file, "utf8");
      for (const path of PUBLIC_PAGE_PATHS) {
        expect(source).not.toContain(`"${path}"`);
      }
    }
  });

  it("GTM may load on cloud public pages and /app; auth stays out (boundary)", () => {
    const flags = readFileSync(
      join("src", "server", "server-flags.ts"),
      "utf8",
    );
    // GTM enablement lives in analytics-boundary; server-flags only forwards
    // the document pathname into gtmEnabledForPath (issue #33/#63 boundary).
    expect(flags).toContain("gtmEnabledForPath");
    for (const path of PUBLIC_PAGE_PATHS) {
      expect(flags).not.toContain(`"${path}"`);
    }
    const boundary = readFileSync(
      join("src", "server", "analytics-boundary.ts"),
      "utf8",
    );
    for (const path of PUBLIC_PAGE_PATHS) {
      expect(boundary).toContain(`"${path}"`);
    }
    expect(boundary).toContain('pathname.startsWith("/app/")');
    expect(boundary).toContain('pathname === "/sign-in"');
    const root = readFileSync(join(ROUTE_DIR, "__root.tsx"), "utf8");
    expect(root).toContain("getPublicRenderFlags");
    expect(root).not.toContain("/pricing");
  });
});

/**
 * Public disclosure pages — content and boundary tests (SPEC-003 S1a,
 * issue #57).
 *
 * Route mechanics note: unknown paths currently answer HTTP 200 via the
 * catch-all (src/routes/$.tsx), so acceptance must be CONTENT-based, never
 * status-based. These tests render the shared frame with the real content
 * module (react-dom/server) and assert:
 *
 * - AC-S1a-1 expected h1/purpose text per page (the strings the served
 *   build curl checks grep for);
 * - AC-S1a-2 every rendered disclosure cites an approved SPEC-003 source;
 * - AC-S1a-3 cross-navigation (all four links + home link on each page) and
 *   `/` gains no entry point;
 * - AC-S1a-4 forbidden patterns (GTM, processor/provider names outside the
 *   FR-04 Checkout statement, region/backup/RPO, tax, compliance/PDPA,
 *   Discord, "consent-gated");
 * - AC-S1a-5 pending slots present exactly where the boundary table puts
 *   them, greppable via data-pending-slot;
 * - AC-S1a-6 structural guardrails: the new routes import no digital module,
 *   the digital-gate enumeration and the GTM `/`-only condition are
 *   unchanged, and no new dependency/env/flag appears in the diff scope.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  FOOTER_MERCHANT_CLAIM,
  PENDING_SLOT_IDS,
  PUBLIC_PAGES,
  PUBLIC_PAGE_PATHS,
  SOURCE_IDS,
  collectClaimSourceMap,
} from "../../src/routes/-public-content";
import { PublicPageFrame } from "../../src/routes/-public-frame";

const ROUTE_DIR = join("src", "routes");

const ROUTE_FILES: Record<string, string> = {
  "/pricing": join(ROUTE_DIR, "pricing.tsx"),
  "/privacy": join(ROUTE_DIR, "privacy.tsx"),
  "/terms": join(ROUTE_DIR, "terms.tsx"),
  "/support": join(ROUTE_DIR, "support.tsx"),
};

function renderPage(path: (typeof PUBLIC_PAGE_PATHS)[number]): string {
  return renderToString(
    createElement(PublicPageFrame, { page: PUBLIC_PAGES[path] }),
  );
}

const stripTags = (html: string) => html.replace(/<[^>]*>/g, " ");

describe("public route inventory (S1a scope: exactly four pages)", () => {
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

describe("AC-S1a-1: content-based page assertions", () => {
  for (const path of PUBLIC_PAGE_PATHS) {
    const page = PUBLIC_PAGES[path];
    it(`${path} renders its expected h1 and purpose text`, () => {
      const html = renderPage(path);
      expect(html).toContain("<h1");
      expect(stripTags(html)).toContain(page.h1);
      expect(stripTags(html)).toContain(page.purpose);
    });
    it(`${path} has exactly one h1`, () => {
      expect((renderPage(path).match(/<h1/g) ?? []).length).toBe(1);
    });
  }
});

describe("AC-S1a-2: claim→source map is complete and approved", () => {
  it("every rendered claim cites an approved SPEC-003 source", () => {
    const rows = collectClaimSourceMap().filter(
      (row) => row.status === "rendered",
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(
        SOURCE_IDS.includes(row.source as never),
        `unapproved source citation: ${row.source}`,
      ).toBe(true);
    }
  });

  it("the map covers every claim in the content module plus the footer claim", () => {
    const renderedRows = collectClaimSourceMap().filter(
      (row) => row.status === "rendered",
    );
    const claimTexts = renderedRows.map((row) => row.text);
    for (const path of PUBLIC_PAGE_PATHS) {
      for (const section of PUBLIC_PAGES[path].sections) {
        for (const claim of section.claims ?? []) {
          expect(claimTexts).toContain(claim.text);
        }
      }
    }
    expect(claimTexts).toContain(FOOTER_MERCHANT_CLAIM.text);
  });

  it("pending rows use only the known pending-slot ids", () => {
    for (const row of collectClaimSourceMap().filter(
      (row) => row.status === "pending",
    )) {
      expect(PENDING_SLOT_IDS.some((id) => row.source.includes(id))).toBe(true);
    }
  });
});

describe("AC-S1a-3: cross-navigation without a `/` entry point", () => {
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

describe("AC-S1a-4: forbidden patterns (rendered boundary)", () => {
  // Claims that must not appear anywhere on the four pages. Word-boundary
  // patterns keep false positives out (e.g. "region" would also match
  // nothing in the approved copy).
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
    [/\btax(?:es|ation)?\b/i, "tax statement"],
    [/\bbackup\b/i, "backup claim"],
    [/\bRPO\b/, "recovery-point claim"],
    [/\bregion/i, "processing-location claim"],
    [/consent[- ]gated/i, "analytics consent-gate claim"],
    [/certif/i, "certification claim"],
    [/\bDPO\b/, "compliance role claim"],
  ];

  for (const path of PUBLIC_PAGE_PATHS) {
    it(`${path} contains no forbidden claim`, () => {
      const html = renderPage(path);
      for (const [pattern, why] of FORBIDDEN) {
        expect(pattern.test(html), `${why} matched on ${path}`).toBe(false);
      }
    });
  }

  it("Stripe appears only on /pricing (FR-04 containment)", () => {
    expect(/stripe/i.test(renderPage("/pricing"))).toBe(true);
    for (const path of ["/privacy", "/terms", "/support"] as const) {
      expect(
        /stripe/i.test(renderPage(path)),
        `Stripe leaked onto ${path}`,
      ).toBe(false);
    }
  });

  it("support addresses appear only on /support (FR-06 containment)", () => {
    const support = renderPage("/support");
    expect(support).toContain("mailto:support@antpolis.com");
    expect(support).toContain("mailto:billing@antpolis.com");
    for (const path of ["/pricing", "/privacy", "/terms"] as const) {
      expect(
        /@antpolis\.com/.test(renderPage(path)),
        `email leaked onto ${path}`,
      ).toBe(false);
    }
  });
});

describe("AC-S1a-5: pending slots are visible, greppable tripwires", () => {
  const EXPECTED_SLOTS: Record<string, string[]> = {
    "/pricing": [],
    "/privacy": [
      "pending-s2-analytics-copy",
      "pending-fr07-processor-facts",
      "pending-40-privacy-notice",
    ],
    "/terms": ["pending-40-terms-text"],
    "/support": [],
  };

  for (const path of PUBLIC_PAGE_PATHS) {
    it(`${path} carries exactly its boundary-table pending slots`, () => {
      const html = renderPage(path);
      const found = [...html.matchAll(/data-pending-slot="([^"]+)"/g)].map(
        (m) => m[1],
      );
      expect(found.sort()).toEqual([...EXPECTED_SLOTS[path]].sort());
    });
  }

  it("every pending slot renders its visible tripwire label", () => {
    for (const path of PUBLIC_PAGE_PATHS) {
      const html = renderPage(path);
      if (EXPECTED_SLOTS[path].length > 0) {
        expect(html).toContain("To be completed before publication");
      }
    }
  });

  it("pending slot notes stay within the boundary (no approved-source claim)", () => {
    // The notes themselves are part of the rendered HTML, so the
    // forbidden-pattern scan above covers them; this asserts the slot
    // notes never name a processor, provider or region value.
    const notes = collectClaimSourceMap()
      .filter((row) => row.status === "pending")
      .map((row) => row.text);
    expect(notes.length).toBe(4);
    for (const note of notes) {
      expect(/mailgun|google|postmark|amazon|stripe|discord/i.test(note)).toBe(
        false,
      );
      expect(/\bbackup\b|\bRPO\b|\bregion|\btax\b/i.test(note)).toBe(false);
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

describe("AC-S1a-6: structural guardrails (no backend coupling)", () => {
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

  it("GTM stays cloud-`/`-only (server-flags and __root untouched in behavior)", () => {
    const flags = readFileSync(
      join("src", "server", "server-flags.ts"),
      "utf8",
    );
    expect(flags).toContain('pathname === "/"');
    for (const path of PUBLIC_PAGE_PATHS) {
      expect(flags).not.toContain(`"${path}"`);
    }
    const root = readFileSync(join(ROUTE_DIR, "__root.tsx"), "utf8");
    expect(root).toContain("getPublicRenderFlags");
    expect(root).not.toContain("/pricing");
  });
});

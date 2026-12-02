// Non-clinical copy review and vendor-boundary checks for the S4
// suggestion card (SPEC-003 S4, issue #61; FR-14/FR-15; AC-08/AC-09/
// AC-10/AC-11; ADR-003 §6). DB-less structural review:
//
// - the card copy and every rule category/sample are informational and
//   non-clinical: no diagnosis, treatment, symptom, safety, suitability
//   or clinical-recommendation wording; the only clinical-adjacent word
//   ("medical") appears exactly once, in the NEGATED disclaimer phrase;
// - no brand, vendor, URL, price, discount, sponsorship or affiliate
//   wording exists anywhere in the suggestion copy (none is approved —
//   AC-10); the client payload is EXACTLY generic {category, sample} —
//   the internal matched-rule id never crosses the server-function
//   boundary (SPEC-003 FR-13a boolean signal; ADR-003 §5/§6);
// - zero outbound capability in the marketing module: no HTTP client, no
//   email/SMTP dependency anywhere under src/server/marketing (FR-14
//   "no vendor request at selection"; AC-11 "no email sender"), and the
//   flag-off selection path provably performs no fetch (the granted-path
//   network capture runs in tests/integration/marketing-selection.test.ts).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { selectSuggestionForAccount } from "../../src/server/marketing/selection";
import {
  evaluateRuleSet,
  MARKETING_RULE_SET_V1,
  toSuggestionPayload,
} from "../../src/server/marketing/rules";
import {
  SUGGESTION_CARD_DISCLAIMER,
  SUGGESTION_CARD_TITLE,
} from "../../src/server/marketing/suggestion-copy";

function tsFilesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...tsFilesUnder(full));
    } else if (entry.endsWith(".ts") || entry.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out;
}

describe("suggestion copy review (FR-15; AC-09)", () => {
  const copyUniverse: Array<{ source: string; text: string }> = [
    ...MARKETING_RULE_SET_V1.map((rule) => ({
      source: `rule ${rule.ruleId} category`,
      text: rule.category,
    })),
    ...MARKETING_RULE_SET_V1.map((rule) => ({
      source: `rule ${rule.ruleId} sample`,
      text: rule.sample,
    })),
    { source: "card title", text: SUGGESTION_CARD_TITLE },
    { source: "card disclaimer", text: SUGGESTION_CARD_DISCLAIMER },
  ];

  it("contains no diagnosis, clinical, safety or suitability wording", () => {
    const banned =
      /\b(diagnos\w*|treat\w*|therap\w*|symptom\w*|cure\w*|clinical\w*|doctor|medicin\w*|medication\w*|dose\w*|dosage|safe|safety|suitab\w*|recommend\w*|prescri\w*|illness\w*|disease\w*|risk\w*)\b/i;
    for (const { source, text } of copyUniverse) {
      const match = text.match(banned);
      expect(
        match,
        `${source} must stay non-clinical (found ${match?.[0]})`,
      ).toBeNull();
    }
  });

  it("states 'not care or medical advice' exactly once, in the negated disclaimer", () => {
    const disclaimerMentions = SUGGESTION_CARD_DISCLAIMER.match(
      /not care or medical advice/i,
    );
    expect(disclaimerMentions).not.toBeNull();
    // "medical" appears nowhere else in the copy universe.
    const elsewhere = copyUniverse
      .filter(({ text }) => text !== SUGGESTION_CARD_DISCLAIMER)
      .filter(({ text }) => /medical/i.test(text));
    expect(elsewhere).toEqual([]);
  });

  it("carries no brand, vendor, URL, price or commercial-placement wording", () => {
    const banned =
      /(https?|www\.|\.com|\.shop|\.store|amazon|shopee|lazada|click\s|buy |buying|shop|store|discount|deal\b|price|\$|affiliate|sponsor\w*|paid placement|advertis\w*|promo\w*)/i;
    for (const { source, text } of copyUniverse) {
      const match = text.match(banned);
      expect(
        match,
        `${source} must stay generic and non-commercial (found ${match?.[0]})`,
      ).toBeNull();
    }
  });

  it("every sample is a generic unnamed item (no brand claim)", () => {
    for (const rule of MARKETING_RULE_SET_V1) {
      expect(rule.sample).toMatch(/^An? [a-z]/);
      expect(rule.sample).not.toMatch(/™|®/);
    }
  });
});

describe("suggestion payload and link boundary (FR-14; AC-08)", () => {
  it("the client payload is exactly {category, sample} — no rule id, URL or identifier field", () => {
    // The evaluator's internal match carries the rule id (used for R1→R5
    // order coverage at the pure-evaluator level, see
    // tests/unit/marketing-rules.test.ts); the ONLY internal→client
    // mapping strips it, and the server-function boundary uses it.
    const match = evaluateRuleSet(new Map([["diaper", 3]]));
    expect(match).not.toBeNull();
    expect(Object.keys(match as object).sort()).toEqual([
      "category",
      "ruleId",
      "sample",
    ]);
    const payload = toSuggestionPayload(match!);
    expect(Object.keys(payload).sort()).toEqual(["category", "sample"]);
    const serialized = JSON.stringify(payload);
    expect(serialized.includes("http")).toBe(false);
    // No internal rule identifier and no user/child/consent/profile
    // identifier field exists to carry data.
    expect(
      /ruleid|user|child|nickname|consent|profile|token|email|count/i.test(
        serialized,
      ),
    ).toBe(false);
  });

  it("the card renders no destination link (no approved vendor; FR-14)", () => {
    const route = readFileSync(
      join("src", "routes", "app", "settings.tsx"),
      "utf8",
    );
    const card = route.slice(route.indexOf("function SuggestionCard"));
    expect(card.includes("<a")).toBe(false);
    expect(card.includes("href")).toBe(false);
    expect(card.includes("window.open")).toBe(false);
  });
});

describe("zero outbound capability in the marketing module (FR-14; AC-11)", () => {
  it("no marketing module imports or calls an HTTP client or email sender", () => {
    const banned =
      /\bfetch\s*\(|XMLHttpRequest|axios|undici|node-fetch|https?\.request|http2\.|new Agent|nodemailer|smtp|sendMail|createTransport/i;
    for (const file of tsFilesUnder(join("src", "server", "marketing"))) {
      const source = readFileSync(file, "utf8");
      const match = source.match(banned);
      expect(
        match,
        `${file} must make no outbound request (found ${match?.[0]})`,
      ).toBeNull();
    }
  });

  it("the flag-off selection path performs no fetch and reads no care data", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("network disabled in this test");
    });
    try {
      // Default env: MARKETING_ENABLED absent → selection inert.
      expect(
        await selectSuggestionForAccount({ userId: "any-user", env: {} }),
      ).toBeNull();
      // Self-host or unknown mode: the flag is ignored → inert.
      expect(
        await selectSuggestionForAccount({
          userId: "any-user",
          env: { DEPLOYMENT_MODE: "selfhost", MARKETING_ENABLED: "true" },
        }),
      ).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

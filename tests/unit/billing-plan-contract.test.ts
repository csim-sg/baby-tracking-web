// Unit tests for the cloud plan contract (issue #30; FR-28, FR-34; review P2
// on PR #75): the founder-approved price is pinned exactly, the displayed
// copy is proved to describe the same price as the Stripe terms, and the
// billing page is proved to render only that copy. Pure — no database, no
// Stripe. A founder-approved price change must update the contract AND these
// pins in the same change.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  CLOUD_PLAN_COPY,
  CLOUD_PLAN_PRICE,
} from "../../src/server/billing/plan-contract";

describe("cloud plan contract — founder-approved initial price (FR-28/FR-34; OD-07/OD-14)", () => {
  it("pins the Stripe Price terms to SGD 5.00, recurring monthly, every 1 month", () => {
    expect(CLOUD_PLAN_PRICE).toEqual({
      currency: "sgd",
      unitAmount: 500,
      interval: "month",
      intervalCount: 1,
    });
  });

  it("pins the displayed copy to the approved wording", () => {
    expect(CLOUD_PLAN_COPY).toEqual({
      perPeriod: "SGD 5 / month",
      perPeriodCompact: "SGD 5/month",
      cadence: "monthly",
    });
  });
});

describe("displayed copy describes the contract's Stripe Price", () => {
  // "SGD 5 / month" → { currency: "SGD", majorUnits: 5, interval: "month" }.
  function parsePerPeriod(label: string) {
    const match = /^([A-Z]{3}) (\d+(?:\.\d{1,2})?) \/ ([a-z]+)$/.exec(label);
    if (!match) {
      throw new Error(`unexpected perPeriod label: ${label}`);
    }
    return {
      currency: match[1] as string,
      majorUnits: Number(match[2]),
      interval: match[3] as string,
    };
  }

  it("states the contract's currency and amount (SGD has two decimal units)", () => {
    const { currency, majorUnits } = parsePerPeriod(CLOUD_PLAN_COPY.perPeriod);
    expect(currency).toBe(CLOUD_PLAN_PRICE.currency.toUpperCase());
    expect(Math.round(majorUnits * 100)).toBe(CLOUD_PLAN_PRICE.unitAmount);
  });

  it("states the contract's billing interval, once per period", () => {
    const { interval } = parsePerPeriod(CLOUD_PLAN_COPY.perPeriod);
    expect(interval).toBe(CLOUD_PLAN_PRICE.interval);
    expect(CLOUD_PLAN_PRICE.intervalCount).toBe(1);
  });

  it("repeats the same amount and interval in the compact form", () => {
    const [amount, interval] = CLOUD_PLAN_COPY.perPeriod.split(" / ");
    expect(CLOUD_PLAN_COPY.perPeriodCompact).toBe(
      `${amount as string}/${interval as string}`,
    );
  });

  it("uses a billing cadence word that matches the contract's interval", () => {
    const cadenceByInterval: Record<string, string> = {
      day: "daily",
      week: "weekly",
      month: "monthly",
      year: "yearly",
    };
    expect(CLOUD_PLAN_COPY.cadence).toBe(
      cadenceByInterval[CLOUD_PLAN_PRICE.interval],
    );
  });
});

describe("billing page renders the price only from the contract", () => {
  const source = readFileSync(join("src", "routes", "app", "billing.tsx"), "utf8");
  // Strip block/line comments so only rendered UI strings and imports count.
  const withoutComments = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");

  it("imports the contract copy and uses every string in it", () => {
    expect(withoutComments).toContain(
      'from "../../server/billing/plan-contract"',
    );
    for (const key of ["perPeriod", "perPeriodCompact", "cadence"] as const) {
      expect(withoutComments).toContain(`CLOUD_PLAN_COPY.${key}`);
    }
  });

  it("types no price, currency, or billing cadence of its own", () => {
    expect(withoutComments).not.toMatch(/\bSGD\b/);
    expect(withoutComments).not.toMatch(/S\$/);
    expect(withoutComments).not.toMatch(/\$\s?\d/);
    expect(withoutComments).not.toMatch(/\bmonthly\b/i);
    expect(withoutComments).not.toMatch(
      /\b\d+(\.\d+)?\s*\/\s*(day|week|month|year|mo|yr)\b/i,
    );
  });
});

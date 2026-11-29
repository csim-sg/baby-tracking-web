// Unit tests for the MARKETING_ENABLED flag (issue #53; ADR-003 §1
// acceptance conditions 1–2). Pure env matrix — no process mutation, no
// server context: the flag is cloud-only, default off, and fail-closed.
import { describe, expect, it } from "vitest";

import { marketingEnabled } from "../../src/server/marketing/flags";

describe("marketingEnabled (cloud-only, default-off, fail-closed)", () => {
  it("is false when MARKETING_ENABLED is absent — the shipped default", () => {
    expect(marketingEnabled({ DEPLOYMENT_MODE: "cloud" })).toBe(false);
  });

  it("is false in every mode when MARKETING_ENABLED is absent/blank", () => {
    expect(marketingEnabled({})).toBe(false);
    expect(marketingEnabled({ DEPLOYMENT_MODE: "selfhost" })).toBe(false);
    expect(marketingEnabled({ DEPLOYMENT_MODE: "" })).toBe(false);
    expect(marketingEnabled({ DEPLOYMENT_MODE: undefined })).toBe(false);
  });

  it("is true only in cloud mode with the literal true flag", () => {
    expect(
      marketingEnabled({
        DEPLOYMENT_MODE: "cloud",
        MARKETING_ENABLED: "true",
      }),
    ).toBe(true);
    // Whitespace/case tolerance on BOTH values.
    expect(
      marketingEnabled({
        DEPLOYMENT_MODE: " Cloud ",
        MARKETING_ENABLED: " TRUE ",
      }),
    ).toBe(true);
  });

  it("is false for non-true flag values (fail closed)", () => {
    const cloud = { DEPLOYMENT_MODE: "cloud" };
    expect(marketingEnabled({ ...cloud, MARKETING_ENABLED: "false" })).toBe(
      false,
    );
    expect(marketingEnabled({ ...cloud, MARKETING_ENABLED: "1" })).toBe(false);
    expect(marketingEnabled({ ...cloud, MARKETING_ENABLED: "yes" })).toBe(
      false,
    );
    expect(marketingEnabled({ ...cloud, MARKETING_ENABLED: "" })).toBe(false);
    expect(marketingEnabled({ ...cloud, MARKETING_ENABLED: " trueX" })).toBe(
      false,
    );
  });

  it("is IGNORED in self-host even when the flag says true", () => {
    expect(
      marketingEnabled({
        DEPLOYMENT_MODE: "selfhost",
        MARKETING_ENABLED: "true",
      }),
    ).toBe(false);
  });

  it("is false when the deployment mode is unknown/missing", () => {
    expect(
      marketingEnabled({ MARKETING_ENABLED: "true" }),
    ).toBe(false);
    expect(
      marketingEnabled({
        DEPLOYMENT_MODE: "staging",
        MARKETING_ENABLED: "true",
      }),
    ).toBe(false);
  });
});

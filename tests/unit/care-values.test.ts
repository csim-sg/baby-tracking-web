// Unit tests for the day-log/care-entry value domain (issue #26; D6, D7,
// D11, D12, D14; TR-12). No database needed — every validator is pure.
import { describe, expect, it } from "vitest";

import {
  encodeHistoryCursor,
  isOccToken,
  isUuidShape,
  MAX_NOTE_LENGTH,
  MAX_VALUE_LENGTH,
  parseHistoryCursor,
  payloadRejection,
  unknownPayloadKeys,
  validateEntryNote,
  validateEntryValue,
  validateLogDate,
  validateOccurredTime,
} from "../../src/domain/care-values";

describe("validateLogDate (D7)", () => {
  it("accepts a real YYYY-MM-DD calendar date", () => {
    expect(validateLogDate("2026-01-31")).toEqual({ value: "2026-01-31" });
    expect(validateLogDate("2024-02-29")).toEqual({ value: "2024-02-29" });
  });

  it("rejects non-real dates (the round trip catches calendar lies)", () => {
    expect(validateLogDate("2026-02-30")).toHaveProperty("problem");
    expect(validateLogDate("2026-13-01")).toHaveProperty("problem");
    expect(validateLogDate("2026-00-10")).toHaveProperty("problem");
  });

  it("rejects shapes that are not exactly YYYY-MM-DD", () => {
    for (const bad of [
      "2026-1-1",
      "20260101",
      "2026/01/01",
      "2026-01-31T00:00:00Z",
      "",
      "  2026-01-31",
      20260131,
      null,
      undefined,
    ]) {
      expect(validateLogDate(bad)).toHaveProperty("problem");
    }
  });

  it("invents no past/future window (D7)", () => {
    expect(validateLogDate("1900-01-01")).toEqual({ value: "1900-01-01" });
    expect(validateLogDate("2999-12-31")).toEqual({ value: "2999-12-31" });
  });
});

describe("validateOccurredTime (D7)", () => {
  it("accepts 24-hour HH:MM boundaries", () => {
    expect(validateOccurredTime("00:00")).toEqual({ value: "00:00" });
    expect(validateOccurredTime("23:59")).toEqual({ value: "23:59" });
    expect(validateOccurredTime("08:15")).toEqual({ value: "08:15" });
  });

  it("rejects out-of-range hours/minutes and seconds on input", () => {
    for (const bad of [
      "24:00",
      "23:60",
      "8:15",
      "08:15:00",
      "08:15:30.123",
      "",
      "0815",
      "08-15",
      "1:15",
      815,
      null,
    ]) {
      expect(validateOccurredTime(bad)).toHaveProperty("problem");
    }
  });
});

describe("validateEntryValue / validateEntryNote (D14; TR-12)", () => {
  it("empty or absent becomes null", () => {
    expect(validateEntryValue(undefined)).toEqual({ value: null });
    expect(validateEntryValue(null)).toEqual({ value: null });
    expect(validateEntryValue("")).toEqual({ value: null });
    expect(validateEntryValue("   ")).toEqual({ value: null });
    expect(validateEntryNote("")).toEqual({ value: null });
  });

  it("trims and accepts the exact limits", () => {
    expect(validateEntryValue("  fed 8ml  ")).toEqual({ value: "fed 8ml" });
    expect(validateEntryValue("x".repeat(MAX_VALUE_LENGTH))).toEqual({
      value: "x".repeat(MAX_VALUE_LENGTH),
    });
    expect(validateEntryNote("n".repeat(MAX_NOTE_LENGTH))).toEqual({
      value: "n".repeat(MAX_NOTE_LENGTH),
    });
  });

  it("rejects over-limit and non-string input", () => {
    expect(validateEntryValue("x".repeat(MAX_VALUE_LENGTH + 1))).toHaveProperty(
      "problem",
    );
    expect(validateEntryNote("n".repeat(MAX_NOTE_LENGTH + 1))).toHaveProperty(
      "problem",
    );
    expect(validateEntryValue(42)).toHaveProperty("problem");
    expect(validateEntryNote({})).toHaveProperty("problem");
  });
});

describe("isOccToken (D11)", () => {
  it("accepts the exact lossless microsecond shape", () => {
    expect(isOccToken("2026-11-29T08:15:30.123456Z")).toBe(true);
  });

  it("rejects millisecond-precision and other shapes", () => {
    // The exact failure mode D11 guards against: a Date ISO round trip
    // truncates to milliseconds and would 409 every edit.
    expect(isOccToken("2026-11-29T08:15:30.123Z")).toBe(false);
    expect(isOccToken("2026-11-29T08:15:30Z")).toBe(false);
    expect(isOccToken("2026-11-29 08:15:30.123456")).toBe(false);
    expect(isOccToken("garbage")).toBe(false);
    expect(isOccToken(new Date())).toBe(false);
    expect(isOccToken(undefined)).toBe(false);
  });
});

describe("isUuidShape (D6)", () => {
  it("accepts the canonical 8-4-4-4-12 hex shape, case-insensitively", () => {
    expect(isUuidShape("0f0e9d8c-7b6a-5432-9abc-def012345678")).toBe(true);
    expect(isUuidShape("00000000-0000-0000-0000-000000000000")).toBe(true);
    expect(isUuidShape("0F0E9D8C-7B6A-5432-9ABC-DEF012345678")).toBe(true);
  });

  it("rejects the 36-hex-without-separators and other malformed shapes", () => {
    expect(isUuidShape("a".repeat(36))).toBe(false);
    expect(isUuidShape("-----".repeat(7).slice(0, 36))).toBe(false);
    expect(isUuidShape("not-a-uuid")).toBe(false);
    expect(isUuidShape("")).toBe(false);
    expect(isUuidShape(123)).toBe(false);
  });
});

describe("history cursor codec (D12)", () => {
  it("round-trips a cursor as an opaque string", () => {
    const encoded = encodeHistoryCursor({
      date: "2026-11-29",
      id: "0f0e9d8c-7b6a-5432-9abc-def012345678",
    });
    expect(parseHistoryCursor(encoded)).toEqual({
      date: "2026-11-29",
      id: "0f0e9d8c-7b6a-5432-9abc-def012345678",
    });
    // Opaque to the UI: it can echo the same string back unchanged.
    expect(parseHistoryCursor(encoded)).toEqual(parseHistoryCursor(encoded));
  });

  it("parses malformed cursors to null (callers surface VALIDATION)", () => {
    const goodId = "0f0e9d8c-7b6a-5432-9abc-def012345678";
    for (const bad of [
      "garbage",
      "",
      "a".repeat(201),
      encodeHistoryCursor({ date: "2026-02-30", id: goodId }),
      encodeHistoryCursor({ date: "2026-11-29", id: "a".repeat(36) }),
      encodeHistoryCursor({ date: "2026-11-29", id: "nope" }),
      JSON.stringify({ date: "2026-11-29" }),
      encodeURIComponent(JSON.stringify({ date: "2026-11-29", id: goodId, extra: 1 })),
      encodeURIComponent("5"),
      encodeURIComponent("null"),
      encodeURIComponent(JSON.stringify(["2026-11-29", goodId])),
      undefined,
      12345,
    ]) {
      expect(parseHistoryCursor(bad)).toBeNull();
    }
  });
});

describe("unknownPayloadKeys (D14; TR-12)", () => {
  it("lists keys outside the allowed set, first-nameable order preserved", () => {
    expect(unknownPayloadKeys({ id: "x", rogue: 1, sneak: 2 }, ["id"])).toEqual([
      "rogue",
      "sneak",
    ]);
  });

  it("ignores allowed keys and non-object payloads", () => {
    expect(unknownPayloadKeys({ id: "x", date: "2026-11-29" }, ["id", "date"])).toEqual([]);
    expect(unknownPayloadKeys(null, ["id"])).toEqual([]);
    expect(unknownPayloadKeys("text", ["id"])).toEqual([]);
    expect(unknownPayloadKeys([1, 2], ["id"])).toEqual([]);
  });
});

describe("payloadRejection (D14; TR-12)", () => {
  it("accepts records whose keys are all allowed (valid payload semantics intact)", () => {
    expect(payloadRejection({}, ["id"])).toBeNull();
    expect(payloadRejection({ id: "x" }, ["id"])).toBeNull();
    expect(
      payloadRejection({ id: "x", confirm: true }, ["id", "confirm"]),
    ).toBeNull();
  });

  it("rejects non-record payloads (null, array, primitive, absent) before any property access", () => {
    // The reviewer finding: `.validator` callbacks are casts, so a direct
    // RPC call with these shapes reached `data.<field>` and threw a
    // TypeError (500). The gate must turn each shape into a rejection.
    for (const bad of [null, undefined, [], [1, 2], ["id"], "text", "", 42, true]) {
      const rejection = payloadRejection(bad, ["id"]);
      expect(rejection).not.toBeNull();
      expect(rejection?.field).toBe("payload");
      expect(rejection?.problem).toContain("object");
    }
  });

  it("keeps unknown-key rejection for records (first unknown key, TR-12)", () => {
    expect(payloadRejection({ id: "x", rogue: 1, sneak: 2 }, ["id"])).toEqual({
      field: "rogue",
      problem: "Unknown field.",
    });
    expect(payloadRejection({ rogue: 1 }, ["id"])).toEqual({
      field: "rogue",
      problem: "Unknown field.",
    });
  });
});

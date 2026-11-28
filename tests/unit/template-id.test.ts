// Unit tests for the sheet-template DTO id guard (PR #48 review-loop-1
// finding): `isTemplateId` must admit exactly the canonical 8-4-4-4-12 hex
// UUID shape so a malformed id — e.g. 36 hex characters without separators,
// which the previous length/charset check passed — reads as missing
// (NOT_FOUND at the server-function boundary) instead of reaching the
// PostgreSQL `uuid` comparison, which throws.
import { describe, expect, it } from "vitest";

import { isTemplateId } from "../../src/server/care/templates-fns";

describe("templates DTO id guard (isTemplateId)", () => {
  it("accepts canonical UUID shapes (lowercase, uppercase, all-zero)", () => {
    expect(isTemplateId("01234567-89ab-cdef-0123-456789abcdef")).toBe(true);
    expect(isTemplateId("01234567-89AB-CDEF-0123-456789ABCDEF")).toBe(true);
    expect(isTemplateId("00000000-0000-0000-0000-000000000000")).toBe(true);
    expect(isTemplateId("ffffffff-ffff-ffff-ffff-ffffffffffff")).toBe(true);
  });

  it("rejects 36 hex characters without hyphens (the reported regression)", () => {
    expect(isTemplateId("a".repeat(36))).toBe(false);
    expect(isTemplateId("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toBe(false);
    expect(isTemplateId("0123456789abcdef0123456789abcdef0123")).toBe(false);
  });

  it("rejects wrong lengths, misplaced separators and decoration", () => {
    expect(isTemplateId("01234567-89ab-cdef-0123-456789abcde")).toBe(false);
    expect(isTemplateId("01234567-89ab-cdef-0123-456789abcdef0")).toBe(false);
    expect(isTemplateId("0123456789ab-cdef-0123-456789abcdef")).toBe(false);
    expect(isTemplateId("01234567-89ab-cdef-012345678-9abcdef")).toBe(false);
    expect(isTemplateId("{01234567-89ab-cdef-0123-456789abcdef}")).toBe(false);
    expect(isTemplateId("urn:uuid:01234567-89ab-cdef-0123-456789abcdef")).toBe(
      false,
    );
    expect(isTemplateId("01234567-89ab-cdef-0123-456789abcde ")).toBe(false);
    expect(isTemplateId("-".repeat(36))).toBe(false);
  });

  it("rejects non-hex characters and non-string values", () => {
    expect(isTemplateId("g234567-89ab-cdef-0123-456789abcdef")).toBe(false);
    expect(isTemplateId("01234567-89ab-cdef-0123-456789abcdeG")).toBe(false);
    expect(isTemplateId(undefined)).toBe(false);
    expect(isTemplateId(null)).toBe(false);
    expect(isTemplateId(123)).toBe(false);
    expect(
      isTemplateId({ id: "01234567-89ab-cdef-0123-456789abcdef" }),
    ).toBe(false);
  });
});

// Unit tests for the consent state derivation and the event-write shape
// (issue #53; ADR-003 §2). Pure derivation over latest-first events plus a
// fake-executor check of the replay-safe INSERT shape — the database-level
// behavior (constraints, cascade, uniqueness, idempotent migration) is
// proven against a real PostgreSQL 16 by tests/integration/marketing.test.ts.
import { describe, expect, it } from "vitest";

import {
  deriveConsentState,
  recordConsentEvent,
  type ConsentEventRow,
} from "../../src/server/marketing/consent";
import { MARKETING_CONSENT_TEXT_VERSION } from "../../src/server/marketing/consent-text";

const ACTIVE = MARKETING_CONSENT_TEXT_VERSION;
const OLD = "2020-01-01.old-text.1";

function granted(textVersion: string): ConsentEventRow {
  return {
    action: "granted",
    textVersion,
    occurredAt: new Date("2026-11-29T00:00:00Z"),
    tokenJti: null,
  };
}

function withdrawn(): ConsentEventRow {
  return {
    action: "withdrawn",
    textVersion: ACTIVE,
    occurredAt: new Date("2026-11-29T01:00:00Z"),
    tokenJti: "11111111-1111-4111-8111-111111111111",
  };
}

describe("deriveConsentState (latest event is authoritative)", () => {
  it("no events → none", () => {
    expect(deriveConsentState([], ACTIVE)).toEqual({ kind: "none" });
  });

  it("latest grant under the active version → granted", () => {
    expect(deriveConsentState([granted(ACTIVE)], ACTIVE)).toEqual({
      kind: "granted",
    });
  });

  it("latest grant under a STALE version is not consent", () => {
    expect(deriveConsentState([granted(OLD)], ACTIVE)).toEqual({
      kind: "stale_version",
    });
    // A stale grant stays stale even after newer (older-version) history.
    expect(deriveConsentState([granted(OLD), granted(ACTIVE)], ACTIVE)).toEqual(
      { kind: "stale_version" },
    );
  });

  it("latest withdrawal → withdrawn, regardless of version", () => {
    expect(deriveConsentState([withdrawn(), granted(ACTIVE)], ACTIVE)).toEqual({
      kind: "withdrawn",
    });
    expect(deriveConsentState([withdrawn(), granted(OLD)], ACTIVE)).toEqual({
      kind: "withdrawn",
    });
  });

  it("re-grant after withdrawal restores granted (append-only history)", () => {
    expect(
      deriveConsentState(
        [granted(ACTIVE), withdrawn(), granted(ACTIVE)],
        ACTIVE,
      ),
    ).toEqual({ kind: "granted" });
  });

  it("any active-version mismatch fails closed (text-version constant is decisive)", () => {
    const other = deriveConsentState([granted(ACTIVE)], "other-version");
    expect(other.kind).toBe("stale_version");
  });
});

describe("recordConsentEvent insert shape (fake executor)", () => {
  it("inserts with ON CONFLICT (token_jti) DO NOTHING and reports inserted", async () => {
    const queries: Array<{ sql: string; values?: unknown[] }> = [];
    const executor = {
      query: async (sql: string, values?: unknown[]) => {
        queries.push({ sql, values });
        return { rows: [{ id: "event-1" }] };
      },
    };
    const result = await recordConsentEvent(executor, {
      userId: "user-1",
      purpose: "marketing_data",
      action: "granted",
      textVersion: ACTIVE,
      source: "account_settings",
    });
    expect(result.inserted).toBe(true);
    const [statement] = queries;
    expect(statement?.sql).toContain("ON CONFLICT (\"token_jti\") DO NOTHING");
    expect(statement?.sql).toContain("RETURNING \"id\"");
    expect(statement?.values).toEqual([
      "user-1",
      "marketing_data",
      "granted",
      ACTIVE,
      "account_settings",
      null,
    ]);
  });

  it("a losing duplicate (replay) reports inserted: false", async () => {
    const executor = {
      query: async () => ({ rows: [] }),
    };
    const result = await recordConsentEvent(executor, {
      userId: "user-1",
      purpose: "marketing_data",
      action: "withdrawn",
      textVersion: ACTIVE,
      source: "account_settings",
      tokenJti: "22222222-2222-4222-8222-222222222222",
    });
    expect(result.inserted).toBe(false);
  });
});

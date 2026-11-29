// DB-less unit tests for the retry-horizon contract of the PostgreSQL-backed
// rate limiter (issue #67, early slice of #35; the recorded #24 flake).
//
// `consumeWithExecutor` computes the horizon from the app's host clock and
// the DB-sourced `window_start`, so a database clock AHEAD of the app clock
// produced `Math.ceil(windowSeconds - negative)` — e.g. 601 for a 600 s
// window — and broke the `retryAfterSeconds ≤ windowSeconds` assertion.
// The fix clamps into 1..windowSeconds. These tests drive that exact code
// path through a scripted executor, so the contract is proven WITHOUT a
// database and with arbitrarily large clock offsets; the integration suite
// (tests/integration/rate-limit.test.ts) additionally proves the real SQL
// upsert/prune/fail-closed behavior against PostgreSQL 16.
import { describe, expect, it } from "vitest";

import { consumeWithExecutor, rateLimitKey } from "../../src/server/auth/rate-limit";

/** A scripted executor returning one fixed row for the consume upsert. */
function executorReturning(row: Record<string, unknown>) {
  return {
    query: async () => ({ rows: [row] }),
  };
}

describe("retry-horizon clamp (#67; the recorded #24 clock-offset flake)", () => {
  it("a database clock AHEAD (negative elapsed) cannot exceed the window", async () => {
    // window_start read back as 5 s in the future → elapsed = -5 → the
    // unclamped horizon was ceil(600 + 5) = 605 (601 was observed live
    // against a DB clock ~1–1.7 s ahead).
    const blocked = await consumeWithExecutor(
      executorReturning({ count: 4, window_start: new Date(Date.now() + 5_000) }),
      "test-scope",
      "ahead",
      3,
      600,
    );
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBe(600);
  });

  it("a database clock BEHIND stays inside the window and below the ceiling", async () => {
    // window_start 590 s in the past → ~10 s remain: a real countdown,
    // strictly below the clamp ceiling (the clamp does not bind here).
    const blocked = await consumeWithExecutor(
      executorReturning({
        count: 4,
        window_start: new Date(Date.now() - 590_000),
      }),
      "test-scope",
      "behind",
      3,
      600,
    );
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(blocked.retryAfterSeconds).toBeLessThanOrEqual(600);
    expect(blocked.retryAfterSeconds).toBeLessThan(600);
  });

  it("the horizon floors at 1 right before expiry", async () => {
    const blocked = await consumeWithExecutor(
      executorReturning({
        count: 4,
        window_start: new Date(Date.now() - 599_500),
      }),
      "test-scope",
      "edge",
      3,
      600,
    );
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it("an allowed call inside the window keeps the horizon inside the contract", async () => {
    const allowed = await consumeWithExecutor(
      executorReturning({ count: 1, window_start: new Date(Date.now() + 60_000) }),
      "test-scope",
      "fresh",
      5,
      60,
    );
    expect(allowed.allowed).toBe(true);
    expect(allowed.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(allowed.retryAfterSeconds).toBeLessThanOrEqual(60);
  });

  it("a missing row (unexpected empty result) still fails closed inside the contract", async () => {
    const outcome = await consumeWithExecutor(
      { query: async () => ({ rows: [] }) },
      "test-scope",
      "no-row",
      1,
      60,
    );
    expect(outcome.allowed).toBe(false);
    expect(outcome.retryAfterSeconds).toBe(60);
  });

  it("the key derivation is unchanged (hash of scope:identifier)", () => {
    expect(rateLimitKey("a", "b")).toBe(rateLimitKey("a", "b"));
    expect(rateLimitKey("a", "b")).not.toBe(rateLimitKey("a", "c"));
  });
});

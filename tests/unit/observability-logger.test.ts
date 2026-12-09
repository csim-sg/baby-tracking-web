// The structured logger (issue #33; AC-16; FR-38; SPEC-002 §Observability
// "Logs"). Pins the one-line-JSON contract, the fixed field set, request-id
// correlation through the request scope, and the two properties everything
// else rests on: the logger never throws, and nothing but a validated
// scalar reaches the sink.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  currentRequestContext,
  logEvent,
  resetLogSink,
  runWithRequestContext,
  setLogSink,
  type RequestContext,
} from "../../src/server/observability/logger";

const LOGGER = "../../src/server/observability/logger";

let lines: string[];

/** Parses every captured line; a non-JSON line fails the test right here. */
function records(): Array<Record<string, unknown>> {
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

const CONTEXT: RequestContext = {
  requestId: "0f8a9b3c-5d2e-4f60-9a71-2b3c4d5e6f70",
  routeTemplate: "/sign-in",
  method: "POST",
};

beforeEach(() => {
  lines = [];
  setLogSink((line) => {
    lines.push(line);
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetLogSink();
});

describe("record shape (SPEC §Observability Logs)", () => {
  it("writes exactly one line of JSON per event", () => {
    logEvent("auth.signup", {});
    logEvent("entitlement.denied", { surface: "care", access: "locked" });
    expect(lines).toHaveLength(2);
    expect(lines.every((line) => !line.includes("\n"))).toBe(true);
    expect(records().map((record) => record.event)).toEqual([
      "auth.signup",
      "entitlement.denied",
    ]);
  });

  it("starts every record with the SPEC field set in a fixed key order, then the event fields", () => {
    runWithRequestContext(CONTEXT, () => {
      logEvent(
        "http.request",
        {
          route_template: "/sign-in",
          method: "POST",
          status: 429,
          status_class: "4xx",
          duration_ms: 7,
        },
        { level: "warn" },
      );
    });
    const [record] = records();
    expect(Object.keys(record as object)).toEqual([
      "timestamp",
      "level",
      "event",
      "request_id",
      "mode",
      "route_template",
      "method",
      "status",
      "duration_ms",
      "status_class",
    ]);
    expect(record).toMatchObject({
      level: "warn",
      event: "http.request",
      request_id: CONTEXT.requestId,
      route_template: "/sign-in",
      method: "POST",
      status: 429,
      duration_ms: 7,
      status_class: "4xx",
    });
  });

  it("timestamps in ISO-8601 UTC at the moment of the event", () => {
    const before = Date.now();
    logEvent("auth.signup", {});
    const after = Date.now();
    const { timestamp } = records()[0] as { timestamp: string };
    expect(timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Date.parse(timestamp)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(timestamp)).toBeLessThanOrEqual(after);
  });

  it("keeps keys absent for an event explicit (null) instead of dropping them", () => {
    logEvent("migration.failed", { code: "CONNECT_FAILED" });
    expect(records()[0]).toMatchObject({
      request_id: null,
      route_template: null,
      method: null,
      status: null,
      duration_ms: null,
      code: "CONNECT_FAILED",
    });
  });

  it("gives each event its catalog level", () => {
    logEvent("auth.signup", {});
    logEvent("auth.signin_failed", { reason: "invalid_credentials" });
    logEvent("migration.failed", { code: "NO_MIGRATION_FILES" });
    logEvent("export.failed", { code: "GENERATION_FAILED" });
    logEvent("entitlement.denied", { surface: "care", access: "billing_only" });
    logEvent("readiness.changed", {
      ready: true,
      failed_checks: [],
      problem_variables: [],
    });
    expect(records().map((record) => [record.event, record.level])).toEqual([
      ["auth.signup", "info"],
      ["auth.signin_failed", "warn"],
      ["migration.failed", "error"],
      ["export.failed", "error"],
      ["entitlement.denied", "warn"],
      ["readiness.changed", "info"],
    ]);
  });

  it("applies a level override only when the catalog allows it for the event", () => {
    logEvent(
      "billing.webhook_failed",
      { reason: "transient_failure" },
      { level: "error" },
    );
    // `error` is not a legal level for a successful sign-up record.
    logEvent("auth.signup", {}, { level: "error" });
    // `info` is not a legal level for a webhook failure.
    logEvent(
      "billing.webhook_failed",
      { reason: "invalid_signature" },
      { level: "info" },
    );
    expect(records().map((record) => record.level)).toEqual([
      "error",
      "info",
      "warn",
    ]);
  });
});

describe("request scope", () => {
  it("carries request_id, route_template and method for everything awaited inside the scope", async () => {
    await runWithRequestContext(CONTEXT, async () => {
      await Promise.resolve();
      logEvent("entitlement.denied", { surface: "sign_in", access: "locked" });
      await new Promise((resolve) => setTimeout(resolve, 1));
      logEvent("auth.signin_failed", { reason: "invalid_credentials" });
    });
    expect(records()).toEqual([
      expect.objectContaining({
        request_id: CONTEXT.requestId,
        route_template: "/sign-in",
        method: "POST",
        surface: "sign_in",
      }),
      expect.objectContaining({
        request_id: CONTEXT.requestId,
        route_template: "/sign-in",
        method: "POST",
        reason: "invalid_credentials",
      }),
    ]);
  });

  it("has no scope outside a request, and leaves none behind afterwards", () => {
    expect(currentRequestContext()).toBeUndefined();
    runWithRequestContext(CONTEXT, () => {
      expect(currentRequestContext()?.requestId).toBe(CONTEXT.requestId);
    });
    expect(currentRequestContext()).toBeUndefined();
    logEvent("auth.signup", {});
    expect(records()[0]).toMatchObject({ request_id: null, method: null });
  });

  it("keeps concurrent requests apart — each event names its own request", async () => {
    const first: RequestContext = {
      ...CONTEXT,
      requestId: "11111111-1111-4111-8111-111111111111",
    };
    const second: RequestContext = {
      ...CONTEXT,
      requestId: "22222222-2222-4222-8222-222222222222",
    };
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const run = async (context: RequestContext, wait: Promise<void>) => {
      await wait;
      logEvent("auth.signup", {});
      await new Promise((resolve) => setTimeout(resolve, 1));
      logEvent("auth.reset_completed", {});
    };
    const a = runWithRequestContext(first, () => run(first, gate));
    const b = runWithRequestContext(second, () =>
      run(second, Promise.resolve()),
    );
    releaseFirst();
    await Promise.all([a, b]);
    const byRequest = new Map<string, string[]>();
    for (const record of records()) {
      const list = byRequest.get(String(record.request_id)) ?? [];
      list.push(String(record.event));
      byRequest.set(String(record.request_id), list);
    }
    expect(Object.fromEntries(byRequest)).toEqual({
      [first.requestId]: ["auth.signup", "auth.reset_completed"],
      [second.requestId]: ["auth.signup", "auth.reset_completed"],
    });
  });
});

describe("mode label", () => {
  it("is cloud / selfhost / unknown — and never the raw value of an unknown mode", () => {
    vi.stubEnv("DEPLOYMENT_MODE", "cloud");
    logEvent("auth.signup", {});
    vi.stubEnv("DEPLOYMENT_MODE", "selfhost");
    logEvent("auth.signup", {});
    // The mode value is matched case-insensitively (runtime-config.ts).
    vi.stubEnv("DEPLOYMENT_MODE", "Selfhost");
    logEvent("auth.signup", {});
    vi.stubEnv("DEPLOYMENT_MODE", "self-host");
    logEvent("auth.signup", {});
    vi.stubEnv(
      "DEPLOYMENT_MODE",
      "alice.smith@example.com;password=hunter2-secret",
    );
    logEvent("auth.signup", {});
    vi.stubEnv("DEPLOYMENT_MODE", "");
    logEvent("auth.signup", {});
    delete process.env.DEPLOYMENT_MODE;
    logEvent("auth.signup", {});

    expect(records().map((record) => record.mode)).toEqual([
      "cloud",
      "selfhost",
      "selfhost",
      "unknown",
      "unknown",
      "unknown",
      "unknown",
    ]);
    expect(lines.join("\n")).not.toContain("alice.smith");
    expect(lines.join("\n")).not.toContain("hunter2");
  });
});

describe("the logger never lets anything but a validated scalar onto a line", () => {
  it("validates fields again at runtime: off-shape → [invalid], undeclared → dropped", () => {
    runWithRequestContext(CONTEXT, () => {
      logEvent("billing.webhook_processed", {
        event_id: "Kq0zX9abcdefghijklmnopqrstuvwxyz", // a token, not an event id
        event_type: "customer.subscription.created",
        outcome: "applied",
        // Deliberately undeclared (the cast is the "caller bug" under test):
        payload: { object: { customer: "cus_SECRET", email: "a@b.co" } },
        card: "4242424242424242",
        error: new Error("sk_live_51H8xYzAbCdEf"),
        user_id: "usr_SECRET",
      } as never);
    });
    expect(lines).toHaveLength(1);
    const record = records()[0] as Record<string, unknown>;
    expect(record.event_id).toBe("[invalid]");
    expect(record.event_type).toBe("customer.subscription.created");
    expect(Object.keys(record)).not.toContain("payload");
    for (const secret of [
      "SECRET",
      "4242",
      "sk_live",
      "a@b.co",
      "Kq0zX9",
      "usr_",
    ]) {
      expect(lines[0], secret).not.toContain(secret);
    }
  });

  it("cannot be talked into overwriting a base key through an event field", () => {
    vi.stubEnv("DEPLOYMENT_MODE", "selfhost");
    runWithRequestContext(CONTEXT, () => {
      logEvent("app.started", {
        digital_enabled: true,
        launch_disabled: false,
        config_problems: [],
        // None of these are declared fields of any event:
        mode: "cloud",
        level: "info",
        event: "forged.event",
        request_id: "00000000-0000-4000-8000-000000000000",
        timestamp: "1970-01-01T00:00:00.000Z",
      } as never);
    });
    const record = records()[0] as Record<string, unknown>;
    expect(record.mode).toBe("selfhost");
    expect(record.level).toBe("info");
    expect(record.event).toBe("app.started");
    expect(record.request_id).toBe(CONTEXT.requestId);
    expect(Date.parse(String(record.timestamp))).toBeGreaterThan(
      Date.parse("2026-01-01T00:00:00.000Z"),
    );
  });

  it("survives a throwing sink without propagating", () => {
    setLogSink(() => {
      throw new Error("EPIPE");
    });
    expect(() => logEvent("auth.signup", {})).not.toThrow();
  });

  it("writes one fixed log.serialization_failed line when assembling a record throws", () => {
    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, "reason", {
      get() {
        throw new Error("boom postgresql://app:pw@db.internal/toddlebook");
      },
    });
    expect(() =>
      logEvent("auth.signin_failed", hostile as never),
    ).not.toThrow();
    expect(lines).toHaveLength(1);
    const record = records()[0] as Record<string, unknown>;
    expect(record).toMatchObject({
      level: "error",
      event: "log.serialization_failed",
    });
    for (const secret of ["boom", "db.internal", "app:pw", "toddlebook"]) {
      expect(lines[0], secret).not.toContain(secret);
    }
  });

  it("tolerates a completely wrong call (null fields, unknown name)", () => {
    expect(() => logEvent("auth.signup", null as never)).not.toThrow();
    expect(() =>
      logEvent("no.such.event" as never, null as never),
    ).not.toThrow();
    expect(records().map((record) => record.event)).toEqual([
      "auth.signup",
      "log.serialization_failed",
    ]);
  });
});

describe("process-wide state (shared server modules can be bundled more than once)", () => {
  it("two module instances share one sink and one request scope", async () => {
    vi.resetModules();
    const first = await import(LOGGER);
    vi.resetModules();
    const second = await import(LOGGER);
    expect(first).not.toBe(second);

    const captured: string[] = [];
    first.setLogSink((line: string) => {
      captured.push(line);
    });
    first.runWithRequestContext(CONTEXT, () => {
      // Logged through the OTHER copy: same scope, same sink.
      second.logEvent("auth.signup", {});
      expect(second.currentRequestContext()?.requestId).toBe(CONTEXT.requestId);
    });
    second.resetLogSink();
    expect(captured).toHaveLength(1);
    expect(JSON.parse(captured[0] as string)).toMatchObject({
      event: "auth.signup",
      request_id: CONTEXT.requestId,
    });
  });
});

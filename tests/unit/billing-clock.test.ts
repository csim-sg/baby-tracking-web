// Focused tests for the billing-only clock seam (issue #29 —
// "Accelerated AC-10 evidence plan"). These prove the seam boundaries the
// plan names: the four-condition activation conjunction, the strict
// ISO-UTC instant shape, the ±30-day bound, the live-key and wrong-URL
// fail-closed branches, invalid/missing mode, wall-clock fallback,
// frozen-pin semantics and the single-decision/single-boot-line
// guarantee across module copies.
//
// The module resolves its state at first initialization on the
// globalThis anchor, so every test clears that anchor and re-imports the
// module with `vi.resetModules()` after stubbing the environment.
//
// Observability (issue #33): the boot line is a structured log event —
// `billing_clock.wall_clock` says inactive, `billing_clock.pinned` says the
// pin is active — captured here from the logger sink instead of `console`.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  resetLogSink,
  setLogSink,
} from "../../src/server/observability/logger";

type ClockModule = typeof import("../../src/server/billing/billing-clock");

const CLOCK_STORE_KEY = "__toddlebook_billing_clock__";
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

/** Every structured line the clock module wrote, raw (for value safety). */
let clockInfoLines: string[];

/** The event name of each of those lines — the clock's whole "message". */
const clockEvents = (): string[] =>
  clockInfoLines.map((line) => String(JSON.parse(line).event));

function clearClockAnchor(): void {
  delete (globalThis as Record<string, unknown>)[CLOCK_STORE_KEY];
}

/** Fresh module instance (fresh state decision) after env stubbing. */
async function freshClock(): Promise<ClockModule> {
  vi.resetModules();
  clearClockAnchor();
  return (await import(
    "../../src/server/billing/billing-clock"
  )) as ClockModule;
}

function stubClockEnv(overrides: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(overrides)) {
    vi.stubEnv(name, value as string);
  }
}

/** Removes a variable from process.env (absence is a tested condition). */
function unsetEnv(name: string): void {
  delete process.env[name];
}

/**
 * The full four-condition activation set with a pin 1 h in the past
 * (inside the 30-day bound regardless of test execution time).
 */
function activeEnv(): Record<string, string> {
  return {
    BILLING_CLOCK_TEST_MODE: "isolated",
    BILLING_CLOCK_TEST_NOW: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    STRIPE_SECRET_KEY: "sk_test_abc123",
    APP_URL: "https://staging.toddlebook.com",
  };
}

beforeEach(() => {
  clockInfoLines = [];
  // The sink lives on a globalThis anchor, so a re-imported module copy
  // (vi.resetModules) writes to the same capture.
  setLogSink((line) => {
    clockInfoLines.push(line);
  });
  clearClockAnchor();
});

afterEach(() => {
  resetLogSink();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
  clearClockAnchor();
});

async function expectWallClock(why: string, env: Record<string, string | undefined>): Promise<void> {
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) {
      unsetEnv(name);
    } else {
      stubClockEnv({ [name]: value });
    }
  }
  const clock = await freshClock();
  const before = Date.now();
  const seen = clock.billingNow();
  const after = Date.now();
  // Genuine wall clock: within the elapsed window around the call, and
  // NOT a frozen instant that sits outside it.
  expect(seen.getTime(), why).toBeGreaterThanOrEqual(before);
  expect(seen.getTime(), why).toBeLessThanOrEqual(after);
  expect(clockEvents(), why).toContain("billing_clock.wall_clock");
}

describe("fail-closed defaults (wall clock)", () => {
  it("no variables at all → wall clock, boot line says inactive", async () => {
    const clock = await freshClock();
    const before = Date.now();
    const seen = clock.billingNow();
    expect(seen.getTime()).toBeGreaterThanOrEqual(before);
    expect(clockEvents()).toEqual(["billing_clock.wall_clock"]);
  });

  it("mode missing while everything else is valid → wall clock", async () => {
    const { BILLING_CLOCK_TEST_MODE: _mode, ...rest } = activeEnv();
    unsetEnv("BILLING_CLOCK_TEST_MODE");
    for (const [name, value] of Object.entries(rest)) stubClockEnv({ [name]: value });
    const clock = await freshClock();
    const seen = clock.billingNow();
    expect(seen.getTime()).toBeGreaterThan(Date.now() - 1000);
    expect(clockEvents()).toContain("billing_clock.wall_clock");
  });

  it("mode wrong values → wall clock (exact `isolated` only)", async () => {
    for (const mode of ["isolated ", " isolated", "ISOLATED", "simulation", "test", ""]) {
      clockInfoLines = [];
      clearClockAnchor();
      await expectWallClock(`mode=${JSON.stringify(mode)}`, {
        ...activeEnv(),
        BILLING_CLOCK_TEST_MODE: mode,
      });
    }
  });

  it("pin missing or empty while everything else is valid → wall clock", async () => {
    await expectWallClock("pin unset", {
      BILLING_CLOCK_TEST_MODE: "isolated",
      BILLING_CLOCK_TEST_NOW: undefined,
      STRIPE_SECRET_KEY: "sk_test_abc123",
      APP_URL: "https://staging.toddlebook.com",
    });
    clockInfoLines = [];
    await expectWallClock("pin empty", {
      BILLING_CLOCK_TEST_MODE: "isolated",
      BILLING_CLOCK_TEST_NOW: "",
      STRIPE_SECRET_KEY: "sk_test_abc123",
      APP_URL: "https://staging.toddlebook.com",
    });
  });

  it("live or non-test Stripe keys → wall clock", async () => {
    for (const key of [
      "sk_live_abc123",
      "rk_live_abc123",
      "pk_test_abc123", // publishable prefix is not a secret-key prefix
      "sk_test", // missing separator: not the approved prefix
      " sk_test_abc123", // leading whitespace fails the raw-prefix check
      "",
    ]) {
      clockInfoLines = [];
      await expectWallClock(`key=${JSON.stringify(key)}`, {
        ...activeEnv(),
        STRIPE_SECRET_KEY: key,
      });
    }
  });

  it("live keys fail closed even when the pin and URL are perfect", async () => {
    await expectWallClock("sk_live", {
      BILLING_CLOCK_TEST_MODE: "isolated",
      BILLING_CLOCK_TEST_NOW: new Date(Date.now() + 1000).toISOString(),
      STRIPE_SECRET_KEY: "sk_live_def456",
      APP_URL: "https://staging.toddlebook.com",
    });
  });
});

describe("wrong APP_URL fails closed", () => {
  it("any URL other than the exact staging URL → wall clock", async () => {
    for (const appUrl of [
      "https://toddlebook.com",
      "https://staging.toddlebook.com/", // trailing slash
      "http://staging.toddlebook.com", // wrong scheme
      "https://staging.toddlebook.com/app", // extra path
      "https://staging.evil.example", // lookalike host
      "https://staging.toddlebook.com ", // trailing space
      "",
    ]) {
      clockInfoLines = [];
      await expectWallClock(`appUrl=${JSON.stringify(appUrl)}`, {
        ...activeEnv(),
        APP_URL: appUrl,
      });
    }
  });

  it("APP_URL missing → wall clock", async () => {
    await expectWallClock("APP_URL unset", {
      BILLING_CLOCK_TEST_MODE: "isolated",
      BILLING_CLOCK_TEST_NOW: new Date(Date.now()).toISOString(),
      STRIPE_SECRET_KEY: "sk_test_abc123",
      APP_URL: undefined,
    });
  });
});

describe("strict ISO-8601 UTC instant shape", () => {
  it("malformed pin values → wall clock (no parsing looseness)", async () => {
    const cases: Array<[string, string]> = [
      ["no milliseconds", "2026-12-01T10:00:00Z"],
      ["offset zone instead of Z", "2026-12-01T10:00:00.000+00:00"],
      ["non-UTC offset", "2026-12-01T10:00:00.000+01:00"],
      ["space separator", "2026-12-01 10:00:00.000Z"],
      ["minutes precision only", "2026-12-01T10:00Z"],
      ["date only", "2026-12-01"],
      ["epoch millis text", String(Date.now())],
      ["not a date", "not-a-date"],
      ["calendar-invalid day", "2026-02-30T00:00:00.000Z"],
      ["month 13", "2026-13-01T00:00:00.000Z"],
      ["hour 24", "2026-12-01T24:00:00.000Z"],
      ["minute 60", "2026-12-01T10:60:00.000Z"],
      ["second 60", "2026-12-01T10:00:60.000Z"],
      ["millisecond precision too high", "2026-12-01T10:00:00.0000Z"],
      ["uppercase T variant absent", "2026-12-01t10:00:00.000Z"],
      ["lowercase z", "2026-12-01T10:00:00.000z"],
      ["leading whitespace", " 2026-12-01T10:00:00.000Z"],
      ["trailing newline", "2026-12-01T10:00:00.000Z\n"],
    ];
    for (const [why, pin] of cases) {
      clockInfoLines = [];
      await expectWallClock(`${why}: ${JSON.stringify(pin)}`, {
        ...activeEnv(),
        BILLING_CLOCK_TEST_NOW: pin,
      });
    }
  });
});

describe("±30-day bound", () => {
  it("pins beyond 30 days → wall clock (both directions)", async () => {
    const tooFarFuture = new Date(Date.now() + THIRTY_DAYS_MS + 60 * 60 * 1000).toISOString();
    const tooFarPast = new Date(Date.now() - THIRTY_DAYS_MS - 60 * 60 * 1000).toISOString();
    await expectWallClock("future beyond bound", {
      ...activeEnv(),
      BILLING_CLOCK_TEST_NOW: tooFarFuture,
    });
    clockInfoLines = [];
    await expectWallClock("past beyond bound", {
      ...activeEnv(),
      BILLING_CLOCK_TEST_NOW: tooFarPast,
    });
  });

  it("exactly 30 days is inside the bound; 30 days + 1 ms is outside", async () => {
    const T0 = Date.parse("2026-11-29T12:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(T0);

    stubClockEnv({
      ...activeEnv(),
      BILLING_CLOCK_TEST_NOW: new Date(T0 + THIRTY_DAYS_MS).toISOString(),
    });
    const inside = await freshClock();
    expect(inside.billingNow().getTime()).toBe(T0 + THIRTY_DAYS_MS);
    expect(clockEvents()).toContain("billing_clock.pinned");

    clearClockAnchor();
    clockInfoLines = [];
    stubClockEnv({
      ...activeEnv(),
      BILLING_CLOCK_TEST_NOW: new Date(T0 + THIRTY_DAYS_MS + 1).toISOString(),
    });
    const outside = await freshClock();
    expect(outside.billingNow().getTime()).toBe(T0);
    expect(clockEvents()).toContain("billing_clock.wall_clock");
  });

  it("exactly 30 days into the past is inside the bound; 1 ms more is outside", async () => {
    const T0 = Date.parse("2026-11-29T12:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(T0);

    stubClockEnv({
      ...activeEnv(),
      BILLING_CLOCK_TEST_NOW: new Date(T0 - THIRTY_DAYS_MS).toISOString(),
    });
    const inside = await freshClock();
    expect(inside.billingNow().getTime()).toBe(T0 - THIRTY_DAYS_MS);

    clearClockAnchor();
    clockInfoLines = [];
    stubClockEnv({
      ...activeEnv(),
      BILLING_CLOCK_TEST_NOW: new Date(T0 - THIRTY_DAYS_MS - 1).toISOString(),
    });
    const outside = await freshClock();
    expect(outside.billingNow().getTime()).toBe(T0);
    expect(clockEvents()).toContain("billing_clock.wall_clock");
  });
});

describe("active pin (all four conditions hold)", () => {
  it("past pin: every call returns exactly the pinned instant, frozen", async () => {
    const pin = new Date(Date.now() - 60 * 60 * 1000); // 1 h ago, in bound
    stubClockEnv({ ...activeEnv(), BILLING_CLOCK_TEST_NOW: pin.toISOString() });
    const clock = await freshClock();
    const first = clock.billingNow();
    const second = clock.billingNow();
    expect(first.getTime()).toBe(pin.getTime());
    expect(second.getTime()).toBe(pin.getTime());
    // Fresh object each call (no shared mutable Date), same instant.
    expect(first).not.toBe(second);
    expect(first.getTime()).toBeLessThan(Date.now());
    expect(clockEvents()).toEqual(["billing_clock.pinned"]);
  });

  it("future pin (inside the bound): same frozen semantics", async () => {
    const pin = new Date(Date.now() + 2 * 60 * 60 * 1000); // +2 h, in bound
    stubClockEnv({ ...activeEnv(), BILLING_CLOCK_TEST_NOW: pin.toISOString() });
    const clock = await freshClock();
    expect(clock.billingNow().getTime()).toBe(pin.getTime());
    expect(clock.billingNow().getTime()).toBe(pin.getTime());
  });

  it("rk_test_ secret keys also satisfy the test-key condition", async () => {
    const pin = new Date(Date.now() - 30 * 1000);
    stubClockEnv({
      ...activeEnv(),
      BILLING_CLOCK_TEST_NOW: pin.toISOString(),
      STRIPE_SECRET_KEY: "rk_test_rolling_key",
    });
    const clock = await freshClock();
    expect(clock.billingNow().getTime()).toBe(pin.getTime());
  });

  it("the boot line never contains the pin, the key or the URL", async () => {
    const pin = new Date(Date.now() - 1000);
    const secret = "sk_test_super_secret_value";
    stubClockEnv({
      ...activeEnv(),
      BILLING_CLOCK_TEST_NOW: pin.toISOString(),
      STRIPE_SECRET_KEY: secret,
    });
    await freshClock();
    // Exactly one line was written (so the checks below are not vacuous).
    expect(clockEvents()).toEqual(["billing_clock.pinned"]);
    const joined = clockInfoLines.join("\n");
    expect(joined).not.toContain(pin.toISOString());
    expect(joined).not.toContain(secret);
    expect(joined).not.toContain("staging.toddlebook.com");
    expect(joined).not.toContain("BILLING_CLOCK_TEST_NOW");
  });

  it("the inactive boot line never contains variable values either", async () => {
    await expectWallClock("inactive value safety", {
      ...activeEnv(),
      STRIPE_SECRET_KEY: "sk_live_should_never_be_logged",
    });
    expect(clockEvents()).toEqual(["billing_clock.wall_clock"]);
    expect(clockInfoLines.join("\n")).not.toContain("sk_live_should_never_be_logged");
  });
});

describe("one decision per process (globalThis anchor)", () => {
  it("two module copies (re-import after resetModules) share the frozen pin and log once", async () => {
    const pin = new Date(Date.now() - 5 * 60 * 1000);
    stubClockEnv({ ...activeEnv(), BILLING_CLOCK_TEST_NOW: pin.toISOString() });
    // Production duplication: a second graph copy loads WITHOUT anyone
    // resetting the globalThis anchor — it must reuse the first copy's
    // decision (same frozen pin, no second boot line).
    vi.resetModules();
    clearClockAnchor();
    const first = (await import(
      "../../src/server/billing/billing-clock"
    )) as ClockModule;
    vi.resetModules();
    const second = (await import(
      "../../src/server/billing/billing-clock"
    )) as ClockModule;
    expect(first.billingNow().getTime()).toBe(pin.getTime());
    expect(second.billingNow().getTime()).toBe(pin.getTime());
    expect(clockInfoLines).toHaveLength(1);
  });

  it("an inactive decision also persists across module copies", async () => {
    stubClockEnv({ BILLING_CLOCK_TEST_MODE: "isolated" });
    vi.resetModules();
    clearClockAnchor();
    const first = (await import(
      "../../src/server/billing/billing-clock"
    )) as ClockModule;
    vi.resetModules();
    const second = (await import(
      "../../src/server/billing/billing-clock"
    )) as ClockModule;
    expect(first.billingNow().getTime()).toBeLessThanOrEqual(Date.now());
    expect(second.billingNow().getTime()).toBeLessThanOrEqual(Date.now());
    expect(clockInfoLines).toHaveLength(1);
    expect(clockEvents()).toEqual(["billing_clock.wall_clock"]);
  });
});

describe("the seam never throws", () => {
  it("garbage environments still return a usable Date", async () => {
    stubClockEnv({
      BILLING_CLOCK_TEST_MODE: "isolated",
      BILLING_CLOCK_TEST_NOW: "garbage",
      STRIPE_SECRET_KEY: "not-a-stripe-key",
      APP_URL: "not-a-url",
    });
    const clock = await freshClock();
    expect(clock.billingNow()).toBeInstanceOf(Date);
    expect(clock.billingNow().getTime()).not.toBeNaN();
  });

  it("wall-clock fallback genuinely tracks real time", async () => {
    const clock = await freshClock();
    const seen = clock.billingNow().getTime();
    const realBefore = Date.now();
    expect(Math.abs(seen - realBefore)).toBeLessThan(1000);
  });
});

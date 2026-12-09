// Unit tests for the server-side entitlement composition (issue #35; TR-13
// critical-module coverage; AC-02 status mapping/authz; FR-11/FR-25/FR-26/
// FR-27/FR-31/FR-33; AC-10/AC-11/AC-12). The mirror, reconcile and pool are
// replaced so every decision branch runs on a controlled clock without
// PostgreSQL or Stripe; tests/integration/billing.test.ts and
// tests/integration/care-boundary.test.ts prove the same paths on the real
// schema.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/server/billing/subscription-service", () => ({
  getSubscriptionMirror: vi.fn(),
  ensureLockedTransition: vi.fn(),
  clearAccessEnd: vi.fn(),
}));
vi.mock("../../src/server/billing/reconcile", () => ({
  reconcileSubscription: vi.fn(),
}));
vi.mock("../../src/server/db/pool", () => ({
  getDatabasePool: vi.fn(),
}));

import { getDatabasePool } from "../../src/server/db/pool";
import { reconcileSubscription } from "../../src/server/billing/reconcile";
import {
  clearAccessEnd,
  ensureLockedTransition,
  getSubscriptionMirror,
  type SubscriptionMirrorRow,
} from "../../src/server/billing/subscription-service";
import {
  lookupUserIdByEmail,
  requireCareAccess,
  requireSettingsAccess,
  resolveAccess,
  signInAllowedForEmail,
} from "../../src/server/billing/entitlement";
import {
  resetLogSink,
  setLogSink,
} from "../../src/server/observability/logger";

const NOW = new Date("2027-01-15T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const USER = "user-entitlement-1";

function mirror(
  patch: Partial<SubscriptionMirrorRow> = {},
): SubscriptionMirrorRow {
  return {
    userId: USER,
    stripeCustomerId: "cus_fixture",
    stripeSubscriptionId: "sub_fixture",
    priceId: "price_fixture",
    status: "active",
    currentPeriodEnd: new Date(NOW.getTime() + 10 * 24 * HOUR),
    cancelAtPeriodEnd: false,
    paymentFailedAt: null,
    accessEndAt: null,
    updatedAt: new Date(NOW.getTime() - HOUR),
    ...patch,
  };
}

const savedMode = process.env.DEPLOYMENT_MODE;
let logged: Array<Record<string, unknown>>;

beforeEach(() => {
  process.env.DEPLOYMENT_MODE = "cloud";
  logged = [];
  setLogSink((line) =>
    logged.push(JSON.parse(line) as Record<string, unknown>),
  );
});
afterEach(() => {
  vi.resetAllMocks();
  resetLogSink();
  if (savedMode === undefined) delete process.env.DEPLOYMENT_MODE;
  else process.env.DEPLOYMENT_MODE = savedMode;
});

describe("resolveAccess (mode composition)", () => {
  it("fails closed to locked for an unknown mode without reading the mirror", async () => {
    process.env.DEPLOYMENT_MODE = "mystery";
    expect(await resolveAccess(USER, NOW)).toBe("locked");
    delete process.env.DEPLOYMENT_MODE;
    expect(await resolveAccess(USER, NOW)).toBe("locked");
    expect(getSubscriptionMirror).not.toHaveBeenCalled();
  });

  it("self-host is always full and never reads billing state (FR-26)", async () => {
    process.env.DEPLOYMENT_MODE = "selfhost";
    expect(await resolveAccess(USER, NOW)).toBe("full");
    expect(getSubscriptionMirror).not.toHaveBeenCalled();
    expect(reconcileSubscription).not.toHaveBeenCalled();
  });

  it("cloud without a mirror row is billing-only onboarding and never reconciles", async () => {
    vi.mocked(getSubscriptionMirror).mockResolvedValue(null);
    expect(await resolveAccess(USER, NOW)).toBe("billing_only");
    expect(reconcileSubscription).not.toHaveBeenCalled();
  });
});

describe("resolveAccess (reconcile and transitions)", () => {
  it("a fresh active mirror maps directly without reconciling or writing", async () => {
    vi.mocked(getSubscriptionMirror).mockResolvedValue(mirror());
    expect(await resolveAccess(USER, NOW)).toBe("full");
    expect(reconcileSubscription).not.toHaveBeenCalled();
    expect(ensureLockedTransition).not.toHaveBeenCalled();
    expect(clearAccessEnd).not.toHaveBeenCalled();
  });

  it("a stale mirror reconciles and maps the refreshed row", async () => {
    vi.mocked(getSubscriptionMirror).mockResolvedValue(
      mirror({ updatedAt: new Date(NOW.getTime() - 25 * HOUR) }),
    );
    vi.mocked(reconcileSubscription).mockResolvedValue({
      outcome: "reconciled",
      mirror: mirror({ status: "canceled", accessEndAt: NOW }),
    });
    expect(await resolveAccess(USER, NOW)).toBe("locked");
    expect(reconcileSubscription).toHaveBeenCalledWith(USER, { now: NOW });
    expect(ensureLockedTransition).not.toHaveBeenCalled();
  });

  it("a reconcile that returns no row keeps the local mirror (no idle grant, no revocation)", async () => {
    vi.mocked(getSubscriptionMirror).mockResolvedValue(
      mirror({
        status: "past_due",
        paymentFailedAt: new Date(NOW.getTime() - HOUR),
      }),
    );
    vi.mocked(reconcileSubscription).mockResolvedValue({
      outcome: "reconciled",
      mirror: null,
    });
    expect(await resolveAccess(USER, NOW)).toBe("full");
  });

  it("an unavailable Stripe keeps the local mapping — an expired past_due stays locked", async () => {
    vi.mocked(getSubscriptionMirror).mockResolvedValue(
      mirror({
        status: "past_due",
        paymentFailedAt: new Date(NOW.getTime() - 8 * 24 * HOUR),
      }),
    );
    vi.mocked(reconcileSubscription).mockResolvedValue({
      outcome: "unavailable",
    });
    expect(await resolveAccess(USER, NOW)).toBe("locked");
    expect(ensureLockedTransition).toHaveBeenCalledWith(USER, NOW);
  });

  it("a locked mirror whose access end is already recorded is not re-transitioned", async () => {
    vi.mocked(getSubscriptionMirror).mockResolvedValue(
      mirror({ status: "unpaid", accessEndAt: new Date(NOW.getTime() - HOUR) }),
    );
    expect(await resolveAccess(USER, NOW)).toBe("locked");
    expect(ensureLockedTransition).not.toHaveBeenCalled();
    expect(clearAccessEnd).not.toHaveBeenCalled();
  });

  it("returned access clears a stale retention anchor (#31 reads access_end_at)", async () => {
    vi.mocked(getSubscriptionMirror).mockResolvedValue(
      mirror({ accessEndAt: new Date(NOW.getTime() - 24 * HOUR) }),
    );
    expect(await resolveAccess(USER, NOW)).toBe("full");
    expect(clearAccessEnd).toHaveBeenCalledWith(USER, NOW);
  });
});

describe("requireCareAccess / requireSettingsAccess (boundary envelopes)", () => {
  it("care: full proceeds; billing-only is PAYMENT_REQUIRED; locked is FORBIDDEN", async () => {
    vi.mocked(getSubscriptionMirror).mockResolvedValueOnce(mirror());
    expect(await requireCareAccess(USER, NOW)).toBeNull();

    vi.mocked(getSubscriptionMirror).mockResolvedValueOnce(null);
    const onboarding = await requireCareAccess(USER, NOW);
    expect(onboarding?.ok === false && onboarding.error.code).toBe(
      "PAYMENT_REQUIRED",
    );

    vi.mocked(getSubscriptionMirror).mockResolvedValueOnce(
      mirror({ status: "canceled", accessEndAt: NOW }),
    );
    const locked = await requireCareAccess(USER, NOW);
    expect(locked?.ok === false && locked.error.code).toBe("FORBIDDEN");

    expect(
      logged.map((line) => [line.event, line.surface, line.access]),
    ).toEqual([
      ["entitlement.denied", "care", "billing_only"],
      ["entitlement.denied", "care", "locked"],
    ]);
  });

  it("settings: reachable for full and billing-only; locked has no settings exception", async () => {
    vi.mocked(getSubscriptionMirror).mockResolvedValueOnce(mirror());
    expect(await requireSettingsAccess(USER, NOW)).toBeNull();
    vi.mocked(getSubscriptionMirror).mockResolvedValueOnce(null);
    expect(await requireSettingsAccess(USER, NOW)).toBeNull();
    vi.mocked(getSubscriptionMirror).mockResolvedValueOnce(
      mirror({ status: "paused", accessEndAt: NOW }),
    );
    const locked = await requireSettingsAccess(USER, NOW);
    expect(locked?.ok === false && locked.error.code).toBe("FORBIDDEN");
    expect(logged.map((line) => line.surface)).toEqual(["settings"]);
  });
});

describe("signInAllowedForEmail (refuse before a session is minted)", () => {
  function poolReturning(rows: Array<Record<string, unknown>>) {
    const query = vi.fn().mockResolvedValue({ rows });
    vi.mocked(getDatabasePool).mockReturnValue({ query } as never);
    return query;
  }

  it("self-host and unknown modes never look up or lock", async () => {
    for (const mode of ["selfhost", "mystery"]) {
      process.env.DEPLOYMENT_MODE = mode;
      expect(await signInAllowedForEmail("owner@test.example", NOW)).toBe(true);
    }
    expect(getDatabasePool).not.toHaveBeenCalled();
  });

  it("an unknown email is allowed (uniform credential failure follows)", async () => {
    const query = poolReturning([]);
    expect(await signInAllowedForEmail("nobody@test.example", NOW)).toBe(true);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('FROM "user"'), [
      "nobody@test.example",
    ]);
  });

  it("a locked account is refused; an active one is allowed", async () => {
    poolReturning([{ id: USER }]);
    vi.mocked(getSubscriptionMirror).mockResolvedValueOnce(
      mirror({ status: "canceled", accessEndAt: NOW }),
    );
    expect(await signInAllowedForEmail("owner@test.example", NOW)).toBe(false);
    vi.mocked(getSubscriptionMirror).mockResolvedValueOnce(mirror());
    expect(await signInAllowedForEmail("owner@test.example", NOW)).toBe(true);
  });

  it("a non-text id from the user table is treated as unknown", async () => {
    poolReturning([{ id: 42 }]);
    expect(await lookupUserIdByEmail("owner@test.example")).toBeNull();
  });
});

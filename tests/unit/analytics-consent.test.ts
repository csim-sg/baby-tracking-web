// Analytics consent (issue #63): the cookie projection, the cloud-only
// store decision, and the sign-up "new user only" mark. The path × mode ×
// consent matrix lives in observability-boundaries.test.ts.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  noteAnalyticsSignupUser,
  runSignupAnalyticsContext,
  signupAnalyticsCreatedUserId,
} from "../../src/server/analytics-consent-signup";
import {
  analyticsConsentGrantedFromCookieHeader,
  analyticsConsentSecret,
  analyticsConsentSetCookie,
  analyticsConsentToken,
  ANALYTICS_CONSENT_COOKIE,
} from "../../src/server/analytics-consent-cookie";
import {
  analyticsConsentStorageEnabled,
  readAnalyticsConsent,
  rememberAnalyticsConsent,
  writeAnalyticsConsent,
  type AnalyticsConsentExecutor,
} from "../../src/server/analytics-consent";

const SECRET = "not-a-real-secret-0123456789abcdef";

function cookieHeader(value: string): string {
  return `other=1; ${ANALYTICS_CONSENT_COOKIE}=${value}`;
}

describe("analytics consent cookie", () => {
  it("treats a blank secret as missing", () => {
    expect(analyticsConsentSecret(undefined)).toBeNull();
    expect(analyticsConsentSecret("  ")).toBeNull();
    expect(analyticsConsentSecret(SECRET)).toBe(SECRET);
  });

  it("accepts only the signed token", () => {
    const token = analyticsConsentToken(SECRET);
    expect(
      analyticsConsentGrantedFromCookieHeader(cookieHeader(token), SECRET),
    ).toBe(true);
    expect(analyticsConsentGrantedFromCookieHeader(undefined, SECRET)).toBe(
      false,
    );
    expect(
      analyticsConsentGrantedFromCookieHeader(cookieHeader(token), ""),
    ).toBe(false);
    expect(
      analyticsConsentGrantedFromCookieHeader(
        cookieHeader(token),
        "other-secret",
      ),
    ).toBe(false);
    const flipped = `${token.slice(0, -1)}${token.endsWith("a") ? "b" : "a"}`;
    expect(
      analyticsConsentGrantedFromCookieHeader(cookieHeader(flipped), SECRET),
    ).toBe(false);
    expect(
      analyticsConsentGrantedFromCookieHeader(cookieHeader("granted"), SECRET),
    ).toBe(false);
  });

  it("sets an HttpOnly cookie for a grant and clears it otherwise", () => {
    const set = analyticsConsentSetCookie(true, {
      secret: SECRET,
      secure: true,
    });
    expect(set).toContain(
      `${ANALYTICS_CONSENT_COOKIE}=${analyticsConsentToken(SECRET)}`,
    );
    expect(set).toContain("HttpOnly");
    expect(set).toContain("Secure");
    expect(set).toContain("SameSite=Lax");
    const cleared = analyticsConsentSetCookie(false, {
      secret: SECRET,
      secure: false,
    });
    expect(cleared).toContain("Max-Age=0");
    expect(cleared).not.toContain("Secure");
    expect(
      analyticsConsentSetCookie(true, { secret: "  ", secure: true }),
    ).toContain("Max-Age=0");
  });
});

describe("analytics consent storage", () => {
  const base = {
    DATABASE_URL: "postgres://app:not-a-real-password@db.invalid/toddlebook",
    AUTH_SECRET: SECRET,
    APP_URL: "https://toddlebook.example",
  };

  it("is cloud-only", () => {
    expect(
      analyticsConsentStorageEnabled({ ...base, DEPLOYMENT_MODE: "cloud" }),
    ).toBe(true);
    expect(
      analyticsConsentStorageEnabled({ ...base, DEPLOYMENT_MODE: "selfhost" }),
    ).toBe(false);
    expect(analyticsConsentStorageEnabled({ ...base })).toBe(false);
    expect(
      analyticsConsentStorageEnabled({ ...base, DEPLOYMENT_MODE: "onprem" }),
    ).toBe(false);
  });

  it("reads absence as denied and a store failure as unavailable", async () => {
    const rows: Array<Record<string, unknown>> = [];
    const executor: AnalyticsConsentExecutor = {
      query: async () => ({ rows }),
    };
    expect(await readAnalyticsConsent(executor, "user-1")).toBe("denied");
    rows.push({ granted: true });
    expect(await readAnalyticsConsent(executor, "user-1")).toBe("granted");
    rows[0] = { granted: false };
    expect(await readAnalyticsConsent(executor, "user-1")).toBe("denied");
    const down: AnalyticsConsentExecutor = {
      query: async () => {
        throw new Error("relation analytics_consent does not exist");
      },
    };
    expect(await readAnalyticsConsent(down, "user-1")).toBe("unavailable");
  });

  it("writes a parameterized upsert and never interpolates the user id", async () => {
    let sql = "";
    let values: unknown[] = [];
    const executor: AnalyticsConsentExecutor = {
      query: async (statement, bound) => {
        sql = statement;
        values = bound ?? [];
        return { rows: [] };
      },
    };
    await writeAnalyticsConsent(executor, "user-1", true);
    expect(sql).toContain('INSERT INTO "analytics_consent"');
    expect(sql).toContain("ON CONFLICT");
    expect(sql).not.toContain("user-1");
    expect(values).toEqual(["user-1", true]);
  });

  it("a failed write stays unavailable and does not throw", async () => {
    const down: AnalyticsConsentExecutor = {
      query: async () => {
        throw new Error(
          "insert or update on table analytics_consent violates foreign key",
        );
      },
    };
    await expect(
      rememberAnalyticsConsent(down, "synthetic-id", true, {
        ...base,
        DEPLOYMENT_MODE: "cloud",
      }),
    ).resolves.toBe("unavailable");
  });
});

describe("sign-up analytics mark", () => {
  it("records a new user id only inside an opt-in sign-up", async () => {
    let seen: string | null = "stale";
    await runSignupAnalyticsContext(true, async () => {
      noteAnalyticsSignupUser("user-new");
      seen = signupAnalyticsCreatedUserId();
    });
    expect(seen).toBe("user-new");
    expect(signupAnalyticsCreatedUserId()).toBeNull();

    await runSignupAnalyticsContext(false, async () => {
      noteAnalyticsSignupUser("user-ignored");
      seen = signupAnalyticsCreatedUserId();
    });
    expect(seen).toBeNull();

    noteAnalyticsSignupUser("user-outside");
    expect(signupAnalyticsCreatedUserId()).toBeNull();
  });

  it("sign-up falls back to the response user id when the create hook mark is empty", () => {
    const source = readFileSync(
      join("src", "server", "auth", "fns.ts"),
      "utf8",
    );
    expect(source).toContain("signupAnalyticsCreatedUserId()");
    expect(source).toContain("userIdFromAuthOutcome(outcome)");
  });
});

describe("analytics consent UI defaults", () => {
  it("the registration checkbox starts unchecked and is cloud-gated", () => {
    const source = readFileSync(
      join("src", "routes", "sign-up", "index.tsx"),
      "utf8",
    );
    expect(source).toContain("useState(false)");
    expect(source).toContain("flags.analyticsOptInAvailable");
    expect(source).not.toContain("defaultChecked");
    expect(source).toContain("works the same either way");
  });

  it("settings can withdraw consent without being the only way to use the app", () => {
    const source = readFileSync(
      join("src", "routes", "app", "settings.tsx"),
      "utf8",
    );
    expect(source).toContain("Allow page-view analytics");
    expect(source).toContain("fully usable either");
    expect(source).toContain("setAnalyticsConsent");
    expect(source).not.toContain("googletagmanager");
  });
});

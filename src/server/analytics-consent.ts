/**
 * Cloud analytics-consent store (issue #63).
 *
 * One row per account in `analytics_consent`. Absence is not granted.
 * Self-host and an unknown mode never read or write the table for this
 * preference. A missing table or a database error is "unavailable": the
 * tag stays off and the rest of the product keeps working.
 *
 * The signed cookie is the render-path projection. This module may use
 * the pool; the root document must not import it.
 */
import { setResponseHeader } from "@tanstack/react-start/server";

import { analyticsConsentSetCookie } from "./analytics-consent-cookie";
import { getDatabasePool } from "./db/pool";
import { parseRuntimeConfig } from "./runtime-config";

export type AnalyticsConsentExecutor = {
  query(
    sql: string,
    values?: unknown[],
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
};

export type AnalyticsConsentState = "granted" | "denied" | "unavailable";

export function analyticsConsentStorageEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const config = parseRuntimeConfig(env);
  return config.mode.known && config.mode.value === "cloud";
}

function cookieSecure(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.APP_URL?.trim();
  if (!raw) {
    return false;
  }
  try {
    return new URL(raw).protocol === "https:";
  } catch {
    return false;
  }
}

export function appendAnalyticsConsentCookie(
  granted: boolean,
  env: Record<string, string | undefined> = process.env,
): void {
  setResponseHeader(
    "Set-Cookie",
    analyticsConsentSetCookie(granted, {
      secret: env.AUTH_SECRET,
      secure: cookieSecure(env),
    }),
  );
}

export async function readAnalyticsConsent(
  executor: AnalyticsConsentExecutor,
  userId: string,
): Promise<AnalyticsConsentState> {
  try {
    const result = await executor.query(
      `SELECT "granted" FROM "analytics_consent" WHERE "user_id" = $1`,
      [userId],
    );
    const row = result.rows[0];
    if (!row) {
      return "denied";
    }
    return row.granted === true ? "granted" : "denied";
  } catch {
    return "unavailable";
  }
}

export async function writeAnalyticsConsent(
  executor: AnalyticsConsentExecutor,
  userId: string,
  granted: boolean,
): Promise<void> {
  await executor.query(
    `INSERT INTO "analytics_consent" ("user_id", "granted", "updated_at")
     VALUES ($1, $2, now())
     ON CONFLICT ("user_id") DO UPDATE
     SET "granted" = EXCLUDED."granted", "updated_at" = now()`,
    [userId, granted],
  );
}

/**
 * Persists a cloud preference and projects it onto the cookie. A store
 * failure leaves the cookie unchanged and reports `unavailable` — callers
 * must not treat that as a blocked account.
 */
export async function rememberAnalyticsConsent(
  executor: AnalyticsConsentExecutor,
  userId: string,
  granted: boolean,
  env: Record<string, string | undefined> = process.env,
): Promise<"saved" | "skipped" | "unavailable"> {
  if (!analyticsConsentStorageEnabled(env)) {
    return "skipped";
  }
  try {
    await writeAnalyticsConsent(executor, userId, granted);
  } catch {
    return "unavailable";
  }
  appendAnalyticsConsentCookie(granted, env);
  return "saved";
}

export async function rememberAnalyticsConsentForUser(
  userId: string,
  granted: boolean,
): Promise<"saved" | "skipped" | "unavailable"> {
  return rememberAnalyticsConsent(getDatabasePool(), userId, granted);
}

/** Aligns the cookie with the stored row. Unavailable storage clears it. */
export async function syncAnalyticsConsentCookie(
  executor: AnalyticsConsentExecutor,
  userId: string,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  if (!analyticsConsentStorageEnabled(env)) {
    appendAnalyticsConsentCookie(false, env);
    return;
  }
  const state = await readAnalyticsConsent(executor, userId);
  appendAnalyticsConsentCookie(state === "granted", env);
}

export async function syncAnalyticsConsentCookieForUser(
  userId: string,
): Promise<void> {
  return syncAnalyticsConsentCookie(getDatabasePool(), userId);
}

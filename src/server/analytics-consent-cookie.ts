/**
 * Signed analytics-consent cookie (issue #63).
 *
 * The account row is the record. The free document (`/`) must not import
 * the database or the auth instance, so the root render flag reads only
 * this cookie. It is HttpOnly, set by the server after a cloud opt-in,
 * sign-in sync, or settings change, and cleared on withdrawal and sign-out.
 * A missing, blank, or bad signature is not consent.
 *
 * The value is an HMAC of a fixed label. It carries no user id, email, or
 * care data. Copying it to another browser can only turn the tag on; it
 * is not a session.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const ANALYTICS_CONSENT_COOKIE = "tb_analytics_consent";

const TOKEN_LABEL = "toddlebook.analytics-consent.v1";
const MAX_AGE_SECONDS = 60 * 60 * 24 * 365;

export function analyticsConsentSecret(raw: string | undefined): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const secret = raw.trim();
  return secret.length === 0 ? null : secret;
}

export function analyticsConsentToken(secret: string): string {
  return createHmac("sha256", secret).update(TOKEN_LABEL).digest("base64url");
}

export function analyticsConsentGrantedFromCookieHeader(
  cookieHeader: string | undefined,
  secretRaw: string | undefined,
): boolean {
  const secret = analyticsConsentSecret(secretRaw);
  if (!secret || !cookieHeader) {
    return false;
  }
  const expected = analyticsConsentToken(secret);
  const prefix = `${ANALYTICS_CONSENT_COOKIE}=`;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed.startsWith(prefix)) {
      continue;
    }
    let value = trimmed.slice(prefix.length);
    try {
      value = decodeURIComponent(value);
    } catch {
      return false;
    }
    const actual = Buffer.from(value);
    const wanted = Buffer.from(expected);
    if (actual.length !== wanted.length) {
      return false;
    }
    return timingSafeEqual(actual, wanted);
  }
  return false;
}

/** Set-Cookie header value. A grant without a secret clears instead. */
export function analyticsConsentSetCookie(
  granted: boolean,
  options: { secret: string | undefined; secure: boolean },
): string {
  const secure = options.secure ? "; Secure" : "";
  const attributes = `Path=/; HttpOnly; SameSite=Lax${secure}`;
  const secret = analyticsConsentSecret(options.secret);
  if (!granted || !secret) {
    return `${ANALYTICS_CONSENT_COOKIE}=; Max-Age=0; ${attributes}`;
  }
  const token = analyticsConsentToken(secret);
  return `${ANALYTICS_CONSENT_COOKIE}=${token}; Max-Age=${MAX_AGE_SECONDS}; ${attributes}`;
}

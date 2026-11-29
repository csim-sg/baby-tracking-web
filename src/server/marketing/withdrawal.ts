/**
 * Login-free consent withdrawal (SPEC-003 S3, issue #53; ADR-003 §7;
 * FR-16/FR-21). No session is required and no outcome reveals whether the
 * account exists: `invalid_token`, `unknown_account` and `store_unavailable`
 * all render the SAME uniform response upstream.
 *
 * Mechanics:
 * - The token is verified (HMAC + expiry, pure); the state change is ONLY
 *   the append-only `withdrawn` event carrying the token's unique `jti`
 *   (`ON CONFLICT DO NOTHING`), so:
 *   · first submission → `applied`;
 *   · replay of the same token → `already_applied` (single use via the
 *     unique constraint — no token table);
 *   · a concurrent duplicate loses the race harmlessly (same outcome);
 *   · a token whose user row is gone fails the FK (`unknown_account`) and
 *     still renders the uniform response.
 * - Rate-limited with the existing PostgreSQL-backed limiter, per IP and
 *   per token (the limiter stores only SHA-256 `scope:identifier` keys, so
 *   the token itself is never stored or logged). The limiter fails closed.
 * - `text_version` records the ACTIVE code constant at withdrawal time;
 *   the withdrawal revokes the purpose regardless of the grant's version.
 * - `source` is `account_settings` in this slice: S3 mints withdrawal
 *   tokens only from `/app/settings` (email minting is a later, deferred
 *   slice; the check constraint already admits `email_link`).
 * - No suppression row is written here (S5 owns the suppression lifecycle).
 *
 * This module never logs the token, its payload, an email, or a user id.
 */

import { consumeRateLimit } from "../auth/rate-limit";
import { getDatabasePool } from "../db/pool";
import {
  recordConsentEvent,
  type MarketingExecutor,
  type MarketingPurpose,
} from "./consent";
import { MARKETING_CONSENT_TEXT_VERSION } from "./consent-text";
import { marketingRateLimitedResponse } from "./http-responses";
import { verifyWithdrawalToken } from "./tokens";

/** Login-free endpoint budgets (per IP and per token, independent). */
export const WITHDRAW_RATE_LIMITS = {
  ip: { limit: 10, windowSeconds: 60 * 60 },
  token: { limit: 10, windowSeconds: 60 * 60 },
} as const;

export const WITHDRAW_RATE_LIMIT_SCOPE = "marketing-withdraw";

export type WithdrawalApplication =
  | { ok: true; result: "applied" | "already_applied" }
  | {
      ok: false;
      reason: "invalid_token" | "unknown_account" | "store_unavailable";
    };

/**
 * Applies one withdrawal attempt against `executor`. Never throws for an
 * expected failure; store errors surface as `store_unavailable` (the
 * caller renders the uniform/503 response). `nowSec` is a test seam.
 */
export async function applyWithdrawal(
  executor: MarketingExecutor,
  input: { token: string; secret: string; nowSec?: number },
): Promise<WithdrawalApplication> {
  const verified = verifyWithdrawalToken(
    input.token,
    input.secret,
    input.nowSec,
  );
  if (!verified.ok) {
    return { ok: false, reason: "invalid_token" };
  }
  const payload = verified.payload;
  try {
    const { inserted } = await recordConsentEvent(executor, {
      userId: payload.uid,
      purpose: payload.purpose as MarketingPurpose,
      action: "withdrawn",
      textVersion: MARKETING_CONSENT_TEXT_VERSION,
      source: "account_settings",
      tokenJti: payload.jti,
    });
    return { ok: true, result: inserted ? "applied" : "already_applied" };
  } catch (error) {
    // Postgres foreign_key_violation (23503): the account does not exist —
    // uniform rejection, no existence disclosure upstream.
    if ((error as { code?: string }).code === "23503") {
      return { ok: false, reason: "unknown_account" };
    }
    return { ok: false, reason: "store_unavailable" };
  }
}

/**
 * Rate-limits one withdrawal attempt (per IP + per token). Returns the 429
 * Response when a budget is exceeded (fail closed: limiter errors already
 * resolve `allowed: false`). Marketing owns its budgets and response shape
 * here — no auth rate-limit policy is added or modified.
 */
export async function enforceWithdrawRateLimits(
  ip: string,
  token: string,
): Promise<Response | null> {
  const pool = getDatabasePool();
  const perIp = await consumeRateLimit(
    pool,
    WITHDRAW_RATE_LIMIT_SCOPE,
    `ip:${ip}`,
    WITHDRAW_RATE_LIMITS.ip.limit,
    WITHDRAW_RATE_LIMITS.ip.windowSeconds,
  );
  if (!perIp.allowed) {
    return marketingRateLimitedResponse(perIp.retryAfterSeconds);
  }
  const perToken = await consumeRateLimit(
    pool,
    WITHDRAW_RATE_LIMIT_SCOPE,
    `token:${token}`,
    WITHDRAW_RATE_LIMITS.token.limit,
    WITHDRAW_RATE_LIMITS.token.windowSeconds,
  );
  if (!perToken.allowed) {
    return marketingRateLimitedResponse(perToken.retryAfterSeconds);
  }
  return null;
}

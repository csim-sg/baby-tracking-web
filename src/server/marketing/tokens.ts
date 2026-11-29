/**
 * Marketing withdrawal tokens and the suppression subject hash (SPEC-003 S3,
 * issue #53; ADR-003 §4/§7).
 *
 * Token contract (ADR-003 §7, binding):
 * - HMAC-SHA-256 signed payload `{v, uid, purpose, exp, jti}`, encoded
 *   URL-safe (`base64url(payload).base64url(mac)`). Tokens are NOT stored:
 *   single-use semantics come from the unique `token_jti` recorded on the
 *   withdrawal event (0003 migration), so there is no token table.
 * - The signing key is derived from `AUTH_SECRET` with HKDF and the fixed
 *   context `toddlebook.marketing.token.v1` — no new secret. Rotating
 *   `AUTH_SECRET` invalidates outstanding links (accepted consequence).
 * - 30-day expiry. Invalid, expired, reused or unknown tokens are
 *   indistinguishable to callers (uniform outcome upstream) and never
 *   reveal whether the account exists.
 * - The suppression hash uses a DIFFERENT HKDF context
 *   (`toddlebook.marketing.suppression.v1`) so the same `AUTH_SECRET` never
 *   produces a reusable cross-purpose key. The hash is stable across
 *   deployments and never reversible to the email.
 *
 * Never log a token, its payload, or a subject hash input.
 */

import { createHmac, hkdfSync, randomUUID, timingSafeEqual } from "node:crypto";

import { normalizeEmail } from "../auth/email";
import type { MarketingPurpose } from "./consent";

export const TOKEN_HKDF_CONTEXT = "toddlebook.marketing.token.v1";
export const SUPPRESSION_HKDF_CONTEXT = "toddlebook.marketing.suppression.v1";

/** ADR-003 §7: withdrawal links expire after 30 days. */
export const TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Payload format version — reject anything this code does not understand. */
export const TOKEN_FORMAT_VERSION = 1;

export type WithdrawalTokenPayload = {
  v: number;
  uid: string;
  purpose: MarketingPurpose;
  /** Expiry, UNIX seconds. */
  exp: number;
  /** Unique token id — recorded on the withdrawal event; single use. */
  jti: string;
};

export type VerifiedToken =
  | { ok: true; payload: WithdrawalTokenPayload }
  | {
      ok: false;
      reason:
        | "malformed"
        | "bad_signature"
        | "unknown_version"
        | "unknown_purpose"
        | "expired";
    };

function derivedKey(context: string, secret: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, "", context, 32));
}

function hmac(payloadBytes: Buffer, secret: string): Buffer {
  return createHmac("sha256", derivedKey(TOKEN_HKDF_CONTEXT, secret))
    .update(payloadBytes)
    .digest();
}

/**
 * Mints a withdrawal token for one purpose. `nowSec` defaults to the
 * current time; tests inject it for deterministic expiry. The caller owns
 * transport (settings link today, email link in a later slice) and must
 * treat the token as a secret (never logged).
 */
export function createWithdrawalToken(input: {
  secret: string;
  userId: string;
  purpose: MarketingPurpose;
  nowSec?: number;
}): { token: string; jti: string; exp: number } {
  const exp =
    (input.nowSec ?? Math.floor(Date.now() / 1000)) + TOKEN_TTL_SECONDS;
  const payload: WithdrawalTokenPayload = {
    v: TOKEN_FORMAT_VERSION,
    uid: input.userId,
    purpose: input.purpose,
    exp,
    jti: randomUUID(),
  };
  const payloadBytes = Buffer.from(JSON.stringify(payload), "utf8");
  const mac = hmac(payloadBytes, input.secret);
  return {
    token: `${payloadBytes.toString("base64url")}.${mac.toString("base64url")}`,
    jti: payload.jti,
    exp,
  };
}

/**
 * Verifies a withdrawal token without touching any store (the GET
 * confirmation page uses this — signature/expiry checks never mutate and
 * never reveal account existence). Every failure mode is a typed reason;
 * this function never throws and never logs.
 */
export function verifyWithdrawalToken(
  token: string,
  secret: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): VerifiedToken {
  const parts = token.split(".");
  if (parts.length !== 2) {
    return { ok: false, reason: "malformed" };
  }
  const [payloadPart, macPart] = parts;
  let payloadBytes: Buffer;
  let macBytes: Buffer;
  try {
    payloadBytes = Buffer.from(payloadPart ?? "", "base64url");
    macBytes = Buffer.from(macPart ?? "", "base64url");
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (payloadBytes.length === 0 || macBytes.length === 0) {
    return { ok: false, reason: "malformed" };
  }
  const expected = hmac(payloadBytes, secret);
  if (
    macBytes.length !== expected.length ||
    !timingSafeEqual(macBytes, expected)
  ) {
    return { ok: false, reason: "bad_signature" };
  }
  let payload: WithdrawalTokenPayload;
  try {
    payload = JSON.parse(
      payloadBytes.toString("utf8"),
    ) as WithdrawalTokenPayload;
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (
    payload === null ||
    typeof payload !== "object" ||
    typeof payload.uid !== "string" ||
    payload.uid === "" ||
    typeof payload.exp !== "number" ||
    !Number.isFinite(payload.exp) ||
    typeof payload.jti !== "string" ||
    payload.jti === ""
  ) {
    return { ok: false, reason: "malformed" };
  }
  if (payload.v !== TOKEN_FORMAT_VERSION) {
    return { ok: false, reason: "unknown_version" };
  }
  if (
    payload.purpose !== "marketing_data" &&
    payload.purpose !== "marketing_email"
  ) {
    return { ok: false, reason: "unknown_purpose" };
  }
  if (payload.exp <= nowSec) {
    return { ok: false, reason: "expired" };
  }
  return { ok: true, payload };
}

/**
 * The suppression subject hash: HMAC-SHA-256 (HKDF-derived key) over the
 * normalized email, hex. Stable across deployments; never stored alongside
 * the raw email and never reversible.
 */
export function suppressionSubjectHash(email: string, secret: string): string {
  return createHmac("sha256", derivedKey(SUPPRESSION_HKDF_CONTEXT, secret))
    .update(normalizeEmail(email))
    .digest("hex");
}

/**
 * The runtime `AUTH_SECRET` (already required for the digital surface),
 * read lazily so the module import never captures configuration. Null when
 * unset/blank → every caller fails closed.
 */
export function authSecret(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const raw = env.AUTH_SECRET?.trim();
  return raw ? raw : null;
}

// Unit tests for marketing withdrawal tokens and the suppression subject
// hash (issue #53; ADR-003 §4/§7). Pure crypto — no database, no network.
// The suite pins: HMAC-SHA-256 over the `{v, uid, purpose, exp, jti}`
// payload, HKDF key derivation from AUTH_SECRET with the fixed contexts,
// 30-day expiry, typed rejection reasons, and that the suppression hash is
// stable/irreversible/never sharing a key with the token scheme.
import { createHmac, hkdfSync } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  SUPPRESSION_HKDF_CONTEXT,
  TOKEN_FORMAT_VERSION,
  TOKEN_HKDF_CONTEXT,
  TOKEN_TTL_SECONDS,
  authSecret,
  createWithdrawalToken,
  suppressionSubjectHash,
  verifyWithdrawalToken,
} from "../../src/server/marketing/tokens";

const SECRET = "unit-test-auth-secret-not-a-real-secret-0123456789abcdef";
const NOW = 1_800_000_000; // fixed test clock (UNIX seconds)

describe("withdrawal tokens (ADR-003 §7)", () => {
  it("the TTL is 30 days", () => {
    expect(TOKEN_TTL_SECONDS).toBe(30 * 24 * 60 * 60);
  });

  it("round-trips: mint → verify returns the exact payload", () => {
    const { token, jti, exp } = createWithdrawalToken({
      secret: SECRET,
      userId: "user-abc",
      purpose: "marketing_data",
      nowSec: NOW,
    });
    expect(jti).toBeTruthy();
    expect(exp).toBe(NOW + TOKEN_TTL_SECONDS);
    const verified = verifyWithdrawalToken(token, SECRET, NOW);
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.payload.uid).toBe("user-abc");
      expect(verified.payload.purpose).toBe("marketing_data");
      expect(verified.payload.jti).toBe(jti);
      expect(verified.payload.exp).toBe(NOW + TOKEN_TTL_SECONDS);
      expect(verified.payload.v).toBe(TOKEN_FORMAT_VERSION);
    }
  });

  it("rejects a tampered payload with bad_signature", () => {
    const { token } = createWithdrawalToken({
      secret: SECRET,
      userId: "user-abc",
      purpose: "marketing_data",
      nowSec: NOW,
    });
    const [payload, mac] = token.split(".");
    const forged = Buffer.from(
      JSON.stringify({
        v: TOKEN_FORMAT_VERSION,
        uid: "victim-user",
        purpose: "marketing_data",
        exp: NOW + TOKEN_TTL_SECONDS,
        jti: "forged-jti",
      }),
      "utf8",
    ).toString("base64url");
    const verified = verifyWithdrawalToken(`${forged}.${mac}`, SECRET, NOW);
    expect(verified).toEqual({ ok: false, reason: "bad_signature" });
    expect(token.startsWith(payload ?? "")).toBe(true);
  });

  it("rejects a token signed with a different secret", () => {
    const { token } = createWithdrawalToken({
      secret: SECRET,
      userId: "user-abc",
      purpose: "marketing_data",
      nowSec: NOW,
    });
    expect(
      verifyWithdrawalToken(token, "another-secret-entirely", NOW),
    ).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("rejects expired tokens (exp <= now) and admits exp = now + 1", () => {
    const { token } = createWithdrawalToken({
      secret: SECRET,
      userId: "user-abc",
      purpose: "marketing_data",
      nowSec: NOW,
    });
    // exp = NOW + TTL → verifying NOW + TTL is expired, one second before is fine.
    expect(
      verifyWithdrawalToken(token, SECRET, NOW + TOKEN_TTL_SECONDS),
    ).toEqual({ ok: false, reason: "expired" });
    expect(
      verifyWithdrawalToken(token, SECRET, NOW + TOKEN_TTL_SECONDS - 1).ok,
    ).toBe(true);
  });

  it("rejects unknown payload format versions", () => {
    const { token } = createWithdrawalToken({
      secret: SECRET,
      userId: "user-abc",
      purpose: "marketing_data",
      nowSec: NOW,
    });
    const [payloadPart, macPart] = token.split(".");
    const payloadBytes = Buffer.from(payloadPart ?? "", "base64url");
    const payload = JSON.parse(payloadBytes.toString("utf8")) as {
      v: number;
    };
    payload.v = 99;
    const forgedBytes = Buffer.from(JSON.stringify(payload), "utf8");
    const mac = createHmac(
      "sha256",
      Buffer.from(hkdfSync("sha256", SECRET, "", TOKEN_HKDF_CONTEXT, 32)),
    )
      .update(forgedBytes)
      .digest();
    const forged = `${forgedBytes.toString("base64url")}.${mac.toString("base64url")}`;
    // Correctly signed but an unknown format version → rejected.
    expect(verifyWithdrawalToken(forged, SECRET, NOW)).toEqual({
      ok: false,
      reason: "unknown_version",
    });
  });

  it("rejects malformed tokens without throwing", () => {
    for (const bad of [
      "",
      "not-a-token",
      "a.b.c",
      `${Buffer.from("x").toString("base64url")}.`,
      `.${Buffer.from("y").toString("base64url")}`,
    ]) {
      const result = verifyWithdrawalToken(bad, SECRET, NOW);
      expect(result.ok).toBe(false);
    }
  });

  it("produces distinct jti values (single-use depends on uniqueness)", () => {
    const one = createWithdrawalToken({
      secret: SECRET,
      userId: "u",
      purpose: "marketing_data",
      nowSec: NOW,
    });
    const two = createWithdrawalToken({
      secret: SECRET,
      userId: "u",
      purpose: "marketing_data",
      nowSec: NOW,
    });
    expect(one.jti).not.toBe(two.jti);
    expect(one.token).not.toBe(two.token);
  });

  it("the signing key is HKDF(AUTH_SECRET, toddlebook.marketing.token.v1)", () => {
    // Recompute the scheme independently and confirm a minted token
    // verifies against exactly this key construction (pins the context).
    const { token } = createWithdrawalToken({
      secret: SECRET,
      userId: "u",
      purpose: "marketing_data",
      nowSec: NOW,
    });
    const [payloadPart] = token.split(".");
    const payloadBytes = Buffer.from(payloadPart ?? "", "base64url");
    const expectedMac = createHmac(
      "sha256",
      Buffer.from(hkdfSync("sha256", SECRET, "", TOKEN_HKDF_CONTEXT, 32)),
    )
      .update(payloadBytes)
      .digest();
    const forged = `${payloadPart}.${expectedMac.toString("base64url")}`;
    expect(verifyWithdrawalToken(forged, SECRET, NOW).ok).toBe(true);
    // The suppression context derives a DIFFERENT key: the same bytes
    // signed under it do NOT verify as a token.
    const otherKeyMac = createHmac(
      "sha256",
      Buffer.from(
        hkdfSync("sha256", SECRET, "", SUPPRESSION_HKDF_CONTEXT, 32),
      ),
    )
      .update(payloadBytes)
      .digest();
    expect(
      verifyWithdrawalToken(
        `${payloadPart}.${otherKeyMac.toString("base64url")}`,
        SECRET,
        NOW,
      ),
    ).toEqual({ ok: false, reason: "bad_signature" });
  });
});

describe("suppression subject hash (ADR-003 §4)", () => {
  it("is deterministic for the same email", () => {
    const a = suppressionSubjectHash("Parent@Example.com ", SECRET);
    const b = suppressionSubjectHash("parent@example.com", SECRET);
    expect(a).toBe(b);
  });

  it("is a 64-char hex digest (HMAC-SHA-256), never containing the email", () => {
    const hash = suppressionSubjectHash("parent@example.com", SECRET);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash.includes("parent")).toBe(false);
  });

  it("differs per email and per secret", () => {
    expect(suppressionSubjectHash("a@x.example", SECRET)).not.toBe(
      suppressionSubjectHash("b@x.example", SECRET),
    );
    expect(suppressionSubjectHash("a@x.example", SECRET)).not.toBe(
      suppressionSubjectHash("a@x.example", "other-secret"),
    );
  });

  it("uses the suppression HKDF context, not the token context", () => {
    const email = "parent@example.com";
    const hash = suppressionSubjectHash(email, SECRET);
    const withTokenKey = createHmac(
      "sha256",
      Buffer.from(hkdfSync("sha256", SECRET, "", TOKEN_HKDF_CONTEXT, 32)),
    )
      .update(email)
      .digest("hex");
    const withSuppressionKey = createHmac(
      "sha256",
      Buffer.from(
        hkdfSync("sha256", SECRET, "", SUPPRESSION_HKDF_CONTEXT, 32),
      ),
    )
      .update(email)
      .digest("hex");
    expect(hash).toBe(withSuppressionKey);
    expect(hash).not.toBe(withTokenKey);
  });
});

describe("authSecret", () => {
  it("fails closed on absent/blank AUTH_SECRET", () => {
    expect(authSecret({})).toBeNull();
    expect(authSecret({ AUTH_SECRET: "   " })).toBeNull();
    expect(authSecret({ AUTH_SECRET: "real-secret" })).toBe("real-secret");
  });
});

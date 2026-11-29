/**
 * The login-free withdrawal confirmation view data (SPEC-003 S3, issue #53;
 * ADR-003 §7). GET-only and mutation-free by contract:
 *
 * - While `MARKETING_ENABLED` is absent/false the page is inert: it reports
 *   `active: false` without verifying anything or touching any store
 *   (ADR-003 acceptance condition 2).
 * - When active, the view verifies the token's SIGNATURE and expiry only —
 *   a pure check that never queries a store, never consumes the token
 *   (single use happens on the POST), and never reveals whether the
 *   account exists. `invalid` covers missing, malformed, foreign-signed,
 *   unknown-version and expired tokens alike.
 * - No session is read: withdrawal works without login (FR-16/FR-21).
 */
import { createServerFn } from "@tanstack/react-start";

import { marketingEnabled } from "./flags";
import { authSecret, verifyWithdrawalToken } from "./tokens";

export type WithdrawalPageView =
  { active: false } | { active: true; tokenState: "confirmable" | "invalid" };

export const getWithdrawalPageView = createServerFn({ method: "GET" })
  .validator((d: unknown) => d as { token?: string })
  .handler(async ({ data }): Promise<WithdrawalPageView> => {
    if (!marketingEnabled()) {
      return { active: false };
    }
    const token = typeof data?.token === "string" ? data.token : "";
    const secret = authSecret();
    if (!secret || token === "") {
      return { active: true, tokenState: "invalid" };
    }
    const verified = verifyWithdrawalToken(token, secret);
    return {
      active: true,
      tokenState: verified.ok ? "confirmable" : "invalid",
    };
  });

/**
 * POST /marketing/withdraw — the login-free consent-withdrawal mutation
 * (SPEC-003 S3, issue #53; FR-16/FR-21; ADR-003 acceptance conditions 6–7).
 *
 * Why a REAL nitro handler: this stack serves documents by GET only (the
 * renderer streams SSR bodies), so the state-changing POST is registered in
 * vite.config.ts with `method: "POST"` — exactly the #28 export-handler
 * pattern. The GET document (the confirmation page) is a separate SSR route
 * (src/routes/marketing/withdraw.tsx) and NEVER mutates; this handler never
 * renders the confirmation page. The route is deliberately NOT added to the
 * digital-gate enumeration: withdrawal works without login and is served
 * regardless of digital readiness, gated only by its own flag.
 *
 * Contract (ADR-003 §7, binding):
 * - Uniform outcome: applied, already-applied (token replay), invalid,
 *   expired, reused and unknown-account requests all receive the SAME 200
 *   HTML page — the endpoint cannot reveal whether an account or token
 *   exists. Honest non-outcome statuses: 403 same-origin, 429 rate limit,
 *   503 store failure, 405 method.
 * - `Cache-Control: no-store` + `Referrer-Policy: no-referrer` on every
 *   response (see ./http-responses).
 * - Rate-limited per IP and per token with the existing PostgreSQL limiter
 *   (fail closed). No session, no account-existence leak.
 * - `MARKETING_ENABLED` absent/false → non-committal uniform no-op WITHOUT
 *   any store access (acceptance condition 2; inert before activation).
 * - `/marketing/**` never loads GTM/analytics (condition 7): this handler
 *   imports no render-flag code, and the GET document's gtmEnabled is false
 *   by the route-aware root flag (regression-asserted by the E2E).
 * - No token, email, user id or care datum is ever logged — only the
 *   outcome class below.
 */
import { defineEventHandler } from "nitro/h3";

import { requestOrigin, originIsAllowed } from "../auth/origin";
import { getDatabasePool } from "../db/pool";
import { marketingEnabled } from "../marketing/flags";
import {
  marketingRateLimitedResponse,
  withdrawalMethodNotAllowedResponse,
  withdrawalOriginRejectedResponse,
  withdrawalOutcomeResponse,
  withdrawalStoreFailureResponse,
} from "../marketing/http-responses";
import { authSecret } from "../marketing/tokens";
import {
  applyWithdrawal,
  enforceWithdrawRateLimits,
} from "../marketing/withdrawal";

/** TR-12: request bodies are bounded (the form posts one token value). */
const MAX_BODY_BYTES = 64 * 1024;

/**
 * Client IP for rate limiting — the same trust model as
 * src/server/auth/guard.ts (first X-Forwarded-For entry behind the proxy;
 * unidentifiable clients share one bucket).
 */
export function clientIpFromHeaders(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) {
      return first;
    }
  }
  return "unidentified";
}

/**
 * The request core, factored out of the nitro event so integration tests
 * drive the real statuses/headers/bodies in-process (the export-handler
 * precedent) and the handler wiring is proven by the built-server E2E.
 */
export async function handleWithdrawalRequest(input: {
  method: string;
  headers: Headers;
  ip: string;
  bodyText: string;
  env?: Record<string, string | undefined>;
}): Promise<Response> {
  const env = input.env ?? process.env;
  if (input.method !== "POST") {
    return withdrawalMethodNotAllowedResponse();
  }
  // Inert before activation: uniform no-op, no verification, no store.
  if (!marketingEnabled(env)) {
    return withdrawalOutcomeResponse();
  }
  // Same-origin: browsers cannot forge Origin; cross-site POSTs are
  // rejected with a non-revealing 403 (no account/token oracle either way).
  if (!originIsAllowed(requestOrigin(input.headers), input.headers, env)) {
    return withdrawalOriginRejectedResponse();
  }
  const contentLength = Number(input.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    // Same uniform outcome as any invalid submission — no distinction.
    return withdrawalOutcomeResponse();
  }
  let token = "";
  try {
    token = new URLSearchParams(input.bodyText).get("token") ?? "";
  } catch {
    return withdrawalOutcomeResponse();
  }

  const limited = await enforceWithdrawRateLimits(input.ip, token);
  if (limited) {
    return limited;
  }

  const secret = authSecret(env);
  if (!secret) {
    // Fail closed: no signing secret → nothing can be verified or written.
    return withdrawalStoreFailureResponse();
  }

  const outcome = await applyWithdrawal(getDatabasePool(), {
    token,
    secret,
  });
  if (!outcome.ok && outcome.reason === "store_unavailable") {
    return withdrawalStoreFailureResponse();
  }
  // applied | already_applied | invalid_token | unknown_account → ONE page.
  return withdrawalOutcomeResponse();
}

export default defineEventHandler(async (event) => {
  const method = event.req.method ?? "GET";
  const bodyText = method === "POST" ? await event.req.text() : "";
  return handleWithdrawalRequest({
    method,
    headers: event.req.headers,
    ip: clientIpFromHeaders(event.req.headers),
    bodyText,
  });
});

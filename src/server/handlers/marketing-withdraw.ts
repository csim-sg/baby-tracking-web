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
 * - TR-12 bounded body: the body is NEVER buffered wholesale. The nitro
 *   event hands over the raw request stream and the core reads it with a
 *   hard cumulative byte cap, cancelling the stream mid-read the moment the
 *   cap is exceeded. The bound counts bytes actually received, so chunked,
 *   absent or under-declared Content-Length bodies cannot bypass it (an
 *   unauthenticated public POST cannot force oversized buffering/CPU).
 * - `MARKETING_ENABLED` absent/false → non-committal uniform no-op WITHOUT
 *   any store access OR body read (acceptance condition 2; inert before
 *   activation).
 * - `/marketing/**` never loads GTM/analytics (condition 7): this handler
 *   imports no render-flag code, and the GET document's gtmEnabled is false
 *   by the route-aware root flag (regression-asserted by the E2E).
 * - No token, email, user id or care datum is ever logged — only the
 *   outcome class below.
 */
import { defineEventHandler } from "nitro/h3";

import { requestOrigin, originIsAllowed } from "../auth/origin";
import {
  resolveClientIp,
  trustedProxyHops,
} from "../auth/client-ip";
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
export const MAX_BODY_BYTES = 64 * 1024;

/**
 * Reads a request body stream to text under a HARD cumulative byte cap
 * (TR-12). The cap counts bytes actually received — never the client's
 * Content-Length — so chunked, absent or mismatched lengths are bounded by
 * construction. The accumulating buffer never exceeds `limit` bytes: an
 * oversized chunk is dropped (not pushed) and the stream is cancelled so
 * the transfer stops before further buffering. Oversize is reported as
 * `{ ok: false }`; the caller answers with the uniform outcome page.
 */
export async function readBodyTextWithLimit(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<{ ok: true; text: string } | { ok: false }> {
  if (!body) {
    return { ok: true, text: "" };
  }
  const reader = body.getReader();
  let received = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      received += value.byteLength;
      if (received > limit) {
        await reader.cancel();
        return { ok: false };
      }
      chunks.push(value);
    }
  } catch (error) {
    // A truncated/aborted transfer can never be a valid form body: treat it
    // like oversize — uniform, non-committal, no store access.
    await reader.cancel().catch(() => undefined);
    if (received > 0) {
      return { ok: false };
    }
    throw error;
  }
  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

/**
 * Client IP for rate limiting, resolved through the shared trusted-proxy
 * model (src/server/auth/client-ip.ts — issue #34): with the default
 * `TRUST_PROXY_HOPS=0` the direct peer is the client and
 * `X-Forwarded-For` is ignored, so a spoofed header cannot mint fresh
 * per-IP buckets. `peerAddress` is the server request's own address.
 */
export function clientIpFromHeaders(
  headers: Headers,
  peerAddress?: unknown,
): string {
  return resolveClientIp({
    peerAddress,
    forwardedFor: headers.get("x-forwarded-for"),
    hops: trustedProxyHops(),
  });
}

/**
 * The request core, factored out of the nitro event so integration tests
 * drive the real statuses/headers/body-bounding in-process (the
 * export-handler precedent) and the handler wiring is proven by the
 * built-server E2E. `body` is the RAW request stream — never a pre-read
 * text — so the bounded read below happens only after the method, flag and
 * origin gates, and is capped even when the client lies about its length.
 */
export async function handleWithdrawalRequest(input: {
  method: string;
  headers: Headers;
  ip: string;
  body: ReadableStream<Uint8Array> | null;
  env?: Record<string, string | undefined>;
}): Promise<Response> {
  const env = input.env ?? process.env;
  if (input.method !== "POST") {
    return withdrawalMethodNotAllowedResponse();
  }
  // Inert before activation: uniform no-op, no verification, no store,
  // no body read at all.
  if (!marketingEnabled(env)) {
    return withdrawalOutcomeResponse();
  }
  // Same-origin: browsers cannot forge Origin; cross-site POSTs are
  // rejected with a non-revealing 403 (no account/token oracle either way)
  // — and without reading a byte of the body.
  if (!originIsAllowed(requestOrigin(input.headers), input.headers, env)) {
    return withdrawalOriginRejectedResponse();
  }
  // Cheap pre-read rejection when the DECLARED length already exceeds the
  // bound (a well-behaved oversized client never uploads). This header is
  // advisory only: the streaming cap in readBodyTextWithLimit is the actual
  // control for chunked/absent/under-declared lengths.
  const contentLength = Number(input.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    // Same uniform outcome as any invalid submission — no distinction.
    return withdrawalOutcomeResponse();
  }
  const read = await readBodyTextWithLimit(input.body, MAX_BODY_BYTES);
  if (!read.ok) {
    // Oversized body: same uniform outcome as any invalid submission —
    // no distinction, and nothing further is parsed or stored.
    return withdrawalOutcomeResponse();
  }
  let token = "";
  try {
    token = new URLSearchParams(read.text).get("token") ?? "";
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
  // TR-12: hand over the RAW body stream — the core bounds what it reads
  // (never `await event.req.text()` here, which would buffer an
  // unauthenticated body wholesale before any check).
  return handleWithdrawalRequest({
    method,
    headers: event.req.headers,
    ip: clientIpFromHeaders(
      event.req.headers,
      event.req.context?.clientAddress ?? event.req.ip,
    ),
    body: method === "POST" ? event.req.body : null,
  });
});

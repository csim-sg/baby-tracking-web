// RPC-boundary security middleware (issue #34; TR-12 request-body bound;
// SPEC §Security "Non-GET server functions require a same-origin request";
// ADR-002 §1 control 1).
//
// Registered as a nitro MIDDLEWARE (`middleware: true`, route "/**" —
// vite.config.ts) directly BEHIND the request log (issue #33) and ahead of
// the digital gate, so it runs before the framework's server-function
// handler. The request log stays outermost on purpose: it opens the request
// scope, so every rejection answered here is still inside it and gets its
// `http.request` line (status 403/422, route template `/_serverFn/$id`).
//
// The position ahead of the framework is the point: the framework parses
// the request body (`request.json()` / `formData()`) BEFORE any validator,
// middleware or handler runs, so a bound checked inside a handler only
// rejects after the whole body has been buffered and parsed, and a chunked
// body (no Content-Length) never tripped it at all. Measured on the #24–#29
// build (issue #34 baseline): the handler-level check saw only the declared
// length, after the framework had already parsed the bytes.
//
// For every request under the server-function RPC prefix this middleware:
// - decides same-origin from the server-configured APP_URL allowlist and
//   answers a disallowed/missing origin with the typed 403 envelope — before
//   the framework's own CSRF middleware (which would answer a bare
//   `403 Forbidden` text/plain) and before a byte of the body is read. The
//   per-handler `guardMutation()` remains as defense in depth; the framework
//   default stays as a second layer.
// - bounds the body at read time: a declared Content-Length over the cap is
//   rejected without reading; otherwise the raw stream is read under a hard
//   cumulative cap, an overflow is rejected, and a body within the cap is
//   handed to the framework from the bounded buffer. The cap counts bytes
//   received, so chunked, absent or under-declared lengths cannot bypass it.
//
// Every other path — `/`, the free sheet, documents, the health endpoints,
// the webhook (which owns its own raw-body bound) — returns `undefined`
// immediately and nothing is computed (FR-02: the free product never touches
// this module's decisions).
import { defineEventHandler } from "nitro/h3";

import {
  allowedOrigins,
  originInAllowlist,
  requestOrigin,
} from "../auth/origin";
import {
  declaredContentLength,
  MAX_BODY_BYTES,
  readBodyWithLimit,
  requestWithBufferedBody,
} from "../body-limit";
import {
  envelopeResponse,
  forbiddenError,
  payloadTooLargeResponse,
} from "../envelope";

/** The server-function RPC mount (the framework's default base). */
export const RPC_PREFIX = "/_serverFn/";

/** Methods that can carry a request body to a server function. */
const BODY_METHODS = new Set(["POST", "PUT", "PATCH"]);

/** True for the RPC namespace only. */
export function isRpcPath(pathname: string): boolean {
  return pathname.startsWith(RPC_PREFIX);
}

export type RpcBoundaryDecision =
  | { kind: "reject"; response: Response }
  | { kind: "pass"; bytes: Uint8Array<ArrayBuffer> | null };

/**
 * The boundary decision for one RPC request (factored out of the nitro
 * event so unit tests drive the real decisions in-process; the wiring is
 * proven on the production build by scripts/e2e/security.mjs).
 *
 * Origin is enforced whenever the APP_URL allowlist exists. Without a valid
 * APP_URL (a digital-disabled deployment, where `/` and its render-flag
 * server function must keep working — FR-01/FR-02) the origin decision is
 * left to the framework's default CSRF middleware exactly as before, while
 * the body bound still applies.
 */
export async function secureRpcRequest(input: {
  method: string;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null | undefined;
  allowedOrigins: string[];
  maxBodyBytes?: number;
}): Promise<RpcBoundaryDecision> {
  const { headers } = input;
  const maxBodyBytes = input.maxBodyBytes ?? MAX_BODY_BYTES;

  if (input.allowedOrigins.length > 0) {
    // The SAME precedence as the framework's default CSRF check, step for
    // step, so this boundary and the layer behind it never disagree about
    // a request: a browser's `Sec-Fetch-Site` cannot be set from a page and,
    // when present, decides alone (`same-origin` only — compared exactly, as
    // the framework does; a user agent or extension that strips `Referer`
    // still sends it). Without it, the `Origin` (or the `Referer` origin)
    // must be in the APP_URL allowlist; missing means rejected. The one
    // deliberate difference: the allowlist is the CONFIGURED origin, not
    // the request's own `Host`-derived origin (ADR-002 §1 control 1).
    const secFetchSite = headers.get("sec-fetch-site");
    const allowed =
      secFetchSite !== null
        ? secFetchSite === "same-origin"
        : originInAllowlist(requestOrigin(headers), input.allowedOrigins);
    if (!allowed) {
      return {
        kind: "reject",
        response: envelopeResponse(
          forbiddenError("Request origin is not allowed."),
        ),
      };
    }
  }

  if (!BODY_METHODS.has(input.method.toUpperCase())) {
    return { kind: "pass", bytes: null };
  }

  // 1. A declared length over the cap is rejected without reading a byte.
  if (declaredContentLength(headers) > maxBodyBytes) {
    return { kind: "reject", response: payloadTooLargeResponse() };
  }
  // 2. The actual control: read the raw stream under a hard cumulative cap.
  const read = await readBodyWithLimit(input.body, maxBodyBytes);
  if (!read.ok) {
    return { kind: "reject", response: payloadTooLargeResponse() };
  }
  return { kind: "pass", bytes: read.bytes };
}

export default defineEventHandler(async (event) => {
  if (!isRpcPath(event.url.pathname)) {
    // Free surfaces, documents, health, webhook: untouched.
    return undefined;
  }
  const decision = await secureRpcRequest({
    method: event.req.method ?? "GET",
    headers: event.req.headers,
    body: event.req.body,
    allowedOrigins: allowedOrigins(),
  });
  if (decision.kind === "reject") {
    return decision.response;
  }
  if (decision.bytes !== null) {
    // The framework now reads the bounded buffer, never the network stream.
    // `H3Event.req` is a plain writable field at runtime (the class declares
    // it `readonly` only in the type), the documented way to hand a wrapped
    // request downstream.
    (event as { req: typeof event.req }).req = requestWithBufferedBody(
      event.req,
      decision.bytes,
    );
  }
  return undefined;
});

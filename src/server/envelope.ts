/**
 * The SPEC-002 server-function error envelope (issue #24; SPEC §API and
 * Interface Changes → Contracts). All server functions return
 * `{ ok: true, data }` or `{ ok: false, error }`; the error codes map to
 * HTTP statuses exactly as the SPEC table defines. Guards that must deliver
 * a raw HTTP status (fail-closed 503/404, 403 origin rejection, 429 rate
 * limiting) throw the equivalent envelope as a `Response` from the
 * server-function boundary.
 *
 * Issue #34 makes this module the ONE typed source of truth for that
 * contract: every server function imports these types and builders (no
 * module keeps a private copy of the code list), `ENVELOPE_ERROR_STATUS`
 * is the explicit code→status table the SPEC prose describes, and
 * `envelopeResponse` builds the thrown `Response` from the same envelope
 * shape a handler returns — so a failure delivered either way carries the
 * same JSON body.
 *
 * Wire contract (measured on the production build; see
 * scripts/e2e/security.mjs): a handler that RETURNS an envelope error
 * answers HTTP 200 with the serialized envelope (the client decodes
 * `error.code`); a guard that THROWS the envelope `Response` carries the
 * code's HTTP status.
 */

export type EnvelopeErrorCode =
  | "UNAUTHENTICATED" // 401
  | "FORBIDDEN" // 403
  | "PAYMENT_REQUIRED" // 402
  | "NOT_FOUND" // 404 — always used for cross-owner/foreign IDs
  | "CONFLICT" // 409
  | "VALIDATION" // 422
  | "LIMIT" // 422 (e.g. the 10-child cap)
  | "RATE_LIMITED" // 429 (issue #24 AC extension, recorded)
  | "DEPENDENCY_UNAVAILABLE" // 503
  | "INTERNAL"; // 500

export type EnvelopeError = {
  code: EnvelopeErrorCode;
  message: string;
  fields?: Record<string, string>;
};

export type Envelope<T> =
  { ok: true; data: T } | { ok: false; error: EnvelopeError };

/** The error side of an envelope (what `envelopeResponse` delivers). */
export type ErrorEnvelope = Extract<Envelope<never>, { ok: false }>;

/**
 * SPEC §Contracts "Codes map to HTTP status". `RATE_LIMITED` → 429 is the
 * recorded #24 extension (the Error Handling table requires 429 for a
 * tripped limit); `LIMIT` shares VALIDATION's 422.
 */
export const ENVELOPE_ERROR_STATUS = {
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  PAYMENT_REQUIRED: 402,
  NOT_FOUND: 404,
  CONFLICT: 409,
  VALIDATION: 422,
  LIMIT: 422,
  RATE_LIMITED: 429,
  DEPENDENCY_UNAVAILABLE: 503,
  INTERNAL: 500,
} as const satisfies Record<EnvelopeErrorCode, number>;

/** The HTTP status the SPEC table assigns to an envelope code. */
export function httpStatusFor(code: EnvelopeErrorCode): number {
  return ENVELOPE_ERROR_STATUS[code];
}

export function envelopeError(error: EnvelopeError): ErrorEnvelope {
  return { ok: false, error };
}

export function validationError(
  fields: Record<string, string>,
  message = "Please check the form.",
): ErrorEnvelope {
  return { ok: false, error: { code: "VALIDATION", message, fields } };
}

export function notFoundError(message = "Not found"): ErrorEnvelope {
  return { ok: false, error: { code: "NOT_FOUND", message } };
}

export function limitError(message: string): ErrorEnvelope {
  return { ok: false, error: { code: "LIMIT", message } };
}

/**
 * CONFLICT 409 (SPEC §Contracts): reused `client_key` with different
 * content, a stale `updated_at` edit, or a duplicate create. `fields` may
 * carry structured conflict detail — e.g. a duplicate log create returns
 * the EXISTING log id under `existingLogId` so the UI can open it.
 */
export function conflictError(
  message: string,
  fields?: Record<string, string>,
): ErrorEnvelope {
  return {
    ok: false,
    error: { code: "CONFLICT", message, ...(fields ? { fields } : {}) },
  };
}

export function unauthenticatedError(
  message = "Sign in to continue.",
): ErrorEnvelope {
  return { ok: false, error: { code: "UNAUTHENTICATED", message } };
}

/** FORBIDDEN 403 — e.g. a locked/non-paying account after access ends. */
export function forbiddenError(
  message = "This action is not allowed.",
): ErrorEnvelope {
  return { ok: false, error: { code: "FORBIDDEN", message } };
}

/** PAYMENT_REQUIRED 402 — cloud care access without a subscription. */
export function paymentRequiredError(message: string): ErrorEnvelope {
  return { ok: false, error: { code: "PAYMENT_REQUIRED", message } };
}

/** RATE_LIMITED 429 — a tripped limit; never a lockout needing support. */
export function rateLimitedError(message: string): ErrorEnvelope {
  return { ok: false, error: { code: "RATE_LIMITED", message } };
}

/**
 * DEPENDENCY_UNAVAILABLE 503 — PostgreSQL (or another backing dependency)
 * could not serve the request. The message never names the dependency,
 * host, statement or parameter (SPEC §Observability: no request data in
 * errors).
 */
export function dependencyUnavailableError(
  message = "That service is temporarily unavailable. Try again shortly.",
): ErrorEnvelope {
  return { ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", message } };
}

export function internalError(
  message = "Something went wrong. Try again.",
): ErrorEnvelope {
  return { ok: false, error: { code: "INTERNAL", message } };
}

/**
 * Headers of every envelope `Response` a guard throws. `no-store` so no
 * cache retains a failure body; the TR-14 set because these are digital
 * responses served outside the static route rules' reach when a proxy or
 * client bypasses them.
 */
export const ENVELOPE_RESPONSE_HEADERS: Record<string, string> = {
  "content-type": "application/json",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "DENY",
};

/**
 * Builds the `Response` a guard throws for an envelope error, with the
 * SPEC status of `error.code`. Extra headers (e.g. `retry-after`) are
 * merged in.
 */
export function envelopeResponse(
  error: ErrorEnvelope,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(error), {
    status: httpStatusFor(error.error.code),
    headers: { ...ENVELOPE_RESPONSE_HEADERS, ...extraHeaders },
  });
}

/**
 * TR-12: the typed 422 for a request body over the bound. ONE definition
 * for both places that enforce it — the RPC boundary
 * (handlers/security-middleware.ts) and the handler-level defense in depth
 * (auth/guard.ts) — so a rejection carries the same body and headers either
 * way. It never echoes request data.
 */
export function payloadTooLargeResponse(): Response {
  return envelopeResponse(
    envelopeError({ code: "VALIDATION", message: "Request body too large." }),
  );
}

/**
 * TR-12: the typed 422 for an RPC document (a request body, or a GET's
 * `payload` query parameter) that is not a JSON object. Answered at the RPC
 * boundary (handlers/security-middleware.ts) BEFORE the framework parses
 * it: left to parse it itself, the framework answers its generic 500 and
 * reports the parser's raw error on stderr. Never echoes request data.
 */
export function invalidPayloadResponse(): Response {
  return envelopeResponse(
    envelopeError({
      code: "VALIDATION",
      message: "Request payload must be a JSON object.",
    }),
  );
}

/**
 * The typed 422 for a request body whose stream failed before it arrived in
 * full — a client that goes away mid-request. Answered at the RPC boundary
 * instead of letting the stream's rejection escape to the framework, which
 * reports it raw on stderr and as a 500. The client that receives it is
 * usually already gone; the status is what the request is logged as.
 */
export function unreadableBodyResponse(): Response {
  return envelopeResponse(
    envelopeError({
      code: "VALIDATION",
      message: "Request body could not be read.",
    }),
  );
}

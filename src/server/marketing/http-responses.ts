/**
 * HTTP response shapes for the marketing surfaces (SPEC-003 S3, issue #53;
 * ADR-003 §7). Shared so the login-free withdrawal endpoint stays uniform
 * by construction:
 * - `Cache-Control: no-store` and `Referrer-Policy: no-referrer` on EVERY
 *   response (the token arrives in a query/form value that no cache or
 *   referrer may retain).
 * - One identical 200 HTML page for applied, already-applied, invalid,
 *   expired, reused and unknown-account outcomes — the response never
 *   distinguishes them, so it cannot reveal whether an account or token is
 *   real (uniform outcome, FR-16/FR-21).
 * - Non-outcome statuses stay honest and equally non-revealing: 403 origin,
 *   429 rate-limited (per-IP/per-token budgets), 503 store failure,
 *   405 method.
 * - No token, email, user id or care datum appears in any body.
 */

const MARKETING_HTML_BASE_HEADERS: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};

/**
 * The uniform withdrawal outcome page. The wording is deliberately generic:
 * it does not say whether the link was valid, was already used, or whether
 * the account exists.
 */
const WITHDRAWAL_OUTCOME_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Request received — Toddlebook</title></head>
<body>
<h1>Request received</h1>
<p>If the link was valid, marketing data use for that account has been withdrawn. The link can be used only once.</p>
<p><a href="/">Back to Toddlebook</a></p>
</body>
</html>`;

export function withdrawalOutcomeResponse(): Response {
  return new Response(WITHDRAWAL_OUTCOME_HTML, {
    status: 200,
    headers: MARKETING_HTML_BASE_HEADERS,
  });
}

export function withdrawalStoreFailureResponse(): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Try again later — Toddlebook</title></head><body><p>This request could not be processed right now. Try again later.</p></body></html>`,
    { status: 503, headers: MARKETING_HTML_BASE_HEADERS },
  );
}

export function withdrawalOriginRejectedResponse(): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Request rejected — Toddlebook</title></head><body><p>This request was rejected.</p></body></html>`,
    { status: 403, headers: MARKETING_HTML_BASE_HEADERS },
  );
}

export function withdrawalMethodNotAllowedResponse(): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Method not allowed — Toddlebook</title></head><body><p>Use the confirmation page to withdraw consent.</p></body></html>`,
    { status: 405, headers: MARKETING_HTML_BASE_HEADERS },
  );
}

/** 429 budget response shared by the grant and withdraw actions. */
export function marketingRateLimitedResponse(
  retryAfterSeconds: number,
): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Too many attempts — Toddlebook</title></head><body><p>Too many attempts. Try again later.</p></body></html>`,
    {
      status: 429,
      headers: {
        ...MARKETING_HTML_BASE_HEADERS,
        "retry-after": String(Math.max(1, retryAfterSeconds)),
      },
    },
  );
}

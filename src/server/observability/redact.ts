/**
 * Log-value sanitization (issue #33; FR-38; SPEC-002 §Observability "Logs").
 *
 * Defence in depth — the LAST of the layers. Before it, by construction,
 * `logEvent` (./logger.ts) accepts only the typed, allow-listed fields of
 * the event catalog (./events.ts), and each field is validated against its
 * declared shape at emit time (enum member, Stripe event-id shape, route
 * template from the closed set, …): only a string, an integer or a boolean
 * is ever written, anything else becomes the `[invalid]` marker. This
 * module is the backstop for the strings that do get through, so none can
 * carry a credential or a personal datum even when a caller passes the
 * wrong thing:
 *
 * - strings lose control characters (CR/LF cannot split or forge a log
 *   line), then URLs (with or without embedded credentials — a database URL
 *   never appears), email addresses, credential assignments (`password=…`,
 *   `token: …`), bearer tokens, JWTs and vendor key prefixes are replaced by
 *   fixed markers;
 * - surviving strings are capped.
 *
 * Pure module: imports nothing. Erasable TypeScript only — it is on the
 * import path of `scripts/migrate.mjs` under Node's type stripping.
 */

/** Longest string ever written to a log record. */
export const MAX_LOG_STRING_LENGTH = 160;

/** The scalar types a log record may carry. */
export type LogScalar = string | number | boolean;

const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F-\u009F]/g;
const URL_LIKE = /\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>"'`]+/g;
/** Any `local@domain.tld` — including single-label domains such as `a@b.co`. */
const EMAIL_LIKE =
  /[^\s<>@,;:"'()[\]{}/\\]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const CREDENTIAL_ASSIGNMENT =
  /\b(password|passwd|pwd|secret|token|api[_-]?key|authorization|cookie)\s*[:=]\s*[^\s,;]+/gi;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const VENDOR_KEY =
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{4,}|\bwhsec_[A-Za-z0-9]{4,}|\bgh[pousr]_[A-Za-z0-9]{10,}|\bAKIA[0-9A-Z]{12,}\b/g;
const JWT = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g;

/**
 * Scrubs one string. Order matters: control characters go first so a split
 * credential (`pass\nword=`) is rejoined and still matched; URLs go before
 * the email/credential rules so `postgres://user:pass@host/db` collapses to
 * one marker instead of leaking fragments; bearer tokens go before the
 * credential-assignment rule so `Authorization: Bearer <token>` loses the
 * token, not just the word "Bearer".
 */
export function redactString(value: string): string {
  return (
    value
      .replace(CONTROL_CHARACTERS, "")
      .replace(URL_LIKE, "[redacted-url]")
      .replace(EMAIL_LIKE, "[redacted-email]")
      .replace(BEARER, "Bearer [redacted]")
      .replace(VENDOR_KEY, "[redacted-key]")
      .replace(JWT, "[redacted-token]")
      // Last: an assignment rule run earlier would eat the word "Bearer" of
      // `Authorization: Bearer <token>` and leave the token itself bare.
      .replace(CREDENTIAL_ASSIGNMENT, "$1=[redacted]")
      .slice(0, MAX_LOG_STRING_LENGTH)
  );
}

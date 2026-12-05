/**
 * Application-boundary email normalization and URL/return-path rules
 * (issue #24; FR-05; ADR-002 §1 control 4; spike F9).
 *
 * Better Auth lowercases emails on storage but REJECTS space-padded input
 * with 400 INVALID_EMAIL (spike C04/F9), so FR-05's "trimmed" must be
 * applied here, before every auth API call.
 */

/**
 * Trims surrounding whitespace and lowercases the email. This is the ONLY
 * normalization FR-05 asks for — the local part is not otherwise rewritten.
 */
export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

/** Minimal RFC-ish shape check applied before calling the auth API. */
export function looksLikeEmail(raw: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw);
}

/**
 * The fixed base of the parser-authoritative check below. Only its ORIGIN
 * matters: a same-origin relative path can never resolve elsewhere against
 * it, and `.invalid` can never be a real host.
 */
const RETURN_PATH_BASE = "http://return-path.invalid";

/**
 * Local-path allowlist for sign-in/verification return targets (ADR-002 §1
 * control 1; SPEC "Return paths … are allowlisted to local paths"; issue
 * #34 open-redirect hardening). Only a relative path starting with a single
 * slash passes — no scheme, no protocol-relative `//`, no backslash tricks.
 *
 * Issue #34 closed a real bypass here: the URL parser strips TAB, CR and LF
 * BEFORE parsing, so `/<TAB>/evil.example` passed a CR/LF-only check and
 * then resolved to `//evil.example` — an off-origin navigation after a
 * successful sign-in. The rules are now:
 * - no ASCII control character (C0 or DEL) or space anywhere;
 * - no backslash anywhere (a path separator for http(s) URLs);
 * - and, parser-authoritatively, the value resolved exactly as the
 *   navigation sink will resolve it must stay on the base origin.
 */
export function isLocalReturnPath(raw: unknown): boolean {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 512) {
    return false;
  }
  // Exactly one leading slash: `//host` is scheme-relative and `/\host` is
  // the same thing to a browser.
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.startsWith("/\\")) {
    return false;
  }
  // A legitimate return path never carries a control character or a space.
  if (/[\u0000-\u0020\u007f]/.test(raw)) {
    return false;
  }
  if (raw.includes("\\")) {
    return false;
  }
  // A value that IS an absolute URL, or carries a scheme, is never a path
  // (`/x?next=https://…` is a harmless query value only when it stays a
  // path; anything containing `://` is rejected outright).
  if (raw.includes("://") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
    return false;
  }
  try {
    return new URL(raw, RETURN_PATH_BASE).origin === RETURN_PATH_BASE;
  } catch {
    return false;
  }
}

/** The validated return path for a digital surface, or its default. */
export function safeReturnPath(
  raw: string | undefined,
  fallback: string,
): string {
  return raw !== undefined && isLocalReturnPath(raw) ? raw : fallback;
}

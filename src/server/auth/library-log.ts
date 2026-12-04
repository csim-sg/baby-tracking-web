/**
 * Better Auth's own log calls, folded into the structured log (issue #33;
 * AC-16; FR-38).
 *
 * Left to itself the library prints every warn/error through
 * `console.warn` / `console.error`: a human-readable line, with the raw
 * arguments attached. In this configuration that is reached on every failed
 * sign-in ("User not found" / "Invalid password" — which says whether the
 * account exists) and whenever a verification or reset mail cannot be sent
 * ("Failed to run background task:" followed by the mailer's error — and a
 * rejected SMTP response quotes the recipient address). All of it would
 * bypass the structured logger: no JSON, no request id, no redaction.
 *
 * The library's `logger.log` option receives `(level, message, ...args)`.
 * Only the level and a code read off the MESSAGE survive; the text and every
 * argument are dropped. The texts below are fixed strings of Better Auth
 * 1.7.28 — if a later version words something differently the call degrades
 * to `other`, which is silent about the cause but never leaks.
 *
 * Server-only leaf module (no library import), unit-testable without a
 * request context. Not an `auth-failure` concern: that file classifies what
 * the CLIENT is told; this one bounds what the LIBRARY would write.
 */

import { type LibraryLogCode, type LogLevel } from "../observability/events";
import { logEvent } from "../observability/logger";

/**
 * The library's texts for a refused credential sign-in. All of them map to
 * ONE code, for the same reason `invalid_credentials` covers both cases.
 */
const SIGN_IN_REJECTIONS: ReadonlySet<string> = new Set([
  "User not found",
  "Password not found",
  "Invalid password",
  "Username or password not found",
  "Credential account not found",
]);

/**
 * The library's texts for a verification or reset mail it could not send.
 * In this configuration these are the only background tasks and the only
 * after-commit hooks the library runs on the app's behalf.
 */
const MAIL_FAILURES: ReadonlySet<string> = new Set([
  "Failed to run background task:",
  "Failed to send the sign-up verification email",
  "Failed to run an after-commit hook for work that could not roll back",
]);

/** Reduces one library message to a code. Never returns the message. */
export function libraryLogCode(message: string): LibraryLogCode {
  // The library prefixes its boot-time configuration notices (a short or
  // low-entropy secret, a missing base URL, …) with "[better-auth]".
  if (message.startsWith("[better-auth]")) {
    return "config_warning";
  }
  if (SIGN_IN_REJECTIONS.has(message)) {
    return "sign_in_rejected";
  }
  if (MAIL_FAILURES.has(message)) {
    return "mail_send_failed";
  }
  return "other";
}

/**
 * The `logger.log` option of the runtime auth instance. `level` is the
 * library's own level (`debug` | `info` | `success` | `warn` | `error`),
 * which also becomes the record's level; anything the logger does not have
 * is written as `info`. `args` is deliberately not a parameter: an argument
 * list would be a temptation to look at it.
 */
export function forwardLibraryLog(level: string, message: string): void {
  const forwarded: LogLevel =
    level === "error" ? "error" : level === "warn" ? "warn" : "info";
  logEvent(
    "auth.library_log",
    { code: libraryLogCode(message) },
    {
      level: forwarded,
    },
  );
}

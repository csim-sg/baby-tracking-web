/**
 * The non-disclosing classification of a failed Better Auth credential
 * check (issue #24 response mapping; issue #33 log reason codes; FR-05;
 * SPEC §Observability "Logs": "Failed-auth logs contain a reason code, not
 * the submitted password or whether the email exists").
 *
 * ONE classification serves both consumers — the error envelope the client
 * receives and the reason code the structured log records — so the log can
 * never state more than the response already does:
 *
 * - `invalid_credentials` — the library's `UNAUTHORIZED` /
 *   `INVALID_EMAIL_OR_PASSWORD`, returned for an unknown email AND for a
 *   wrong password alike. Neither the envelope nor the log distinguishes
 *   them.
 * - `email_not_verified` — `FORBIDDEN` / `EMAIL_NOT_VERIFIED` (the response
 *   already tells the client to verify).
 * - `error` — anything else (dependency failure, unexpected shape): the
 *   generic envelope, and a reason code that carries no detail.
 *
 * Server-only leaf module (no library import): it lives apart from fns.ts
 * so every runtime export of fns.ts remains a `createServerFn` (the
 * TanStack Start client transform stubs exactly those), and so the mapping
 * is unit-testable without a request context.
 */

export type AuthFailureClass =
  "invalid_credentials" | "email_not_verified" | "error";

/**
 * Classifies a Better Auth APIError by its `status` NAME (the library's
 * stable symbolic status, e.g. `"INVALID_EMAIL_OR_PASSWORD"`). A numeric or
 * missing status is `error`.
 */
export function classifyAuthFailure(
  statusName: string | undefined,
): AuthFailureClass {
  switch (statusName) {
    case "UNAUTHORIZED":
    case "INVALID_EMAIL_OR_PASSWORD":
      return "invalid_credentials";
    case "FORBIDDEN":
    case "EMAIL_NOT_VERIFIED":
      return "email_not_verified";
    default:
      return "error";
  }
}

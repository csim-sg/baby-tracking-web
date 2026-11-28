/**
 * The FR-08 password-change credential write + full session revocation as
 * ONE database transaction (issue #24, review loop 1 P1; ADR-002 §1
 * control 3; FR-07/FR-08).
 *
 * Server-only module: it is imported by the auth server functions (fns.ts)
 * and drives no client code. It lives apart from fns.ts so every runtime
 * export of fns.ts remains a `createServerFn` (the TanStack Start client
 * transform stubs exactly those; a plain export there leaks the server
 * import chain into the browser bundle).
 */

import { runWithTransaction } from "@better-auth/core/context";
import { getAuthInstance } from "./instance";

/** Set-Cookie values returned by a `returnHeaders: true` library call. */
function setCookiesFromOutcome(outcome: unknown): string[] {
  if (outcome instanceof Response) {
    return outcome.headers.getSetCookie();
  }
  const headers = (outcome as { headers?: Headers }).headers;
  return headers instanceof Headers ? headers.getSetCookie() : [];
}

/**
 * The FR-08 password-change pairing as ONE adapter transaction: the
 * credential write and the forced sign-out commit together or not at all
 * (review loop 1 P1 — two separate writes let a committed password change
 * survive a failed revocation, leaving stolen sessions valid).
 *
 * ADR-002 §1 control 3 order, mutation first: `changePassword` verifies the
 * current password and writes the new hash while its session row still
 * exists (a delete-first order breaks session authentication inside the
 * transaction), then `revokeSessions` signs the caller out of EVERY device.
 * `revokeOtherSessions: false` keeps the library from creating a fresh
 * session for the caller — FR-08 requires full sign-out and
 * re-authentication. The revocation response's cookie-clearing Set-Cookie
 * values (`Max-Age=0` on `session_token` / `session_data` /
 * `dont_remember`) are captured INSIDE the transaction and returned; the
 * caller applies them only after the transaction has committed, so a
 * rolled-back flow never clears the caller's cookies.
 *
 * Atomicity needs no duplication of auth internals: every library write
 * resolves its adapter through `@better-auth/core/context`
 * (`runWithTransaction` publishes the transaction via AsyncLocalStorage;
 * the library's own nested transactions join it), so both API calls run on
 * the one transaction. Failure at any point rolls the whole thing back —
 * the old password and every session stay valid and the error propagates.
 *
 * Exported so the integration tests drive this exact production pairing
 * instead of a copy of it.
 */
export async function changePasswordAndRevokeAll(
  currentPassword: string,
  newPassword: string,
  headers: Headers,
): Promise<{ clearingSetCookies: string[] }> {
  const auth = getAuthInstance();
  const { adapter } = await auth.$context;
  const clearingSetCookies: string[] = [];
  await runWithTransaction(adapter, async () => {
    await auth.api.changePassword({
      body: { currentPassword, newPassword, revokeOtherSessions: false },
      headers,
      returnHeaders: true,
    });
    const revoked = await auth.api.revokeSessions({
      headers,
      returnHeaders: true,
    });
    clearingSetCookies.push(...setCookiesFromOutcome(revoked));
  });
  return { clearingSetCookies };
}

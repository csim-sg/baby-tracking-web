/**
 * Request-scoped "this sign-up created a user" mark (issue #63).
 *
 * Duplicate emails return the same generic success as a new account and
 * must not write consent for an existing owner. The auth library's
 * user-create hook fires only for a new row; the sign-up handler reads
 * the id back from this store and ignores every other outcome.
 *
 * The store lives on globalThis. Vite can evaluate this file twice (the
 * auth instance and the server function), and a per-copy AsyncLocalStorage
 * would drop the id on the floor.
 */
import { AsyncLocalStorage } from "node:async_hooks";

type SignupAnalyticsContext = {
  optedIn: boolean;
  createdUserId: string | null;
};

type GlobalWithSignupAnalytics = typeof globalThis & {
  /** Process-wide sign-up mark, shared by every copy of this module. */
  __toddlebook_signup_analytics__?: AsyncLocalStorage<SignupAnalyticsContext>;
};

function signupAnalytics(): AsyncLocalStorage<SignupAnalyticsContext> {
  const store = globalThis as GlobalWithSignupAnalytics;
  const existing = store.__toddlebook_signup_analytics__;
  if (existing) {
    return existing;
  }
  const created = new AsyncLocalStorage<SignupAnalyticsContext>();
  store.__toddlebook_signup_analytics__ = created;
  return created;
}

const MAX_USER_ID_LENGTH = 256;

export function runSignupAnalyticsContext<T>(
  optedIn: boolean,
  fn: () => Promise<T>,
): Promise<T> {
  return signupAnalytics().run({ optedIn, createdUserId: null }, fn);
}

/** Called from the auth user-create hook. No-op outside an opt-in sign-up. */
export function noteAnalyticsSignupUser(userId: string): void {
  const ctx = signupAnalytics().getStore();
  if (!ctx?.optedIn) {
    return;
  }
  if (userId.length === 0 || userId.length > MAX_USER_ID_LENGTH) {
    return;
  }
  ctx.createdUserId = userId;
}

export function signupAnalyticsCreatedUserId(): string | null {
  return signupAnalytics().getStore()?.createdUserId ?? null;
}

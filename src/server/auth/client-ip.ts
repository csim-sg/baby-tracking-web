/**
 * Trusted-proxy client-IP resolution for the rate limiter (issue #34;
 * SPEC §Security "Behind a proxy, forwarded client IPs are trusted only
 * from the configured proxy; self-host documentation states the
 * requirement"; ADR-002 §1 control 2).
 *
 * Why this module exists: before #34 the per-IP budget keyed on the FIRST
 * `X-Forwarded-For` entry unconditionally. A reverse proxy APPENDS the
 * client address it sees (Traefik, nginx, Caddy all do), so a client that
 * sends its own `X-Forwarded-For: <random>` controls position 1 and gets a
 * fresh per-IP bucket on every request — the per-IP limit was bypassable
 * by one spoofed header. Counting from the RIGHT fixes that: the entry the
 * nearest trusted proxy appended is the client address, and anything a
 * client wrote sits further left and is ignored.
 *
 * Trust model — `TRUST_PROXY_HOPS` (non-negative integer, default 0):
 * - `0` (unset/invalid): NO forwarded address is trusted. The direct peer
 *   is the client. This is the secure default for a directly exposed
 *   instance (the local Compose file) and for an unknown topology.
 * - `N ≥ 1`: exactly N trusted proxy hops sit in front of the app (the
 *   production Traefik overlay sets 1). The client address is the N-th
 *   entry from the right of `X-Forwarded-For`; when the header carries
 *   fewer entries (a client reaching the app directly), the peer address
 *   is used instead.
 *
 * The module is pure (no request object, no framework import) so the trust
 * decision is unit-testable; `clientIpForRateLimit` in ./guard.ts feeds it
 * the live request.
 */

/** The operator-facing variable (runtime environment; never a secret). */
export const TRUST_PROXY_HOPS_VARIABLE = "TRUST_PROXY_HOPS";

/** Shared bucket for requests whose client address cannot be determined. */
export const UNIDENTIFIED_CLIENT = "unidentified";

/**
 * Parses `TRUST_PROXY_HOPS`. Anything but a non-negative integer (within a
 * sane bound) resolves to 0 — an invalid value never widens trust.
 */
export function trustedProxyHops(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env[TRUST_PROXY_HOPS_VARIABLE]?.trim();
  if (raw === undefined || raw === "") {
    return 0;
  }
  if (!/^\d{1,2}$/.test(raw)) {
    return 0;
  }
  const hops = Number(raw);
  // More than a handful of hops is a misconfiguration, not a topology.
  return hops <= 8 ? hops : 0;
}

/**
 * Normalizes an address for use as a rate-limit key: trims, maps the
 * IPv4-mapped form (`::ffff:203.0.113.7`) to plain IPv4 so the same client
 * cannot hold two buckets, and strips IPv6 brackets. Null for anything
 * that is not a non-empty string.
 */
export function normalizeClientAddress(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  let value = raw.trim();
  if (value === "") {
    return null;
  }
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value);
  if (mapped) {
    return mapped[1]!;
  }
  if (value.startsWith("[") && value.includes("]")) {
    value = value.slice(1, value.indexOf("]"));
  }
  return value;
}

/**
 * Resolves the client address for a request. `forwardedFor` is the raw
 * `X-Forwarded-For` header (or null); `peerAddress` is the direct peer.
 * With `hops` 0 the forwarded header is ignored entirely.
 */
export function resolveClientIp(input: {
  peerAddress: unknown;
  forwardedFor: string | null | undefined;
  hops: number;
}): string {
  const peer = normalizeClientAddress(input.peerAddress);
  if (input.hops < 1 || !input.forwardedFor) {
    return peer ?? UNIDENTIFIED_CLIENT;
  }
  const entries = input.forwardedFor
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  if (entries.length < input.hops) {
    // Fewer entries than trusted hops: the request did not pass through
    // the expected chain — fall back to the peer, never to a client value.
    return peer ?? UNIDENTIFIED_CLIENT;
  }
  const candidate = normalizeClientAddress(entries[entries.length - input.hops]);
  return candidate ?? peer ?? UNIDENTIFIED_CLIENT;
}

// Security regression tests for the trusted-proxy client-IP resolver
// (issue #34; SPEC §Security "Behind a proxy, forwarded client IPs are
// trusted only from the configured proxy"; ADR-002 §1 control 2 — the
// per-IP rate-limit budgets).
//
// Before #34 the per-IP budget keyed on the FIRST `X-Forwarded-For` entry
// unconditionally; a reverse proxy APPENDS the address it sees, so a client
// sending its own value controlled position 1 and held a fresh bucket per
// request. These tests pin the right-counting model and its fail-closed
// defaults.
import { describe, expect, it } from "vitest";

import {
  normalizeClientAddress,
  resolveClientIp,
  TRUST_PROXY_HOPS_VARIABLE,
  trustedProxyHops,
  UNIDENTIFIED_CLIENT,
} from "../../src/server/auth/client-ip";

describe("trustedProxyHops (TRUST_PROXY_HOPS parsing never widens trust)", () => {
  it("defaults to 0 when unset, empty or blank", () => {
    expect(trustedProxyHops({})).toBe(0);
    expect(trustedProxyHops({ [TRUST_PROXY_HOPS_VARIABLE]: "" })).toBe(0);
    expect(trustedProxyHops({ [TRUST_PROXY_HOPS_VARIABLE]: "   " })).toBe(0);
  });

  it("parses a non-negative integer", () => {
    expect(trustedProxyHops({ [TRUST_PROXY_HOPS_VARIABLE]: "0" })).toBe(0);
    expect(trustedProxyHops({ [TRUST_PROXY_HOPS_VARIABLE]: "1" })).toBe(1);
    expect(trustedProxyHops({ [TRUST_PROXY_HOPS_VARIABLE]: " 2 " })).toBe(2);
    expect(trustedProxyHops({ [TRUST_PROXY_HOPS_VARIABLE]: "01" })).toBe(1);
    expect(trustedProxyHops({ [TRUST_PROXY_HOPS_VARIABLE]: "8" })).toBe(8);
  });

  it("resolves anything else to 0 (an invalid value never widens trust)", () => {
    for (const value of [
      "-1",
      "1.5",
      "1e1",
      "true",
      "yes",
      "all",
      "0x1",
      "+1",
      "9",
      "12",
      "99",
      "100",
      "Infinity",
      "NaN",
      "1; drop",
      "١",
    ]) {
      expect(trustedProxyHops({ [TRUST_PROXY_HOPS_VARIABLE]: value }), value).toBe(0);
    }
  });
});

describe("normalizeClientAddress (one client, one bucket)", () => {
  it("maps the IPv4-mapped IPv6 form to plain IPv4", () => {
    expect(normalizeClientAddress("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(normalizeClientAddress("::FFFF:203.0.113.7")).toBe("203.0.113.7");
  });

  it("trims, strips IPv6 brackets and keeps other forms verbatim", () => {
    expect(normalizeClientAddress("  203.0.113.7 ")).toBe("203.0.113.7");
    expect(normalizeClientAddress("[2001:db8::1]")).toBe("2001:db8::1");
    expect(normalizeClientAddress("2001:db8::1")).toBe("2001:db8::1");
    expect(normalizeClientAddress("::1")).toBe("::1");
    // A mapped form with a non-dotted tail is not rewritten.
    expect(normalizeClientAddress("::ffff:1:2")).toBe("::ffff:1:2");
  });

  it("returns null for non-strings and empty values", () => {
    expect(normalizeClientAddress("")).toBeNull();
    expect(normalizeClientAddress("   ")).toBeNull();
    expect(normalizeClientAddress(null)).toBeNull();
    expect(normalizeClientAddress(undefined)).toBeNull();
    expect(normalizeClientAddress(42)).toBeNull();
  });
});

describe("resolveClientIp (the per-IP rate-limit key)", () => {
  const PEER = "10.0.0.5";

  it("with hops 0 ignores X-Forwarded-For entirely (the secure default)", () => {
    // The spoof that used to mint a fresh bucket per request:
    for (const forwarded of [
      "198.51.100.1",
      "1.1.1.1",
      `198.51.100.${1}`,
      "203.0.113.9, 198.51.100.1",
    ]) {
      expect(
        resolveClientIp({ peerAddress: PEER, forwardedFor: forwarded, hops: 0 }),
        forwarded,
      ).toBe(PEER);
    }
    expect(
      resolveClientIp({ peerAddress: PEER, forwardedFor: null, hops: 0 }),
    ).toBe(PEER);
  });

  it("with one trusted hop takes the RIGHTMOST entry — the proxy's, never the client's", () => {
    // Traefik/nginx append the client they see; the spoof sits further left.
    expect(
      resolveClientIp({
        peerAddress: PEER,
        forwardedFor: "198.51.100.1, 203.0.113.7",
        hops: 1,
      }),
    ).toBe("203.0.113.7");
    expect(
      resolveClientIp({
        peerAddress: PEER,
        forwardedFor: "1.1.1.1, 2.2.2.2, 203.0.113.7",
        hops: 1,
      }),
    ).toBe("203.0.113.7");
    // A single entry (the client sent none) is the proxy's own addition.
    expect(
      resolveClientIp({ peerAddress: PEER, forwardedFor: "203.0.113.7", hops: 1 }),
    ).toBe("203.0.113.7");
  });

  it("a spoofed header cannot choose the bucket with one trusted hop", () => {
    const keys = new Set<string>();
    for (let i = 0; i < 50; i += 1) {
      keys.add(
        resolveClientIp({
          peerAddress: PEER,
          forwardedFor: `10.9.${Math.floor(i / 250)}.${i % 250}, 203.0.113.7`,
          hops: 1,
        }),
      );
    }
    expect([...keys]).toEqual(["203.0.113.7"]);
  });

  it("with N trusted hops counts N entries from the right", () => {
    expect(
      resolveClientIp({
        peerAddress: PEER,
        forwardedFor: "198.51.100.1, 10.0.1.1, 10.0.1.2",
        hops: 2,
      }),
    ).toBe("10.0.1.1");
  });

  it("falls back to the PEER when the header has fewer entries than hops", () => {
    for (const forwarded of [null, "", "   ", "203.0.113.7"]) {
      expect(
        resolveClientIp({ peerAddress: PEER, forwardedFor: forwarded, hops: 2 }),
        String(forwarded),
      ).toBe(PEER);
    }
    // Empty segments never count as entries.
    expect(
      resolveClientIp({
        peerAddress: PEER,
        forwardedFor: "203.0.113.7, , ",
        hops: 2,
      }),
    ).toBe(PEER);
  });

  it("normalizes the chosen address (mapped IPv4, brackets)", () => {
    expect(
      resolveClientIp({
        peerAddress: "::ffff:127.0.0.1",
        forwardedFor: null,
        hops: 0,
      }),
    ).toBe("127.0.0.1");
    expect(
      resolveClientIp({
        peerAddress: PEER,
        forwardedFor: "x, ::ffff:203.0.113.7",
        hops: 1,
      }),
    ).toBe("203.0.113.7");
    expect(
      resolveClientIp({
        peerAddress: PEER,
        forwardedFor: "x, [2001:db8::1]:8443",
        hops: 1,
      }),
    ).toBe("2001:db8::1");
  });

  it("groups unidentifiable clients in one placeholder bucket", () => {
    expect(
      resolveClientIp({ peerAddress: undefined, forwardedFor: null, hops: 0 }),
    ).toBe(UNIDENTIFIED_CLIENT);
    expect(
      resolveClientIp({ peerAddress: "", forwardedFor: "203.0.113.7", hops: 3 }),
    ).toBe(UNIDENTIFIED_CLIENT);
  });
});

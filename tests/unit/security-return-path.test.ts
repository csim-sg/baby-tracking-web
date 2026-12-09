// Security regression tests for the sign-in/verification return-path
// allowlist (issue #34; ADR-002 §1 control 1 "local-path return allowlists";
// SPEC §Threats "Open redirect | Local-path allowlist for return URLs |
// Test external URL rejection").
//
// The anchor of this file is a REAL bypass closed by #34: the URL parser
// strips TAB/CR/LF before parsing, so `/<TAB>/evil.example` passed a
// CR/LF-only check and then resolved to `//evil.example` — an off-origin
// navigation after a successful sign-in. Every rejected vector is also
// asserted against the platform URL parser exactly as the navigation sink
// (`window.location.assign`) would resolve it.
import { describe, expect, it } from "vitest";

import {
  isLocalReturnPath,
  safeReturnPath,
} from "../../src/server/auth/email";

/** The base the navigation sink resolves against (any origin works). */
const BASE = "https://toddlebook.example";

/** True when a browser would leave BASE when navigating to `value`. */
function resolvesOffOrigin(value: string): boolean {
  return new URL(value, BASE).origin !== new URL(BASE).origin;
}

describe("isLocalReturnPath — legitimate local paths stay allowed", () => {
  it("accepts plain local paths, query strings and hashes", () => {
    for (const value of [
      "/",
      "/app",
      "/app/",
      "/app/settings",
      "/app/logs/2026-12-04",
      "/app/logs?child=11111111-1111-4111-8111-111111111111",
      "/app/templates/11111111-1111-4111-8111-111111111111",
      "/app/logs/2026-12-04/print",
      "/sign-up",
      "/app/logs/2026-12-04?child=11111111-1111-4111-8111-111111111111#today",
      // A query VALUE that looks like a host is not a redirect target: the
      // value stays a local path (only `://` anywhere is refused outright).
      "/app/logs?url=//evil.example/x",
      "/app/logs?next=/\evil.example",
    ]) {
      expect(isLocalReturnPath(value), value).toBe(true);
      expect(resolvesOffOrigin(value), value).toBe(false);
    }
  });

  it("accepts percent-encoded and non-ASCII path segments", () => {
    for (const value of [
      "/app/logs/2026-12-04?note=a%2Bb",
      "/app/模板",
      "/app/logs/2026-12-04?q=%E4%B8%AD",
    ]) {
      expect(isLocalReturnPath(value), value).toBe(true);
      expect(resolvesOffOrigin(value), value).toBe(false);
    }
  });

  it("accepts the longest allowed value (512) and rejects one past it", () => {
    const atLimit = `/app/logs?cursor=${"a".repeat(512 - "/app/logs?cursor=".length)}`;
    expect(atLimit).toHaveLength(512);
    expect(isLocalReturnPath(atLimit)).toBe(true);
    expect(isLocalReturnPath(`${atLimit}a`)).toBe(false);
  });
});

describe("isLocalReturnPath — the #34 tab bypass and its family", () => {
  it("rejects TAB-separated protocol-relative paths (the reported bypass)", () => {
    // Each of these leaves the origin in the navigation sink's URL parser.
    for (const value of [
      "/\t/evil.example",
      "/\t/evil.example/x",
      "/\t\\evil.example",
      "/\t\t/evil.example",
      "/\r/evil.example",
      "/\n/evil.example",
    ]) {
      expect(resolvesOffOrigin(value), JSON.stringify(value)).toBe(true);
      expect(isLocalReturnPath(value), JSON.stringify(value)).toBe(false);
      expect(safeReturnPath(value, "/app"), JSON.stringify(value)).toBe("/app");
    }
    // A tab elsewhere is harmless to the parser and still rejected.
    expect(isLocalReturnPath("/app\t/settings")).toBe(false);
  });

  it("rejects every ASCII control character and space anywhere in the value", () => {
    for (let code = 0x00; code <= 0x20; code += 1) {
      const value = `/app/logs/${String.fromCharCode(code)}/evil.example`;
      expect(isLocalReturnPath(value), `U+${code.toString(16)}`).toBe(false);
    }
    expect(isLocalReturnPath("/app/evil\u007f.example")).toBe(false);
    // A trailing or leading space is trimmed by the parser — still rejected.
    expect(isLocalReturnPath(" /app")).toBe(false);
    expect(isLocalReturnPath("/app ")).toBe(false);
  });

  it("rejects scheme-relative and backslash variants", () => {
    for (const value of [
      "//evil.example",
      "//evil.example/app",
      "///evil.example",
      "/\\evil.example",
      "/\\\\evil.example",
      "/\\/evil.example",
      "/app\\..\\..\\evil.example",
      "/app/\\evil.example",
      "\\/evil.example",
    ]) {
      expect(isLocalReturnPath(value), JSON.stringify(value)).toBe(false);
    }
  });

  it("rejects absolute URLs, schemes and embedded scheme separators", () => {
    for (const value of [
      "https://evil.example",
      "https://evil.example/app",
      "http:\\evil.example",
      "javascript:alert(1)",
      "JavaScript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "blob:https://evil.example/1234",
      "file:///etc/passwd",
      "mailto:someone@evil.example",
      "evil.example",
      "evil.example/app",
      "app",
      "",
      "/redirect?to=https://evil.example",
      "/app?x=a://b",
      "/app#/\\evil.example",
    ]) {
      expect(isLocalReturnPath(value), JSON.stringify(value)).toBe(false);
    }
  });

  it("rejects non-string values", () => {
    for (const value of [null, undefined, 0, 1, true, {}, [], ["/app"]]) {
      expect(isLocalReturnPath(value)).toBe(false);
    }
  });
});

describe("isLocalReturnPath — parser-authoritative property", () => {
  it("never admits a value the navigation sink would resolve off-origin", () => {
    // A generated corpus: separators, slashes, dots and a host, in the
    // positions where URL-parser quirks live.
    const prefixes = ["/", "//", "/\\", "/.", "/..", "/\t", "/\n", "/\r", "/ %09"];
    const middles = ["/", "\\", "//", "/\\", "\\/", "/./", "/../", "%2F", "%5C"];
    const hosts = ["evil.example", "evil.example:443", "127.0.0.1", "[::1]"];
    let admitted = 0;
    for (const prefix of prefixes) {
      for (const middle of middles) {
        for (const host of hosts) {
          const value = `${prefix}${middle}${host}`;
          const allowed = isLocalReturnPath(value);
          expect(
            allowed && resolvesOffOrigin(value),
            JSON.stringify(value),
          ).toBe(false);
          if (allowed) {
            admitted += 1;
          }
        }
      }
    }
    // The same-origin survivors are real local paths (e.g. `/app`-like).
    expect(admitted).toBeGreaterThan(0);
  });
});

describe("safeReturnPath (the navigation sink's only input)", () => {
  it("returns the validated local path and falls back otherwise", () => {
    expect(safeReturnPath("/app/settings", "/app")).toBe("/app/settings");
    expect(safeReturnPath("/\t/evil.example", "/app")).toBe("/app");
    expect(safeReturnPath("//evil.example", "/app")).toBe("/app");
    expect(safeReturnPath(undefined, "/app")).toBe("/app");
  });

  it("the result is always a local path", () => {
    for (const value of [
      undefined,
      "/app",
      "/\t/evil.example",
      "https://evil.example",
      "//evil.example",
    ]) {
      expect(isLocalReturnPath(safeReturnPath(value, "/app"))).toBe(true);
    }
  });
});

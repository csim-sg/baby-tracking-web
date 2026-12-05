// Log-value sanitization (issue #33; AC-16; FR-38; SPEC §Observability
// "Logs"). The redactor is the backstop layer behind the typed event
// catalog: whatever reaches it must come out free of credentials and
// personal data. Each case plants a distinct CANARY value and asserts the
// whole marker/fragment family is gone — not merely the exact string.
import { describe, expect, it } from "vitest";

import {
  MAX_LOG_STRING_LENGTH,
  redactString,
} from "../../src/server/observability/redact";

describe("redactString", () => {
  it("replaces an email address — and leaves no local part or domain behind", () => {
    const out = redactString(
      "sign-in failed for Alice.Smith+tag@Example.co.uk (retry)",
    );
    expect(out).toBe("sign-in failed for [redacted-email] (retry)");
    for (const fragment of ["Alice", "Smith", "tag", "Example", "co.uk"]) {
      expect(out).not.toContain(fragment);
    }
  });

  it("replaces a database URL together with its embedded credentials", () => {
    const out = redactString(
      "connect failed: postgresql://toddlebook_app:S3cret-p4ss@db.internal.example:5432/toddlebook?sslmode=require",
    );
    expect(out).toBe("connect failed: [redacted-url]");
    for (const fragment of [
      "S3cret",
      "p4ss",
      "toddlebook_app",
      "db.internal",
      "5432",
    ]) {
      expect(out).not.toContain(fragment);
    }
  });

  it("treats a single-label domain as an email too", () => {
    for (const email of [
      "a@b.co",
      "x@localhost.example",
      "first.last+tag@sub.domain.io",
    ]) {
      const out = redactString(`user ${email} signed in`);
      expect(out).toBe("user [redacted-email] signed in");
    }
  });

  it("replaces other URL schemes the same way", () => {
    expect(redactString("see https://user:pw@example.com/a?b=c")).toBe(
      "see [redacted-url]",
    );
    expect(redactString("redis://:pw@127.0.0.1:6379")).toBe("[redacted-url]");
    expect(redactString("smtp://ses:secret@smtp.example:587")).toBe(
      "[redacted-url]",
    );
  });

  it("replaces credential assignments regardless of separator or case", () => {
    const out = redactString(
      "password=hunter2-secret token: abc123secret API_KEY=xyz SECRET:zzz pwd = qq cookie: session=leaked",
    );
    expect(out).toBe(
      "password=[redacted] token=[redacted] API_KEY=[redacted] SECRET=[redacted] pwd=[redacted] cookie=[redacted]",
    );
    for (const fragment of [
      "hunter2",
      "abc123",
      "xyz",
      "zzz",
      " qq",
      "leaked",
    ]) {
      expect(out).not.toContain(fragment);
    }
  });

  it("replaces bearer tokens, JWTs and vendor key prefixes", () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.c2lnbmF0dXJlLXZhbHVl";
    const out = redactString(
      `Authorization: Bearer abc.def.ghi jwt=${jwt} key=sk_live_51H8xYzAbCdEf whsec_9f8e7d6c5b`,
    );
    // The bearer rule drops the token; the assignment rule then collapses
    // `Authorization: Bearer` as well. Nothing of the secrets remains.
    expect(out).toBe(
      "Authorization=[redacted] [redacted] jwt=[redacted-token] key=[redacted-key] [redacted-key]",
    );
    for (const fragment of [
      // Regression: the assignment rule used to run first, eat the word
      // "Bearer" and leave the token itself on the line.
      "abc.def.ghi",
      "eyJ",
      "c2lnbmF0",
      "51H8xYzAbCdEf",
      "9f8e7d6c5b",
    ]) {
      expect(out).not.toContain(fragment);
    }
  });

  it("loses the token — not just the word Bearer — for every scheme spelling", () => {
    for (const line of [
      "authorization: Bearer abc.def.ghi",
      "Authorization=Bearer abc.def.ghi",
      "token: Bearer abc.def.ghi",
    ]) {
      const out = redactString(line);
      expect(out).not.toContain("abc.def.ghi");
      expect(out).not.toMatch(/\bBearer\b(?!\s*\[redacted\])/);
    }
  });

  it("strips control characters so one record cannot be split or followed by a forged one", () => {
    const out = redactString(
      'ok\n{"timestamp":"x","level":"info","event":"forged"}\r\n\t\u0000\u001B[31m',
    );
    expect(out).toBe('ok{"timestamp":"x","level":"info","event":"forged"}[31m');
    expect(out).not.toMatch(/[\u0000-\u001F\u007F-\u009F]/);
  });

  it("rejoins a credential split across lines before matching it", () => {
    const out = redactString("pass\nword=leak-me");
    expect(out).toBe("password=[redacted]");
    expect(out).not.toContain("leak-me");
  });

  it("caps the surviving string", () => {
    const out = redactString("x".repeat(MAX_LOG_STRING_LENGTH * 3));
    expect(out).toHaveLength(MAX_LOG_STRING_LENGTH);
  });

  it("leaves ordinary operational tokens untouched", () => {
    expect(
      redactString(
        "customer.subscription.created applied 0004_subscription_access_end /app/logs/$date 2xx",
      ),
    ).toBe(
      "customer.subscription.created applied 0004_subscription_access_end /app/logs/$date 2xx",
    );
  });
});

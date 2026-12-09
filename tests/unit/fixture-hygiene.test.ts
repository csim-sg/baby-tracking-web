// Fixture hygiene audit (issue #35; TR-13 "no test secrets/PII"; tech-lead
// guardrail "no real child data, production emails, secrets or tokens in
// fixtures"). Scans every committed test, script and benchmark-result file
// for credential shapes and for email addresses outside reserved,
// non-deliverable domains. Deliberate canaries — fake secrets and real-TLD
// email shapes that redaction and email-shape tests feed through the code
// under test — are allowed only where listed below, by file.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const SCANNED_DIRS = ["tests", "scripts"];
const SKIPPED_DIRS = new Set(["node_modules", "artifacts", "baseline"]);
const SKIPPED_FILES = new Set(["package-lock.json"]);
const TEXT_EXTENSIONS = /\.(ts|tsx|mjs|js|json|md|ya?ml|sh|txt|log)$/;

const SECRET_PATTERNS: Array<[string, RegExp]> = [
  ["Stripe live key", /\b[rsp]k_live_[A-Za-z0-9_]+/g],
  ["Stripe test key", /\bsk_test_[A-Za-z0-9]{20,}/g],
  ["Stripe webhook secret", /\bwhsec_[A-Za-z0-9]{20,}/g],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/g],
  ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/g],
  [
    "GitHub token",
    /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]+)/g,
  ],
  ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]+/g],
  ["JWT", /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g],
];

/** RFC 2606/6761/6762 and ICANN-reserved names that can never deliver mail. */
const RESERVED_DOMAIN =
  /(^|\.)(example(\.(com|net|org))?|test|invalid|localhost|local|internal)$/i;

const EMAIL = /(?<=[A-Za-z0-9._%+}-])@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})\b/g;

/** Deliberate canaries: file → exact strings the code under test must handle. */
const ALLOWED_CANARIES: Record<string, string[]> = {
  "tests/unit/billing-clock.test.ts": [
    "sk_live_abc123",
    "rk_live_abc123",
    "sk_live_def456",
    "sk_live_should_never_be_logged",
  ],
  "tests/unit/observability-logger.test.ts": ["sk_live_51H8xYzAbCdEf", "b.co"],
  "tests/unit/observability-redact.test.ts": [
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.c2lnbmF0dXJlLXZhbHVl",
    "sk_live_51H8xYzAbCdEf",
    "Example.co.uk",
    "b.co",
    "sub.domain.io",
  ],
  "tests/unit/observability-request-log.test.ts": [
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.c2lnbmF0dXJl",
  ],
  "tests/unit/auth-email.test.ts": ["sub.example.co"],
  "tests/unit/auth-library-log.test.ts": ["b.co"],
  // Public support copy asserts the published Antpolis mailboxes (SPEC-003).
  "tests/unit/public-pages.test.ts": ["antpolis.com"],
  // Published product-support address pinned by the 413 export contract (#40).
  "tests/unit/export.test.ts": ["antpolis.com"],
};

function scannedFiles(dir: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (!SKIPPED_DIRS.has(name)) files.push(...scannedFiles(path));
    } else if (TEXT_EXTENSIONS.test(name) && !SKIPPED_FILES.has(name)) {
      files.push(path);
    }
  }
  return files;
}

type Finding = { file: string; kind: string; value: string };

function findings(): Finding[] {
  const found: Finding[] = [];
  for (const path of SCANNED_DIRS.flatMap((dir) =>
    scannedFiles(join(ROOT, dir)),
  )) {
    const file = relative(ROOT, path);
    if (file === "tests/unit/fixture-hygiene.test.ts") continue;
    const text = readFileSync(path, "utf8");
    for (const [kind, pattern] of SECRET_PATTERNS) {
      for (const match of text.matchAll(pattern)) {
        found.push({ file, kind, value: match[0] });
      }
    }
    for (const match of text.matchAll(EMAIL)) {
      const domain = match[1] as string;
      if (!RESERVED_DOMAIN.test(domain)) {
        found.push({
          file,
          kind: "email outside a reserved domain",
          value: domain,
        });
      }
    }
  }
  return found;
}

describe("fixture hygiene (TR-13: no test secrets or PII)", () => {
  const all = findings();

  it("finds no credential or deliverable email outside the listed canaries", () => {
    const unexpected = all.filter(
      ({ file, value }) => !(ALLOWED_CANARIES[file] ?? []).includes(value),
    );
    expect(unexpected).toEqual([]);
  });

  it("every listed canary still exists (the allowlist cannot silently go stale)", () => {
    for (const [file, values] of Object.entries(ALLOWED_CANARIES)) {
      for (const value of values) {
        expect(
          all.some(
            (finding) => finding.file === file && finding.value === value,
          ),
          `${file}: ${value}`,
        ).toBe(true);
      }
    }
  });

  it("the scanner recognises each credential shape and a deliverable email", () => {
    const samples = [
      "sk_live_xxxxxxxx",
      `sk_test_${"a".repeat(24)}`,
      `whsec_${"b".repeat(24)}`,
      "-----BEGIN RSA PRIVATE KEY-----",
      "AKIAABCDEFGHIJKLMNOP",
      `ghp_${"c".repeat(36)}`,
      "xoxb-123-456",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig",
    ];
    for (const [index, [kind, pattern]] of SECRET_PATTERNS.entries()) {
      expect(samples[index]?.match(pattern), kind).not.toBeNull();
    }
    expect([..."parent@gmail.com".matchAll(EMAIL)].map((m) => m[1])).toEqual([
      "gmail.com",
    ]);
    expect(RESERVED_DOMAIN.test("gmail.com")).toBe(false);
    for (const domain of [
      "test.example",
      "example.com",
      "a.test",
      "db.internal",
      "x.invalid",
    ]) {
      expect(RESERVED_DOMAIN.test(domain), domain).toBe(true);
    }
  });
});

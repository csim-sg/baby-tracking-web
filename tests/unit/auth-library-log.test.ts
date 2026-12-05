// Better Auth's own log calls, folded into the structured log (issue #33;
// AC-16; FR-38). Left to itself the library prints every warn/error to the
// console with its raw arguments attached — on every failed sign-in ("User
// not found" vs "Invalid password", which says whether the account exists),
// and on a verification or reset mail it could not send (the mailer's error,
// and a rejected SMTP response quotes the recipient address).
//
// These tests pin the fold: the runtime instance routes the library's logger
// into the structured logger, and what comes out is the library's level and
// a code — never the message text, never an argument. That this holds for
// the REAL library, on its real code paths, is proven against a database by
// tests/integration/observability.test.ts.
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  forwardLibraryLog,
  libraryLogCode,
} from "../../src/server/auth/library-log";
import { buildRuntimeAuthOptions } from "../../src/server/auth/instance";
import {
  EVENT_SPECS,
  INVALID_FIELD,
  LIBRARY_LOG_CODES,
} from "../../src/server/observability/events";
import {
  logEvent,
  resetLogSink,
  runWithRequestContext,
  setLogSink,
} from "../../src/server/observability/logger";

let lines: string[];
const records = () =>
  lines.map((line) => JSON.parse(line) as Record<string, unknown>);

beforeEach(() => {
  lines = [];
  setLogSink((line) => {
    lines.push(line);
  });
});

afterEach(() => {
  resetLogSink();
});

describe("library message → code (Better Auth 1.7.28 fixed texts)", () => {
  it("folds an unknown email and a wrong password to the SAME code", () => {
    // The library's texts differ; the log must not be able to tell.
    expect(
      ["User not found", "Password not found", "Invalid password"].map(
        libraryLogCode,
      ),
    ).toEqual(["sign_in_rejected", "sign_in_rejected", "sign_in_rejected"]);
    expect(libraryLogCode("Username or password not found")).toBe(
      "sign_in_rejected",
    );
    expect(libraryLogCode("Credential account not found")).toBe(
      "sign_in_rejected",
    );
  });

  it("recognises every text the library logs when a verification or reset mail cannot be sent", () => {
    for (const message of [
      "Failed to run background task:",
      "Failed to send the sign-up verification email",
      "Failed to run an after-commit hook for work that could not roll back",
    ]) {
      expect(libraryLogCode(message), message).toBe("mail_send_failed");
    }
  });

  it("recognises the boot-time configuration notices by their prefix — whatever their detail", () => {
    for (const message of [
      "[better-auth] Warning: your BETTER_AUTH_SECRET should be at least 32 characters long for adequate security.",
      "[better-auth] Warning: your BETTER_AUTH_SECRET appears low-entropy. Use a randomly generated secret for production.",
      "[better-auth] Warning: the current secret (version 1) should be at least 32 characters long.",
      "[better-auth] Misconfiguration detected.",
    ]) {
      expect(libraryLogCode(message), message).toBe("config_warning");
    }
    // Only a message the library itself prefixes counts.
    expect(libraryLogCode("x[better-auth]")).toBe("other");
    expect(libraryLogCode("[better-auth]x")).toBe("config_warning");
  });

  it("everything else is `other` — including anything carrying data", () => {
    for (const message of [
      "Reset Password: User not found",
      "Code not found",
      "Failed to create session",
      "Error parsing JSON",
      "",
      "Failed to run background task",
      "user not found",
      "User not found ",
      "Invalid password for alice.smith@example.com",
      "Can't send mail - all recipients were rejected: 550 5.1.1 <a@b.co>",
    ]) {
      expect(libraryLogCode(message), JSON.stringify(message)).toBe("other");
    }
  });

  it("the code set is exactly the four the catalog declares", () => {
    expect([...LIBRARY_LOG_CODES]).toEqual([
      "config_warning",
      "sign_in_rejected",
      "mail_send_failed",
      "other",
    ]);
    const rule = EVENT_SPECS["auth.library_log"].fields.code;
    expect(rule.kind === "enum" && [...rule.values]).toEqual([
      ...LIBRARY_LOG_CODES,
    ]);
  });
});

describe("forwardLibraryLog — the runtime instance's logger.log option", () => {
  it("the runtime options install it, enabled, at the library's default level", () => {
    const logger = buildRuntimeAuthOptions().logger;
    expect(logger?.log).toBe(forwardLibraryLog);
    // `disabled: true` would bypass `log` entirely and must never appear.
    expect(logger?.disabled).not.toBe(true);
    expect(logger?.level).toBe("warn");
  });

  it("writes ONE structured record: the library's level and the code, nothing else", () => {
    // Called exactly the way the library calls its `log` option.
    const log = buildRuntimeAuthOptions().logger?.log as (
      level: string,
      message: string,
      ...args: unknown[]
    ) => void;
    log(
      "error",
      "Failed to run background task:",
      // The mailer's error — a real argument shape of the library.
      new Error(
        "Can't send mail - all recipients were rejected: 550 5.1.1 <alice.smith@example.com>: Recipient address rejected",
      ),
      { rejected: ["alice.smith@example.com"] },
    );
    expect(records()).toEqual([
      {
        timestamp: expect.any(String),
        level: "error",
        event: "auth.library_log",
        request_id: null,
        mode: expect.any(String),
        route_template: null,
        method: null,
        status: null,
        duration_ms: null,
        code: "mail_send_failed",
      },
    ]);
    for (const absent of [
      "Failed to run background task",
      "all recipients",
      "alice.smith",
      "a@b",
      "550",
    ]) {
      expect(lines[0], absent).not.toContain(absent);
    }
  });

  it("passes the library's level through; what the logger lacks becomes info", () => {
    forwardLibraryLog("warn", "Invalid password");
    forwardLibraryLog("error", "Failed to create session");
    forwardLibraryLog("info", "something");
    forwardLibraryLog("debug", "something");
    forwardLibraryLog("success", "something");
    forwardLibraryLog("nonsense", "something");
    expect(records().map((record) => [record.level, record.code])).toEqual([
      ["warn", "sign_in_rejected"],
      ["error", "other"],
      ["info", "other"],
      ["info", "other"],
      ["info", "other"],
      ["info", "other"],
    ]);
  });

  it("cannot be talked into a field: the catalog has room for the code only", () => {
    expect(Object.keys(EVENT_SPECS["auth.library_log"].fields)).toEqual([
      "code",
    ]);
    // Even a direct call with extra "fields" is validated down to the code.
    const logLoosely = logEvent as unknown as (
      name: string,
      fields: unknown,
    ) => void;
    logLoosely("auth.library_log", {
      code: "Invalid password alice.smith@example.com",
      message: "alice.smith@example.com",
    });
    expect(records()[0]).toMatchObject({
      level: "warn",
      code: INVALID_FIELD,
    });
    expect(lines.join()).not.toContain("alice.smith");
  });

  it("a request in progress owns the line (the library logs inside the request's scope)", async () => {
    await runWithRequestContext(
      {
        requestId: "0f0e0d0c-0b0a-4908-8706-050403020100",
        routeTemplate: "/sign-in",
        method: "POST",
      },
      async () => {
        forwardLibraryLog("warn", "Invalid password");
      },
    );
    expect(records()[0]).toMatchObject({
      request_id: "0f0e0d0c-0b0a-4908-8706-050403020100",
      route_template: "/sign-in",
      method: "POST",
    });
  });
});

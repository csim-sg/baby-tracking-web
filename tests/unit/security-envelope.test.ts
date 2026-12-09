// Security regression tests for the typed error envelope and the
// server-function error boundary (issue #34; SPEC §Contracts "Error
// envelope (all server functions)" and "Codes map to HTTP status"; §Error
// Handling "Save failure … log a sanitized error").
//
// Measured on the #24–#29 build: an exception inside a handler was
// serialized to the client as-is — a malformed child id reached PostgreSQL
// and the response carried `Failed query: update "child_profile" … params:
// <nickname>,<timestamp>,<id>,<user id>`. The boundary now turns every
// unexpected exception into the typed INTERNAL / DEPENDENCY_UNAVAILABLE
// envelope with a generic message.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The gate fallback reads the live readiness; this file pins that value
// rather than touching a database or the environment. Everything else the
// module exports stays real (a module in guard's graph registers a check).
vi.mock("../../src/server/readiness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/server/readiness")>()),
  getDigitalReadiness: vi.fn(),
}));
import { getDigitalReadiness, type DigitalReadiness } from "../../src/server/readiness";

import {
  conflictError,
  dependencyUnavailableError,
  ENVELOPE_ERROR_STATUS,
  ENVELOPE_RESPONSE_HEADERS,
  envelopeError,
  envelopeResponse,
  forbiddenError,
  httpStatusFor,
  internalError,
  limitError,
  notFoundError,
  paymentRequiredError,
  rateLimitedError,
  unauthenticatedError,
  validationError,
  type EnvelopeErrorCode,
} from "../../src/server/envelope";
import {
  dependencyFailedSurfaceResponse,
  forbiddenEnvelope,
  isDependencyOutage,
  markResponseStatus,
  rateLimitEnvelope,
  throwEnvelope,
  withErrorBoundary,
  withErrorBoundaryOr,
} from "../../src/server/auth/guard";
import { resetLogSink, setLogSink } from "../../src/server/observability/logger";

/** The SPEC §Contracts status table, transcribed. */
const SPEC_TABLE: Record<EnvelopeErrorCode, number> = {
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  PAYMENT_REQUIRED: 402,
  NOT_FOUND: 404,
  CONFLICT: 409,
  VALIDATION: 422,
  LIMIT: 422,
  RATE_LIMITED: 429,
  DEPENDENCY_UNAVAILABLE: 503,
  INTERNAL: 500,
};

// Every boundary in this file writes a `server_function.failed` line
// through the structured logger; nothing from a unit run goes to stdout.
beforeEach(() => {
  setLogSink(() => {});
});
afterEach(() => {
  resetLogSink();
});

describe("ENVELOPE_ERROR_STATUS (SPEC §Contracts code → status)", () => {
  it("maps every code to the SPEC status — no code missing, none extra", () => {
    expect(ENVELOPE_ERROR_STATUS).toEqual(SPEC_TABLE);
    const codes = Object.keys(SPEC_TABLE) as EnvelopeErrorCode[];
    for (const code of codes) {
      expect(httpStatusFor(code)).toBe(SPEC_TABLE[code]);
    }
  });

  it("every status is a valid client-visible error status", () => {
    for (const status of Object.values(ENVELOPE_ERROR_STATUS)) {
      expect(Number.isInteger(status)).toBe(true);
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThanOrEqual(599);
    }
  });
});

describe("envelope builders (one typed shape for every failure)", () => {
  const builders: Array<{
    name: string;
    build: () => { ok: false; error: { code: string; message: string } };
    code: EnvelopeErrorCode;
  }> = [
    { name: "validationError", build: () => validationError({ nickname: "1–40" }), code: "VALIDATION" },
    { name: "notFoundError", build: () => notFoundError(), code: "NOT_FOUND" },
    { name: "limitError", build: () => limitError("Up to 10."), code: "LIMIT" },
    { name: "conflictError", build: () => conflictError("Stale."), code: "CONFLICT" },
    { name: "unauthenticatedError", build: () => unauthenticatedError(), code: "UNAUTHENTICATED" },
    { name: "forbiddenError", build: () => forbiddenError(), code: "FORBIDDEN" },
    { name: "paymentRequiredError", build: () => paymentRequiredError("A subscription is required."), code: "PAYMENT_REQUIRED" },
    { name: "rateLimitedError", build: () => rateLimitedError("Too many sign in attempts."), code: "RATE_LIMITED" },
    { name: "dependencyUnavailableError", build: () => dependencyUnavailableError(), code: "DEPENDENCY_UNAVAILABLE" },
    { name: "internalError", build: () => internalError(), code: "INTERNAL" },
  ];

  it("every code in the SPEC table is produced by exactly one builder", () => {
    const produced = builders.map((entry) => entry.code).sort();
    const specified = (Object.keys(SPEC_TABLE) as EnvelopeErrorCode[]).sort();
    expect(produced).toEqual(specified);
  });

  it("each builder yields { ok: false, error: { code, message } } and nothing else", () => {
    for (const { name, build, code } of builders) {
      const value = build();
      expect(Object.keys(value).sort(), name).toEqual(["error", "ok"]);
      expect(value.ok, name).toBe(false);
      // Only validationError adds a key (its per-field map).
      const errorKeys =
        name === "validationError" ? ["code", "fields", "message"] : ["code", "message"];
      expect(Object.keys(value.error).sort(), name).toEqual(errorKeys);
      expect(value.error.code, name).toBe(code);
      expect(value.error.message.length, name).toBeGreaterThan(0);
    }
  });

  it("validationError carries per-field messages under the standard heading", () => {
    expect(validationError({ nickname: "Too long" })).toEqual({
      ok: false,
      error: {
        code: "VALIDATION",
        message: "Please check the form.",
        fields: { nickname: "Too long" },
      },
    });
  });

  it("conflictError carries an optional fields map (the existing log id)", () => {
    const bare = conflictError("Stale.");
    expect(bare).not.toHaveProperty("fields");
    expect(bare).not.toHaveProperty("error.fields");
    const withId = conflictError("A log already exists for that day.", {
      existingLogId: "11111111-1111-4111-8111-111111111111",
    });
    expect(withId.error.fields?.existingLogId).toBe(
      "11111111-1111-4111-8111-111111111111",
    );
  });

  it("the cross-owner message is the generic 'Not found' (no existence disclosure)", () => {
    expect(notFoundError()).toEqual({
      ok: false,
      error: { code: "NOT_FOUND", message: "Not found" },
    });
  });

  it("the dependency message never names the dependency, host or statement", () => {
    const { message } = dependencyUnavailableError().error;
    expect(message).toBe(
      "That service is temporarily unavailable. Try again shortly.",
    );
    expect(message).not.toMatch(/postgres|database|sql|econn|:\d{2,5}/i);
  });
});

describe("envelopeResponse (the Response a guard throws)", () => {
  it("carries the SPEC status of its code", () => {
    for (const [code, status] of Object.entries(SPEC_TABLE) as Array<
      [EnvelopeErrorCode, number]
    >) {
      const response = envelopeResponse(envelopeError({ code, message: "m" }));
      expect(response.status, code).toBe(status);
    }
  });

  it("carries no-store plus the TR-14 set on every status", () => {
    expect(ENVELOPE_RESPONSE_HEADERS).toEqual({
      "content-type": "application/json",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
      "x-frame-options": "DENY",
    });
    const response = envelopeResponse(notFoundError());
    for (const [name, value] of Object.entries(ENVELOPE_RESPONSE_HEADERS)) {
      expect(response.headers.get(name), name).toBe(value);
    }
  });

  it("merges extra headers (retry-after) and serializes the envelope verbatim", async () => {
    const response = envelopeResponse(rateLimitedError("Too many."), {
      "retry-after": "42",
    });
    expect(response.headers.get("retry-after")).toBe("42");
    expect(await response.json()).toEqual({
      ok: false,
      error: { code: "RATE_LIMITED", message: "Too many." },
    });
  });
});

describe("guard helpers built on the envelope", () => {
  it("forbiddenEnvelope is the typed 403", async () => {
    const response = forbiddenEnvelope("Request origin is not allowed.");
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      ok: false,
      error: { code: "FORBIDDEN", message: "Request origin is not allowed." },
    });
  });

  it("rateLimitEnvelope is the typed 429 with a clamped retry-after", async () => {
    const response = rateLimitEnvelope("sign-in", 600);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("600");
    const clamped = rateLimitEnvelope("entry-write", 0);
    expect(clamped.headers.get("retry-after")).toBe("1");
    expect((await clamped.json()).error.message).toBe(
      "Too many entry write attempts. Try again later.",
    );
  });

  it("throwEnvelope throws the Response and never returns", () => {
    let thrown: unknown = null;
    try {
      throwEnvelope(notFoundError());
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(404);
  });

  it("markResponseStatus is a no-op outside a request context", () => {
    expect(() => markResponseStatus(429)).not.toThrow();
  });
});

/** A Drizzle-style wrapper: the message carries SQL and bound parameters. */
function drizzleQueryError(cause: unknown, statement = 'update "child_profile" set "nickname" = $1 where "id" = $3') {
  const error = new Error(
    `Failed query: ${statement}\nparams: LeakProbe,2026-12-04T01:22:50.235Z,aaaa,uGziKzS4MpuNL7cHeSVBkyfx2FzWwQ4d`,
  ) as Error & { query?: string; params?: unknown[]; cause?: unknown };
  error.name = "DrizzleQueryError";
  error.query = statement;
  error.params = ["LeakProbe", "aaaa", "uGziKzS4MpuNL7cHeSVBkyfx2FzWwQ4d"];
  error.cause = cause;
  return error;
}

describe("isDependencyOutage", () => {
  it("recognizes node connection failures and unavailable SQLSTATE classes", () => {
    const outage = [
      { code: "ECONNREFUSED" },
      { code: "ECONNRESET" },
      { code: "ETIMEDOUT" },
      { code: "ENOTFOUND" },
      { code: "PROTOCOL_CONNECTION_LOST" },
      { code: "08006" }, // connection_failure
      { code: "53300" }, // too_many_connections
      { code: "40001" }, // serialization_failure
      { code: "40P01" }, // deadlock_detected
      { code: "57P01" }, // admin_shutdown
      { code: "57P03" }, // cannot_connect_now
    ];
    for (const shape of outage) {
      expect(isDependencyOutage(shape), JSON.stringify(shape)).toBe(true);
      // ...through a driver's or ORM's `cause`.
      expect(isDependencyOutage({ cause: shape }), JSON.stringify(shape)).toBe(true);
    }
  });

  it("everything else is an INTERNAL (a bug or an input the validators missed)", () => {
    for (const error of [
      undefined,
      null,
      "ECONNREFUSED",
      42,
      {},
      new Error("plain"),
      { code: "23505" }, // unique_violation
      { code: "22P02" }, // invalid_text_representation (the uuid cast)
      { code: "42501" }, // insufficient_privilege
      { code: "ECONNREFUSEDX" },
    ]) {
      expect(isDependencyOutage(error), JSON.stringify(error) ?? String(error)).toBe(false);
    }
  });

  it("terminates on a cyclic cause chain", () => {
    const a: { code?: string; cause?: unknown } = { code: "XX000" };
    const b: { code?: string; cause?: unknown } = { cause: a };
    a.cause = b;
    expect(() => isDependencyOutage(a)).not.toThrow();
    expect(isDependencyOutage(a)).toBe(false);
  });
});

describe("withErrorBoundary (the server-function error boundary)", () => {
  it("returns the handler's own envelopes untouched", async () => {
    const ok = { ok: true as const, data: { id: "x" } };
    const handled = withErrorBoundary(async () => ok);
    expect(await handled({})).toBe(ok);

    const rejected = withErrorBoundary(async () => notFoundError());
    expect(await rejected({})).toEqual(notFoundError());
  });

  it("rethrows a guard's Response (fail-closed statuses pass through untouched)", async () => {
    const gate = new Response('{"error":"digital_unavailable"}', { status: 503 });
    const handled = withErrorBoundary(async (): Promise<never> => {
      throw gate;
    });
    let thrown: unknown = null;
    try {
      await handled({});
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(gate);
  });

  it("an exception carrying SQL and bound parameters becomes a generic typed envelope", async () => {
    const SECRET_TEXT = "uGziKzS4MpuNL7cHeSVBkyfx2FzWwQ4d";
    const handled = withErrorBoundary(async () => {
      throw drizzleQueryError({ code: "22P02", message: 'invalid input syntax for type uuid: "aaaa"' });
    });
    const result = await handled({});
    expect(result).toEqual(internalError());
    const serialized = JSON.stringify(result);
    for (const leak of [
      "Failed query",
      "update ",
      "params",
      "LeakProbe",
      SECRET_TEXT,
      "22P02",
      "child_profile",
    ]) {
      expect(serialized).not.toContain(leak);
    }
  });

  it("a database outage becomes DEPENDENCY_UNAVAILABLE — still without the error text", async () => {
    const handled = withErrorBoundary(async () => {
      throw drizzleQueryError({
        code: "ECONNREFUSED",
        address: "10.1.2.3",
        port: 5432,
        message: "connect ECONNREFUSED 10.1.2.3:5432",
      });
    });
    const result = await handled({});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("DEPENDENCY_UNAVAILABLE");
    }
    const serialized = JSON.stringify(result);
    for (const leak of ["ECONNREFUSED", "10.1.2.3", "5432", "connect", "Failed query", "params"]) {
      expect(serialized).not.toContain(leak);
    }
  });

  it("a TypeError from a malformed request becomes INTERNAL (never a thrown $TSR/Error)", async () => {
    const handled = withErrorBoundary(async () => {
      throw new TypeError("Cannot read properties of null (reading 'nickname')");
    });
    const result = await handled({});
    expect(result).toEqual(internalError());
    expect(JSON.stringify(result)).not.toContain("Cannot read properties");
  });

  it("a thrown non-Error becomes INTERNAL", async () => {
    const handled = withErrorBoundary(async () => {
      throw "ECONNREFUSED"; // eslint-disable-line no-throw-literal
    });
    expect(await handled({})).toEqual(internalError());
  });

  it("does not turn a rejected promise into a success", async () => {
    const handled = withErrorBoundary(async () => {
      return Promise.reject(new Error("boom"));
    });
    expect((await handled({})).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The sanitized error line (SPEC §Error Handling "Save failure … log a
// sanitized error"; issue #33's catalog, issue #34's emitter)
// ---------------------------------------------------------------------------

/** Captures the logger's lines for one test. */
function captureLog(): { lines: () => Array<Record<string, unknown>>; raw: () => string } {
  const lines: string[] = [];
  setLogSink((line) => {
    lines.push(line);
  });
  return {
    lines: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>),
    raw: () => lines.join("\n"),
  };
}

describe("server_function.failed — the one line an unexpected exception writes", () => {
  it("carries the envelope code the client received, and the SPEC field set before it", async () => {
    const log = captureLog();
    const result = await withErrorBoundary(async () => {
      throw drizzleQueryError({ code: "22P02", message: 'invalid input syntax for type uuid: "aaaa"' });
    })({});
    const [record, ...rest] = log.lines();
    expect(rest).toEqual([]);
    expect(Object.keys(record!).slice(0, 9)).toEqual([
      "timestamp",
      "level",
      "event",
      "request_id",
      "mode",
      "route_template",
      "method",
      "status",
      "duration_ms",
    ]);
    expect(record).toMatchObject({
      level: "error",
      event: "server_function.failed",
      code: "INTERNAL",
    });
    // The line says exactly what the client was told — and nothing else.
    expect(Object.keys(record!).slice(9)).toEqual(["code"]);
    expect(!result.ok && result.error.code).toBe("INTERNAL");
  });

  it("names an outage DEPENDENCY_UNAVAILABLE — matching the envelope", async () => {
    const log = captureLog();
    const result = await withErrorBoundary(async () => {
      throw { code: "ECONNREFUSED", address: "10.1.2.3", port: 5432 };
    })({});
    expect(!result.ok && result.error.code).toBe("DEPENDENCY_UNAVAILABLE");
    expect(log.lines()).toMatchObject([
      { event: "server_function.failed", code: "DEPENDENCY_UNAVAILABLE" },
    ]);
  });

  it("carries no part of the exception: no message, SQL, parameter, code or stack", async () => {
    const log = captureLog();
    await withErrorBoundary(async () => {
      throw drizzleQueryError({
        code: "22P02",
        message: 'invalid input syntax for type uuid: "LeakyNickname"',
        stack: "Error: LeakyNickname\n    at updateChild (children.ts:1:1)",
      });
    })({});
    const raw = log.raw();
    expect(raw).not.toMatch(
      /LeakyNickname|Failed query|params|child_profile|22P02|updateChild|children\.ts|invalid input syntax/u,
    );
  });

  it("writes NOTHING for the outcomes a handler reports itself", async () => {
    const log = captureLog();
    await withErrorBoundary(async () => notFoundError())({});
    await withErrorBoundary(async () => validationError({ nickname: "1–40" }))({});
    await withErrorBoundary(async () => ({ ok: true as const, data: 1 }))({});
    expect(log.lines()).toEqual([]);
  });

  it("writes nothing when a guard's Response passes through — that is a logged HTTP status, not a failure", async () => {
    const log = captureLog();
    await expect(
      withErrorBoundary(async (): Promise<never> => {
        throw new Response("{}", { status: 429 });
      })({}),
    ).rejects.toBeInstanceOf(Response);
    expect(log.lines()).toEqual([]);
  });
});

describe("withErrorBoundaryOr (the boundary for a handler that does not return an envelope)", () => {
  it("returns the handler's own result untouched, and writes nothing", async () => {
    type View = { id: number; kind: "ok" } | { kind: "unavailable" };
    const log = captureLog();
    const handled = withErrorBoundaryOr(
      async (ctx: { id: number }): Promise<View> => ({ id: ctx.id, kind: "ok" }),
      (): View => ({ kind: "unavailable" }),
    );
    expect(await handled({ id: 7 })).toEqual({ id: 7, kind: "ok" });
    expect(log.lines()).toEqual([]);
  });

  it("answers an unexpected exception with the handler's fail-closed value, after the line", async () => {
    const log = captureLog();
    const handled = withErrorBoundaryOr(
      async (): Promise<string | null> => {
        throw new TypeError("Cannot read properties of undefined (reading 'x')");
      },
      () => null,
    );
    expect(await handled({})).toBeNull();
    expect(log.lines()).toMatchObject([
      { event: "server_function.failed", code: "INTERNAL" },
    ]);
  });

  it("hands the fallback the SAME code the line carries", async () => {
    const seen: string[] = [];
    const handled = withErrorBoundaryOr(
      async (): Promise<never> => {
        throw { code: "08006" };
      },
      (code) => {
        seen.push(code);
        return "unavailable";
      },
    );
    expect(await handled({})).toBe("unavailable");
    expect(seen).toEqual(["DEPENDENCY_UNAVAILABLE"]);
  });

  it("lets the fallback throw a gate Response (a view that must fail closed with a status)", async () => {
    const gate = new Response('{"error":"digital_unavailable"}', { status: 503 });
    const handled = withErrorBoundaryOr(
      async (): Promise<{ kind: "ok" }> => {
        throw new Error("mirror read failed");
      },
      () => {
        throw gate;
      },
    );
    let thrown: unknown = null;
    try {
      await handled({});
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(gate);
  });

  it("rethrows a guard's Response untouched, without a line", async () => {
    const log = captureLog();
    const gate = new Response("{}", { status: 503 });
    const handled = withErrorBoundaryOr(
      async (): Promise<never> => {
        throw gate;
      },
      () => "unreachable",
    );
    await expect(handled({})).rejects.toBe(gate);
    expect(log.lines()).toEqual([]);
  });
});

describe("dependencyFailedSurfaceResponse (the gate view's fail-closed answer)", () => {
  const readiness = (patch: Partial<DigitalReadiness>): DigitalReadiness => ({
    mode: "selfhost",
    digitalEnabled: true,
    launchDisabled: false,
    configValid: true,
    ready: false,
    problems: [{ variable: "DATABASE_URL", detail: "database unreachable" }],
    checks: [{ name: "database", status: "fail", detail: "unreachable" }],
    ...patch,
  });

  it("is always 503 with the gate's JSON body and no-store", async () => {
    vi.mocked(getDigitalReadiness).mockResolvedValue(readiness({}));
    const response = await dependencyFailedSurfaceResponse("app");
    expect(response.status).toBe(503);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({ error: "digital_unavailable" });
  });

  it("stays 503 even when a fresh readiness still reads ready (the race it exists for)", async () => {
    vi.mocked(getDigitalReadiness).mockResolvedValue(
      readiness({ ready: true, problems: [], checks: [{ name: "database", status: "ok", detail: "ok" }] }),
    );
    const response = await dependencyFailedSurfaceResponse("app");
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: "digital_unavailable",
      detail: "digital dependencies are not ready",
      checks: [{ name: "database", status: "ok", detail: "ok" }],
    });
  });

  it("never answers 404 for a launch-disabled surface — a failure is a 503", async () => {
    vi.mocked(getDigitalReadiness).mockResolvedValue(
      readiness({ launchDisabled: true, problems: [] }),
    );
    const response = await dependencyFailedSurfaceResponse("app");
    expect(response.status).toBe(503);
    expect((await response.json()).error).toBe("digital_unavailable");
  });
});

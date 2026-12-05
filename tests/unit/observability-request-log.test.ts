// Request-logging helpers (issue #33; AC-16; FR-38; SPEC-002 §Observability
// "Logs"/"Tracing"). These functions decide what a request contributes to a
// log line: its id, its route TEMPLATE, its method. Every case plants
// CANARY data where a careless implementation would echo it — the path, an
// id segment, a date, a query token, a request header — and asserts it
// never reaches the line.
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  currentRequestContext,
  resetLogSink,
  runWithRequestContext,
  setLogSink,
} from "../../src/server/observability/logger";
import {
  beginRequest,
  levelForStatus,
  logHttpRequest,
  methodLabel,
  resolveRequestId,
  routeTemplateFor,
  statusClassOf,
} from "../../src/server/observability/request-log";
import { ROUTE_TEMPLATES } from "../../src/server/observability/events";

/** Values that must never appear on a log line. */
const CANARIES = [
  "2026-12-04",
  "3f2a1b0c-0000-4000-8000-000000000001",
  "Kq0zX9abcdefghijklmnopqrstuvwxyz",
  "alice.smith",
  "example.com",
  "BabyAda",
];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let lines: string[];

beforeEach(() => {
  lines = [];
  setLogSink((line) => {
    lines.push(line);
  });
});

afterEach(() => {
  resetLogSink();
});

describe("request ids (safe, never encoding request or user data)", () => {
  it("honours an inbound id only when it already is a canonical UUID, normalised to lower case", () => {
    expect(resolveRequestId("0F8A9B3C-5D2E-4F60-9A71-2B3C4D5E6F70")).toBe(
      "0f8a9b3c-5d2e-4f60-9a71-2b3c4d5e6f70",
    );
    expect(resolveRequestId("0f8a9b3c-5d2e-4f60-9a71-2b3c4d5e6f70")).toBe(
      "0f8a9b3c-5d2e-4f60-9a71-2b3c4d5e6f70",
    );
  });

  it("replaces anything else with a fresh UUID — and never reuses a byte of it", () => {
    const inbound = [
      "alice.smith@example.com",
      "BabyAda-2026-12-04",
      "Kq0zX9abcdefghijklmnopqrstuvwxyz",
      "0f8a9b3c-5d2e-4f60-9a71-2b3c4d5e6f70\n", // trailing newline
      "0f8a9b3c-5d2e-4f60-9a71-2b3c4d5e6f7", // 35 characters
      "0f8a9b3c-5d2e-4f60-9a71-2b3c4d5e6f700", // 37 characters
      "zf8a9b3c-5d2e-4f60-9a71-2b3c4d5e6f70", // non-hex
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.c2lnbmF0dXJl",
      "postgres://app:pw@db.internal/toddlebook",
      "password=hunter2-secret",
      "x",
      "",
      null,
      undefined,
    ];
    for (const value of inbound) {
      const id = resolveRequestId(value);
      expect(id, String(value)).toMatch(UUID);
      expect(id).not.toBe(value);
      for (const canary of [
        "alice",
        "BabyAda",
        "2026",
        "Kq0z",
        "eyJ",
        "hunter2",
        "toddlebook",
      ]) {
        expect(id).not.toContain(canary);
      }
    }
  });

  it("generates distinct ids", () => {
    const ids = new Set(
      Array.from({ length: 200 }, () => resolveRequestId(null)),
    );
    expect(ids.size).toBe(200);
  });
});

describe("route templates (labels are route templates, never raw paths)", () => {
  const cases: Array<[string, string]> = [
    ["/", "/"],
    ["/app", "/app"],
    ["/app/billing", "/app/billing"],
    ["/app/billing/extra", "other"],
    ["/app/billingx", "other"],
    ["/app/billing/", "other"],
    ["/app/settings", "/app/settings"],
    ["/app/settings/export", "/app/settings/export"],
    ["/app/settings/export/extra", "other"],
    ["/app/settings/exportx", "other"],
    ["/app/logs", "/app/logs"],
    ["/app/logs/2026-12-04", "/app/logs/$date"],
    ["/app/logs/2026-12-04/print", "/app/logs/$date/print"],
    ["/app/logs/print", "/app/logs/$date"],
    ["/app/logs/2026-12-04/print/x", "other"],
    ["/app/logs/2026-12-04/", "other"],
    ["/app/logs//print", "other"],
    ["/app/templates", "/app/templates"],
    [
      "/app/templates/3f2a1b0c-0000-4000-8000-000000000001",
      "/app/templates/$id",
    ],
    ["/app/templates/alice.smith%40example.com", "/app/templates/$id"],
    ["/app/templates/a/b", "other"],
    ["/sign-in", "/sign-in"],
    ["/sign-up", "/sign-up"],
    ["/forgot-password", "/forgot-password"],
    ["/reset-password", "/reset-password"],
    ["/verify-email", "/verify-email"],
    ["/sign-in/alice.smith%40example.com", "other"],
    ["/app/unknown", "other"],
    ["/app/", "other"],
    ["/marketing/withdraw", "/marketing/withdraw"],
    ["/marketing/withdraw/Kq0zX9abcdefghijklmnopqrstuvwxyz", "other"],
    ["/api/stripe/webhook", "/api/stripe/webhook"],
    ["/api/stripe/webhook/x", "other"],
    ["/api/auth", "/api/auth/*"],
    ["/api/auth/sign-in", "/api/auth/*"],
    ["/api/auth/alice.smith%40example.com", "/api/auth/*"],
    ["/healthz", "/healthz"],
    ["/readyz", "/readyz"],
    ["/_serverFn/createServerFn-alice.smith-0-1", "/_serverFn/$id"],
    ["/_serverFn/", "/_serverFn/$id"],
    ["/assets/index-B8mzXytI.js", "/assets/*"],
    ["/assets", "other"],
    ["/alice.smith%40example.com", "other"],
    ["/BabyAda", "other"],
    ["", "other"],
    ["//", "other"],
    ["/%E0%A4%A", "other"],
    ["/app/logs/../../etc/passwd", "other"],
  ];

  it.each(cases)("maps %j → %s", (pathname, template) => {
    expect(routeTemplateFor(pathname)).toBe(template);
  });

  it("only ever answers from the closed template set", () => {
    for (const [pathname] of cases) {
      expect(ROUTE_TEMPLATES).toContain(routeTemplateFor(pathname));
    }
  });

  it("never contains request data, whatever was placed in the path", () => {
    const paths = cases.map(([pathname]) => pathname);
    const hostile = [
      "/reset-password?token=Kq0zX9abcdefghijklmnopqrstuvwxyz",
      "/verify-email?email=alice.smith%40example.com",
      "/sign-in?return=%2Fapp%2Flogs%2F2026-12-04",
      "/app/billing?checkout=success&session_id=Kq0zX9abcdefghijklmnopqrstuvwxyz",
      "/BabyAda/2026-12-04/alice.smith%40example.com/Kq0zX9abcdefghijklmnopqrstuvwxyz",
    ];
    for (const path of [...paths, ...hostile]) {
      const template = routeTemplateFor(path);
      for (const canary of CANARIES) {
        expect(template, `${path} ⇒ ${template}`).not.toContain(canary);
      }
    }
  });
});

describe("method, status class and level", () => {
  it("labels known methods and reads anything else as OTHER", () => {
    expect(methodLabel("GET")).toBe("GET");
    expect(methodLabel("post")).toBe("POST");
    expect(methodLabel("HEAD")).toBe("HEAD");
    expect(methodLabel("PROPFIND")).toBe("OTHER");
    expect(methodLabel("alice.smith@example.com")).toBe("OTHER");
  });

  it("classes statuses and levels 5xx as error, 4xx as warn, the rest info", () => {
    expect(statusClassOf(200)).toBe("2xx");
    expect(statusClassOf(302)).toBe("3xx");
    expect(statusClassOf(404)).toBe("4xx");
    expect(statusClassOf(503)).toBe("5xx");
    expect(statusClassOf(99)).toBe("other");
    expect(statusClassOf(600)).toBe("other");
    expect([200, 204, 302, 304].map(levelForStatus)).toEqual([
      "info",
      "info",
      "info",
      "info",
    ]);
    expect([400, 401, 403, 404, 429].map(levelForStatus)).toEqual([
      "warn",
      "warn",
      "warn",
      "warn",
      "warn",
    ]);
    expect([500, 502, 503, 599].map(levelForStatus)).toEqual([
      "error",
      "error",
      "error",
      "error",
    ]);
  });
});

describe("beginRequest", () => {
  it("composes the scope from the request line only", () => {
    expect(
      beginRequest({
        method: "POST",
        pathname: "/app/logs/2026-12-04/print",
        inboundRequestId: "0F8A9B3C-5D2E-4F60-9A71-2B3C4D5E6F70",
      }),
    ).toEqual({
      requestId: "0f8a9b3c-5d2e-4f60-9a71-2b3c4d5e6f70",
      routeTemplate: "/app/logs/$date/print",
      method: "POST",
    });
  });

  it("leaves no trace of a hostile path or hostile header", () => {
    const scope = beginRequest({
      method: "GET",
      pathname: "/app/templates/alice.smith%40example.com",
      inboundRequestId: "BabyAda postgres://app:pw@db.internal/toddlebook",
    });
    expect(scope.routeTemplate).toBe("/app/templates/$id");
    expect(scope.requestId).toMatch(UUID);
    expect(JSON.stringify(scope)).not.toMatch(
      /alice|BabyAda|db\.internal|toddlebook/,
    );
  });
});

describe("logHttpRequest", () => {
  const scope = beginRequest({
    method: "GET",
    pathname: "/readyz",
    inboundRequestId: null,
  });

  it("writes the terminal line with the SPEC fields and the status-derived level", () => {
    logHttpRequest({ context: scope, status: 503, durationMs: 8.4 });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      level: "error",
      event: "http.request",
      request_id: scope.requestId,
      route_template: "/readyz",
      method: "GET",
      status: 503,
      status_class: "5xx",
      duration_ms: 8,
    });
  });

  it("rounds the duration, never below zero", () => {
    logHttpRequest({ context: scope, status: 200, durationMs: -3.6 });
    logHttpRequest({ context: scope, status: 200, durationMs: 0.5 });
    expect(lines.map((line) => JSON.parse(line).duration_ms)).toEqual([0, 1]);
  });

  it("clamps an out-of-range status into the valid HTTP range", () => {
    logHttpRequest({ context: scope, status: 700, durationMs: 1 });
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      status: 599,
      status_class: "5xx",
      level: "error",
    });
  });

  it("carries the request scope of the async context it runs in", () => {
    const other = beginRequest({
      method: "POST",
      pathname: "/sign-in",
      inboundRequestId: null,
    });
    runWithRequestContext(other, () => {
      expect(currentRequestContext()).toBe(other);
      logHttpRequest({ context: other, status: 302, durationMs: 2 });
    });
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      request_id: other.requestId,
      route_template: "/sign-in",
      method: "POST",
      status: 302,
      level: "info",
    });
  });
});

// The request-logging middleware (issue #33; AC-16; FR-38; SPEC-002
// §Observability "Logs"/"Tracing"). Two levels:
//
// 1. the middleware function driven directly against h3 mock events —
//    which status it records for every downstream outcome, that it returns
//    / rethrows the downstream result untouched, and that it never breaks a
//    request;
// 2. the same middleware mounted in a REAL h3 app — proving the echoed
//    `x-request-id` actually reaches the wire for plain bodies, for
//    returned responses below and above 400, and for thrown errors (h3
//    merges different header buckets per outcome).
import {
  afterEach,
  beforeEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  H3,
  HTTPError,
  mockEvent,
  setResponseStatus,
  type H3Event,
} from "nitro/h3";

import {
  logEvent,
  resetLogSink,
  setLogSink,
} from "../../src/server/observability/logger";

const MIDDLEWARE = "../../src/server/handlers/request-log-middleware";
const HEADER = "x-request-id";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Middleware = (event: H3Event, next: () => unknown) => unknown;

let lines: string[];
let bootLines: string[];
let middleware: Middleware;

const parsed = () =>
  lines.map((line) => JSON.parse(line) as Record<string, unknown>);
const last = () => parsed().at(-1) as Record<string, unknown>;

beforeAll(async () => {
  // The sink is installed BEFORE the module loads: importing it is server
  // start, which writes the boot line.
  bootLines = [];
  setLogSink((line) => {
    bootLines.push(line);
  });
  middleware = (await import(MIDDLEWARE)).default as Middleware;
});

beforeEach(() => {
  lines = [];
  setLogSink((line) => {
    lines.push(line);
  });
});

afterEach(() => {
  resetLogSink();
});

function eventFor(path: string, init: RequestInit = {}): H3Event {
  return mockEvent(`http://toddlebook.test${path}`, init);
}

describe("boot line", () => {
  it("writes app.started exactly once per process — a second evaluation adds nothing", async () => {
    expect(bootLines).toHaveLength(1);
    expect(JSON.parse(bootLines[0] as string)).toMatchObject({
      event: "app.started",
      level: "info",
      mode: "unknown",
      request_id: null,
      digital_enabled: false,
      launch_disabled: false,
      config_problems: [
        "DEPLOYMENT_MODE: not set; the digital surface is disabled",
      ],
    });
    // Evaluating the module again (as a second bundled copy would) must not
    // write a second boot line.
    vi.resetModules();
    bootLines = [];
    await import(MIDDLEWARE);
    expect(bootLines).toHaveLength(0);
  });
});

describe("status recorded per downstream outcome (mock events)", () => {
  it("plain body with an explicit status → that status; the body is returned as is", async () => {
    const event = eventFor("/readyz");
    const result = await middleware(event, () => {
      setResponseStatus(event, 503);
      return { status: "unavailable" };
    });
    expect(result).toEqual({ status: "unavailable" });
    expect(lines).toHaveLength(1);
    expect(last()).toMatchObject({
      event: "http.request",
      status: 503,
      status_class: "5xx",
      level: "error",
      route_template: "/readyz",
      method: "GET",
      request_id: expect.stringMatching(UUID),
    });
    expect(event.res.headers.get(HEADER)).toBe(last().request_id);
    expect(event.res.errHeaders.get(HEADER)).toBe(last().request_id);
  });

  it("plain body without a status → 200", async () => {
    await middleware(eventFor("/healthz"), () => ({ status: "ok" }));
    expect(last()).toMatchObject({
      status: 200,
      level: "info",
      duration_ms: expect.any(Number),
    });
  });

  it("a returned Response → its own status, and the very same object downstream", async () => {
    const response = new Response("nope", { status: 404 });
    const result = await middleware(eventFor("/app/xyz"), () => response);
    expect(result).toBe(response);
    expect(last()).toMatchObject({
      status: 404,
      level: "warn",
      route_template: "other",
    });
  });

  it("a redirect Response → 302", async () => {
    await middleware(eventFor("/app"), () =>
      Response.redirect("http://toddlebook.test/sign-in", 302),
    );
    expect(last()).toMatchObject({
      status: 302,
      level: "info",
      route_template: "/app",
    });
  });

  it("unhandled (no route) → 404", async () => {
    expect(
      await middleware(eventFor("/nowhere"), () => undefined),
    ).toBeUndefined();
    expect(last()).toMatchObject({ status: 404, level: "warn" });
  });

  it("a thrown HTTPError → its status, rethrown unchanged", async () => {
    const error = new HTTPError({ status: 403, message: "forbidden" });
    const event = eventFor("/_serverFn/createServerFn-0-1", { method: "POST" });
    // The middleware rethrows synchronously, exactly as the downstream
    // threw — h3's request loop turns that into the error response.
    await expect(async () =>
      middleware(event, () => {
        throw error;
      }),
    ).rejects.toBe(error);
    expect(last()).toMatchObject({
      status: 403,
      level: "warn",
      route_template: "/_serverFn/$id",
      method: "POST",
    });
  });

  it("a thrown Response (how the guards fail closed) → its status, rethrown", async () => {
    const thrown = new Response(JSON.stringify({ ok: false }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "600" },
    });
    await expect(async () =>
      middleware(eventFor("/sign-in"), () => {
        throw thrown;
      }),
    ).rejects.toBe(thrown);
    expect(last()).toMatchObject({ status: 429, level: "warn" });
  });

  it("a rejected async downstream and a plain Error → 500", async () => {
    await expect(
      middleware(eventFor("/app"), async () => {
        throw new Error("database gone");
      }),
    ).rejects.toThrow("database gone");
    expect(last()).toMatchObject({ status: 500, level: "error" });
    expect(lines.join()).not.toContain("database gone");
  });
});

describe("request scope and ids", () => {
  it("correlates every event logged downstream by the same request id, terminal line last", async () => {
    const event = eventFor("/sign-in", { method: "POST" });
    await middleware(event, async () => {
      logEvent("auth.signin_failed", { reason: "invalid_credentials" });
      logEvent("entitlement.denied", { surface: "sign_in", access: "locked" });
      return { ok: false };
    });
    const ids = new Set(parsed().map((record) => record.request_id));
    expect(ids.size).toBe(1);
    expect(parsed().map((record) => record.event)).toEqual([
      "auth.signin_failed",
      "entitlement.denied",
      "http.request",
    ]);
    expect(
      parsed().every(
        (record) =>
          record.route_template === "/sign-in" && record.method === "POST",
      ),
    ).toBe(true);
  });

  it("honours an inbound canonical UUID and echoes it", async () => {
    const event = eventFor("/", {
      headers: { [HEADER]: "0F8A9B3C-5D2E-4F60-9A71-2B3C4D5E6F70" },
    });
    await middleware(event, () => "ok");
    expect(last().request_id).toBe("0f8a9b3c-5d2e-4f60-9a71-2b3c4d5e6f70");
    expect(event.res.headers.get(HEADER)).toBe(
      "0f8a9b3c-5d2e-4f60-9a71-2b3c4d5e6f70",
    );
  });

  it("replaces a hostile inbound id and logs none of it", async () => {
    const event = eventFor("/", {
      headers: { [HEADER]: "alice.smith@example.com password=hunter2-secret" },
    });
    await middleware(event, () => "ok");
    expect(last().request_id).toMatch(UUID);
    expect(event.res.headers.get(HEADER)).toBe(last().request_id);
    for (const canary of ["alice", "hunter2", "example.com"]) {
      expect(lines.join()).not.toContain(canary);
      expect(event.res.headers.get(HEADER)).not.toContain(canary);
    }
  });

  it("leaves no canary from the path, the query or other headers on any line", async () => {
    const event = eventFor(
      "/reset-password?token=Kq0zX9abcdefghijklmnopqrstuvwxyz",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "user-agent": "BabyAda/2019-07-15 alice.smith@example.com",
          cookie: "better-auth.session_token=postgres://app:pw@db.internal/t",
          referer: "https://toddlebook.test/app/logs/2019-07-15",
        },
      },
    );
    await middleware(event, () => new Response(null, { status: 302 }));
    expect(lines).toHaveLength(1);
    expect(last()).toMatchObject({
      route_template: "/reset-password",
      method: "POST",
      status: 302,
    });
    for (const canary of [
      "Kq0zX9",
      "BabyAda",
      "2019-07-15",
      "alice.smith",
      "example.com",
      "session_token",
      "db.internal",
      "toddlebook.test",
    ]) {
      expect(lines[0], canary).not.toContain(canary);
    }
  });
});

describe("observability never changes a response", () => {
  it("returns the downstream value even when the sink throws", async () => {
    setLogSink(() => {
      throw new Error("EPIPE");
    });
    const event = eventFor("/app");
    const result = await middleware(event, () => ({ ok: true }));
    expect(result).toEqual({ ok: true });
    expect(event.res.headers.get(HEADER)).toMatch(UUID);
  });

  it("runs the request unlogged when the request line itself is unusable", async () => {
    const broken = {
      req: {
        get method() {
          throw new Error("unreadable");
        },
        headers: new Headers(),
      },
      url: new URL("http://toddlebook.test/"),
      context: {},
    } as unknown as H3Event;
    expect(await middleware(broken, () => "served")).toBe("served");
    expect(lines).toHaveLength(0);
  });
});

describe("mounted in a real h3 app — the echoed id reaches the wire for every outcome", () => {
  function app(handler: (event: H3Event) => unknown): H3 {
    const app = new H3({ silent: true });
    app.use(middleware as never);
    app.all("/**", handler as never);
    return app;
  }

  it.each([
    ["plain body", 200, () => ({ status: "ok" })],
    [
      "status set on the event",
      503,
      (event: H3Event) => {
        setResponseStatus(event, 503);
        return { status: "unavailable" };
      },
    ],
    [
      "returned Response below 400",
      302,
      () => Response.redirect("http://toddlebook.test/x", 302),
    ],
    [
      "returned Response at 400",
      403,
      () => new Response("no", { status: 403 }),
    ],
    [
      "returned Response at 500",
      503,
      () => new Response("no", { status: 503 }),
    ],
    [
      "thrown HTTPError",
      404,
      () => {
        throw new HTTPError({ status: 404, message: "not found" });
      },
    ],
    [
      "thrown plain Error",
      500,
      () => {
        throw new Error("boom");
      },
    ],
  ])("%s → %i", async (_label, status, handler) => {
    lines = [];
    const response = await app(handler).request(
      "http://toddlebook.test/healthz",
    );
    expect(response.status).toBe(status);
    const id = response.headers.get(HEADER);
    expect(id).toMatch(UUID);
    expect(lines).toHaveLength(1);
    expect(last()).toMatchObject({ status, request_id: id });
  });

  it("HEAD and unknown methods carry the id too", async () => {
    for (const method of ["HEAD", "PROPFIND"]) {
      lines = [];
      const response = await app(() => "x").request("http://toddlebook.test/", {
        method,
      });
      expect(response.headers.get(HEADER)).toMatch(UUID);
      expect(last().method).toBe(method === "HEAD" ? "HEAD" : "OTHER");
    }
  });
});

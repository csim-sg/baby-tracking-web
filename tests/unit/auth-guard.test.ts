// Unit tests for the authorization boundary's request-context paths
// (issue #35; TR-13 critical-module coverage; AC-02 authz; FR-26/FR-40/
// FR-44 fail-closed). Covers what the integration suite cannot reach
// deterministically: the surface gate's throw paths for every readiness
// shape (including cloud-only billing/webhook surfaces outside cloud
// mode), the peer-address fallback of the rate-limit client IP, and the
// live-header read when the framework context is absent or malformed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-start/server", () => ({
  getRequest: vi.fn(),
  getRequestHeader: vi.fn(),
  setResponseHeader: vi.fn(),
  setResponseHeaders: vi.fn(),
  setResponseStatus: vi.fn(),
}));
vi.mock("../../src/server/readiness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/server/readiness")>()),
  getDigitalReadiness: vi.fn(),
}));

import {
  getRequest,
  getRequestHeader,
  setResponseStatus,
} from "@tanstack/react-start/server";
import {
  getDigitalReadiness,
  type DigitalReadiness,
} from "../../src/server/readiness";
import {
  clientIpForRateLimit,
  throwUnlessSurfaceReady,
} from "../../src/server/auth/guard";
import { liveRequestHeaders } from "../../src/server/auth/origin";

const readiness = (patch: Partial<DigitalReadiness>): DigitalReadiness => ({
  mode: "selfhost",
  digitalEnabled: true,
  launchDisabled: false,
  configValid: true,
  ready: true,
  problems: [],
  checks: [{ name: "database", status: "ok", detail: "ok" }],
  ...patch,
});

async function thrownResponse(promise: Promise<unknown>): Promise<Response> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Response) return error;
    throw error;
  }
  throw new Error("expected the gate to throw a Response");
}

const savedHops = process.env.TRUST_PROXY_HOPS;
beforeEach(() => {
  delete process.env.TRUST_PROXY_HOPS;
});
afterEach(() => {
  vi.mocked(getRequest).mockReset();
  vi.mocked(getRequestHeader).mockReset();
  vi.mocked(setResponseStatus).mockReset();
  if (savedHops === undefined) delete process.env.TRUST_PROXY_HOPS;
  else process.env.TRUST_PROXY_HOPS = savedHops;
});

describe("throwUnlessSurfaceReady (fail-closed surface gate)", () => {
  it("returns for a ready app surface and for cloud billing/webhook in cloud mode", async () => {
    vi.mocked(getDigitalReadiness).mockResolvedValue(readiness({}));
    await expect(throwUnlessSurfaceReady("app")).resolves.toBeUndefined();
    vi.mocked(getDigitalReadiness).mockResolvedValue(
      readiness({ mode: "cloud" }),
    );
    await expect(throwUnlessSurfaceReady("billing")).resolves.toBeUndefined();
    await expect(throwUnlessSurfaceReady("webhook")).resolves.toBeUndefined();
    expect(setResponseStatus).not.toHaveBeenCalled();
  });

  it("throws the 503 gate response naming the problem when not ready", async () => {
    vi.mocked(getDigitalReadiness).mockResolvedValue(
      readiness({
        ready: false,
        problems: [
          { variable: "DATABASE_URL", detail: "database unreachable" },
        ],
      }),
    );
    const response = await thrownResponse(throwUnlessSurfaceReady("app"));
    expect(response.status).toBe(503);
    expect(setResponseStatus).toHaveBeenCalledWith(503);
    expect(await response.json()).toMatchObject({
      error: "digital_unavailable",
      detail: "DATABASE_URL: database unreachable",
    });
  });

  it("throws 404 for a launch-disabled surface even when every check passes", async () => {
    vi.mocked(getDigitalReadiness).mockResolvedValue(
      readiness({ mode: "cloud", launchDisabled: true }),
    );
    const response = await thrownResponse(throwUnlessSurfaceReady("auth"));
    expect(response.status).toBe(404);
    expect(setResponseStatus).toHaveBeenCalledWith(404);
  });

  it("never serves billing or webhook outside cloud mode, even when self-host is ready", async () => {
    for (const mode of ["selfhost", null] as const) {
      vi.mocked(getDigitalReadiness).mockResolvedValue(readiness({ mode }));
      for (const surface of ["billing", "webhook"] as const) {
        const response = await thrownResponse(throwUnlessSurfaceReady(surface));
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ error: "not_found" });
      }
    }
  });
});

describe("clientIpForRateLimit (trusted-proxy model, default zero hops)", () => {
  it("prefers the server context peer address and ignores X-Forwarded-For", () => {
    vi.mocked(getRequest).mockReturnValue({
      context: { clientAddress: "10.0.0.7" },
      ip: "10.0.0.8",
    } as never);
    vi.mocked(getRequestHeader).mockReturnValue("203.0.113.9");
    expect(clientIpForRateLimit()).toBe("10.0.0.7");
  });

  it("falls back to the request ip when the context carries no peer", () => {
    vi.mocked(getRequest).mockReturnValue({ ip: "10.0.0.8" } as never);
    vi.mocked(getRequestHeader).mockReturnValue(undefined);
    expect(clientIpForRateLimit()).toBe("10.0.0.8");
  });
});

describe("liveRequestHeaders (origin guard input)", () => {
  it("returns the live Headers of the framework request", () => {
    const headers = new Headers({ origin: "https://toddlebook.example" });
    vi.mocked(getRequest).mockReturnValue({ headers } as never);
    expect(liveRequestHeaders()).toBe(headers);
  });

  it("is null when the request has no Headers instance or no context exists", () => {
    vi.mocked(getRequest).mockReturnValue({
      headers: { origin: "x" },
    } as never);
    expect(liveRequestHeaders()).toBeNull();
    vi.mocked(getRequest).mockReturnValue(undefined as never);
    expect(liveRequestHeaders()).toBeNull();
    vi.mocked(getRequest).mockImplementation(() => {
      throw new Error("no request context");
    });
    expect(liveRequestHeaders()).toBeNull();
  });
});

// Unit tests for the GET /app/settings/export request core (issue #35;
// TR-13 critical-module coverage; AC-02 export/authz; FR-11/FR-33/FR-35;
// SPEC §Error Handling "Export too large or generation failure"). Readiness,
// session, entitlement and serializer are replaced so the locked denial, the
// handler-level 413 and the 503 generation failure run without a 32 MB
// fixture or a database; tests/integration/export.test.ts proves the 200,
// 401 and gate paths against the real session and schema.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/server/readiness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/server/readiness")>()),
  getDigitalReadiness: vi.fn(),
}));
vi.mock("../../src/server/auth/instance", () => ({
  getAuthInstance: vi.fn(),
}));
vi.mock("../../src/server/billing/entitlement", () => ({
  requireSettingsAccess: vi.fn(),
}));
vi.mock("../../src/server/care/export", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/server/care/export")>()),
  serializeOwnerExport: vi.fn(),
}));

import { getAuthInstance } from "../../src/server/auth/instance";
import { requireSettingsAccess } from "../../src/server/billing/entitlement";
import { serializeOwnerExport } from "../../src/server/care/export";
import exportHandler, {
  handleExportRequest,
} from "../../src/server/handlers/export";
import { forbiddenError } from "../../src/server/envelope";
import {
  resetLogSink,
  setLogSink,
} from "../../src/server/observability/logger";
import {
  getDigitalReadiness,
  type DigitalReadiness,
} from "../../src/server/readiness";

const READY: DigitalReadiness = {
  mode: "cloud",
  digitalEnabled: true,
  launchDisabled: false,
  configValid: true,
  ready: true,
  problems: [],
  checks: [],
};
const SESSION = { user: { id: "owner-fixture", email: "owner@test.example" } };

let events: string[];
let getSession: ReturnType<typeof vi.fn>;

beforeEach(() => {
  events = [];
  setLogSink((line) => events.push(String(JSON.parse(line).event)));
  vi.mocked(getDigitalReadiness).mockResolvedValue(READY);
  getSession = vi.fn().mockResolvedValue(SESSION);
  vi.mocked(getAuthInstance).mockReturnValue({ api: { getSession } } as never);
  vi.mocked(requireSettingsAccess).mockResolvedValue(null);
});
afterEach(() => {
  vi.resetAllMocks();
  resetLogSink();
});

describe("handleExportRequest (entitlement and failure outcomes)", () => {
  it("a locked account gets the 403 envelope and the serializer is never called", async () => {
    vi.mocked(requireSettingsAccess).mockResolvedValue(
      forbiddenError("This account no longer has subscription access."),
    );
    const response = await handleExportRequest("GET", new Headers());
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-disposition")).toBeNull();
    expect(await response.json()).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });
    expect(requireSettingsAccess).toHaveBeenCalledWith("owner-fixture");
    expect(serializeOwnerExport).not.toHaveBeenCalled();
  });

  it("an over-cap document is a complete 413, never a truncated file", async () => {
    vi.mocked(serializeOwnerExport).mockResolvedValue({
      ok: false,
      reason: "too_large",
      bytes: 40_000_000,
    });
    const response = await handleExportRequest("GET", new Headers());
    expect(response.status).toBe(413);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-disposition")).toBeNull();
    expect(await response.json()).toMatchObject({
      error: "export_too_large",
      limit_bytes: 33_554_432,
    });
    expect(serializeOwnerExport).toHaveBeenCalledWith(
      "owner-fixture",
      "owner@test.example",
    );
    expect(events).toEqual(["export.too_large"]);
  });

  it("a serializer failure is a 503 with a stable event and no partial body", async () => {
    vi.mocked(serializeOwnerExport).mockRejectedValue(
      new Error('relation "care_entry" does not exist'),
    );
    const response = await handleExportRequest("GET", new Headers());
    expect(response.status).toBe(503);
    const text = await response.text();
    expect(text).not.toContain("care_entry");
    expect(JSON.parse(text)).toMatchObject({ error: "export_failed" });
    expect(events).toEqual(["export.failed"]);
  });
});

describe("nitro event wiring", () => {
  it("passes the event method and headers to the request core", async () => {
    const response = await exportHandler({
      req: { method: "DELETE", headers: new Headers() },
    } as never);
    expect((response as Response).status).toBe(405);
  });

  it("treats a missing method as GET", async () => {
    getSession.mockResolvedValue(null);
    const response = await exportHandler({
      req: { headers: new Headers() },
    } as never);
    expect((response as Response).status).toBe(401);
  });
});

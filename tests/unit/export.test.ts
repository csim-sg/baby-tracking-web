// Unit tests for the JSON export serializer and endpoint responses
// (issue #28; SPEC §Contracts → Export v1; §Server operations
// `account.export`; FR-35; TR-13 "critical export-serialization modules").
// Pure: no DB, no browser. The DB-backed round-trip/owner-isolation and the
// built-server HTTP behavior live in tests/integration/export.test.ts and
// scripts/e2e/export.mjs; this file pins the CONTRACT shape itself.
import { afterEach, describe, expect, it } from "vitest";

import {
  buildExportDocument,
  compareChildren,
  compareEntries,
  compareLogs,
  compareTemplates,
  EXPORT_BYTE_LIMIT,
  EXPORT_TOO_LARGE_MESSAGE,
  exportFilename,
  serializeExportDocument,
  toExportChild,
  toExportEntry,
  toExportLog,
  toExportTemplate,
  type ExportDocument,
} from "../../src/server/care/export";
import {
  exportDownloadHeaders,
  exportFailureResponse,
  EXPORT_JSON_HEADERS,
  handleExportRequest,
  methodNotAllowedResponse,
  tooLargeResponse,
  unauthenticatedResponse,
} from "../../src/server/handlers/export";

// Deterministic shapes (no env dependence in the pure serializer; env is
// shaped only in the endpoint-response tests below and restored after).
const T0 = new Date("2026-01-02T03:04:05.000Z");

type ChildRow = { id: string; nickname: string; createdAt: Date };
type TemplateRow = {
  id: string;
  name: string;
  config: unknown;
  createdAt: Date;
  updatedAt: Date;
};
type LogRow = {
  id: string;
  childId: string;
  logDate: unknown;
  configSnapshot: unknown;
};
type EntryRow = {
  id: string;
  dayLogId: string;
  itemIndex: number;
  itemLabel: string;
  occurredTime: string;
  value: string | null;
  note: string | null;
  createdAt: Date;
};

function childRow(overrides: Partial<ChildRow> = {}): ChildRow {
  return {
    id: overrides.id ?? "00000000-0000-4000-8000-00000000000a",
    nickname: overrides.nickname ?? "Ada",
    createdAt: overrides.createdAt ?? T0,
  };
}

function templateRow(overrides: Partial<TemplateRow> = {}): TemplateRow {
  return {
    id: overrides.id ?? "00000000-0000-4000-8000-00000000000b",
    name: overrides.name ?? "Night kit",
    config: overrides.config ?? validConfig(),
    createdAt: overrides.createdAt ?? T0,
    updatedAt: overrides.updatedAt ?? T0,
  };
}

function logRow(overrides: Partial<LogRow> = {}): LogRow {
  return {
    id: overrides.id ?? "00000000-0000-4000-8000-00000000000c",
    childId: overrides.childId ?? "00000000-0000-4000-8000-00000000000a",
    logDate: overrides.logDate ?? "2026-01-02",
    configSnapshot: overrides.configSnapshot ?? validConfig(),
  };
}

function entryRow(overrides: Partial<EntryRow> = {}): EntryRow {
  return {
    id: overrides.id ?? "00000000-0000-4000-8000-00000000000d",
    dayLogId: overrides.dayLogId ?? "00000000-0000-4000-8000-00000000000c",
    itemIndex: overrides.itemIndex ?? 0,
    itemLabel: overrides.itemLabel ?? "Diaper",
    occurredTime: overrides.occurredTime ?? "08:15:00",
    value: overrides.value === undefined ? null : overrides.value,
    note: overrides.note === undefined ? null : overrides.note,
    createdAt: overrides.createdAt ?? T0,
  };
}

function validConfig() {
  return {
    version: 1,
    mainLanguage: "English",
    subLanguage: "中文",
    daysPerPage: 1,
    items: [{ label: "Diaper", translation: null, icon: "Baby" }],
  };
}

function minimalDocument(): ExportDocument {
  return buildExportDocument({
    accountEmail: "owner@example.com",
    children: [childRow()],
    templates: [templateRow()],
    logs: [
      logRow({
        id: "00000000-0000-4000-8000-00000000000c",
        childId: "00000000-0000-4000-8000-00000000000a",
      }),
    ],
    entries: [entryRow({ dayLogId: "00000000-0000-4000-8000-00000000000c" })],
  });
}

const utf8 = new TextEncoder();

describe("Export v1 contract shape (D2/D3)", () => {
  it("carries exactly the contract keys, in contract order, at every level", () => {
    const document = minimalDocument();
    expect(Object.keys(document)).toEqual([
      "schema_version",
      "exported_at",
      "account",
      "children",
      "templates",
      "logs",
    ]);
    expect(document.schema_version).toBe(1);
    expect(document.exported_at).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    );
    expect(Object.keys(document.account)).toEqual(["email"]);
    expect(document.account.email).toBe("owner@example.com");
    expect(Object.keys(document.children[0])).toEqual([
      "id",
      "nickname",
      "created_at",
    ]);
    expect(Object.keys(document.templates[0])).toEqual([
      "id",
      "name",
      "config",
      "created_at",
      "updated_at",
    ]);
    expect(Object.keys(document.logs[0])).toEqual([
      "id",
      "child_id",
      "log_date",
      "config_snapshot",
      "entries",
    ]);
    expect(Object.keys(document.logs[0].entries[0])).toEqual([
      "id",
      "item_index",
      "item_label",
      "occurred_time",
      "value",
      "note",
      "created_at",
    ]);
  });

  it("normalizes occurred_time to HH:MM and preserves null value/note (D3)", () => {
    const document = buildExportDocument({
      accountEmail: "owner@example.com",
      children: [],
      templates: [],
      logs: [logRow()],
      entries: [
        entryRow({ occurredTime: "08:15:00", value: null, note: null }),
        entryRow({
          id: "00000000-0000-4000-8000-00000000000e",
          occurredTime: "23:59:59",
          value: "wet-heavy",
          note: "after feed",
        }),
      ],
    });
    const entries = document.logs[0].entries;
    expect(entries.map((entry) => entry.occurred_time)).toEqual([
      "08:15",
      "23:59",
    ]);
    expect(entries[0].value).toBeNull();
    expect(entries[0].note).toBeNull();
    expect(entries[1].value).toBe("wet-heavy");
    expect(entries[1].note).toBe("after feed");
    // log_date reads as a plain YYYY-MM-DD string (D3).
    expect(document.logs[0].log_date).toBe("2026-01-02");
  });

  it("serializes to bytes that parse back to the same document", () => {
    const document = minimalDocument();
    const serialized = serializeExportDocument(document);
    expect(serialized.ok).toBe(true);
    if (!serialized.ok) return;
    expect(JSON.parse(serialized.body)).toEqual(document);
    expect(serialized.bytes).toBe(utf8.encode(serialized.body).length);
  });
});

describe("D4 deterministic ordering", () => {
  it("orders children by (created_at, id) ascending", () => {
    const early = childRow({
      id: "00000000-0000-4000-8000-000000000001",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    const tieA = childRow({
      id: "00000000-0000-4000-8000-000000000002",
      nickname: "Bo",
      createdAt: T0,
    });
    const tieB = childRow({
      id: "00000000-0000-4000-8000-000000000000",
      nickname: "Cy",
      createdAt: T0,
    });
    const late = childRow({
      id: "00000000-0000-4000-8000-000000000003",
      nickname: "Dee",
      createdAt: new Date("2026-03-01T00:00:00.000Z"),
    });
    const document = buildExportDocument({
      accountEmail: "o@example.com",
      children: [late, tieB, early, tieA],
      templates: [],
      logs: [],
      entries: [],
    });
    expect(document.children.map((child) => child.nickname)).toEqual([
      "Ada",
      "Cy",
      "Bo",
      "Dee",
    ]);
    // The comparator alone agrees (unit-pinned for tie-breaks).
    expect(compareChildren(toExportChild(tieA), toExportChild(tieB))).toBe(1);
    expect(compareChildren(toExportChild(tieB), toExportChild(tieA))).toBe(-1);
  });

  it("orders templates by (created_at, id) and logs by (log_date, id)", () => {
    const t1 = templateRow({
      id: "00000000-0000-4000-8000-000000000001",
      name: "First",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    const t2 = templateRow({
      id: "00000000-0000-4000-8000-000000000000",
      name: "Tie",
    });
    const lOld = logRow({
      id: "00000000-0000-4000-8000-000000000002",
      logDate: "2026-01-01",
    });
    const lTieB = logRow({
      id: "00000000-0000-4000-8000-000000000004",
      logDate: "2026-01-02",
    });
    const lTieA = logRow({
      id: "00000000-0000-4000-8000-000000000003",
      logDate: "2026-01-02",
    });
    const lNew = logRow({
      id: "00000000-0000-4000-8000-000000000005",
      logDate: "2026-02-01",
    });
    const document = buildExportDocument({
      accountEmail: "o@example.com",
      children: [],
      templates: [t2, t1],
      logs: [lNew, lTieB, lOld, lTieA],
      entries: [],
    });
    expect(document.templates.map((template) => template.name)).toEqual([
      "First",
      "Tie",
    ]);
    expect(document.logs.map((log) => log.id)).toEqual([
      "00000000-0000-4000-8000-000000000002",
      "00000000-0000-4000-8000-000000000003",
      "00000000-0000-4000-8000-000000000004",
      "00000000-0000-4000-8000-000000000005",
    ]);
    expect(compareLogs(toExportLog(lTieA, []), toExportLog(lTieB, []))).toBe(
      -1,
    );
    expect(compareTemplates(toExportTemplate(t2), toExportTemplate(t1))).toBe(
      1,
    );
  });

  it("orders entries by (occurred_time, id) within each log", () => {
    const e1 = entryRow({
      id: "00000000-0000-4000-8000-000000000001",
      occurredTime: "09:30:00",
    });
    const e2 = entryRow({
      id: "00000000-0000-4000-8000-000000000002",
      occurredTime: "08:15:00",
    });
    const e3 = entryRow({
      id: "00000000-0000-4000-8000-000000000000",
      occurredTime: "08:15:00",
    });
    const document = buildExportDocument({
      accountEmail: "o@example.com",
      children: [],
      templates: [],
      logs: [logRow()],
      entries: [e1, e2, e3],
    });
    expect(document.logs[0].entries.map((entry) => entry.id)).toEqual([
      "00000000-0000-4000-8000-000000000000",
      "00000000-0000-4000-8000-000000000002",
      "00000000-0000-4000-8000-000000000001",
    ]);
    expect(compareEntries(toExportEntry(e2), toExportEntry(e3))).toBe(1);
  });

  it("keeps entries under their own log and gives entryless logs an empty array", () => {
    const logA = logRow({
      id: "00000000-0000-4000-8000-000000000001",
      logDate: "2026-01-01",
    });
    const logB = logRow({
      id: "00000000-0000-4000-8000-000000000002",
      logDate: "2026-01-02",
    });
    const document = buildExportDocument({
      accountEmail: "o@example.com",
      children: [],
      templates: [],
      logs: [logA, logB],
      entries: [entryRow({ dayLogId: "00000000-0000-4000-8000-000000000002" })],
    });
    expect(document.logs[0].entries).toEqual([]);
    expect(document.logs[1].entries).toHaveLength(1);
  });
});

describe("D5 verbatim deep copies", () => {
  it("exports config/config_snapshot verbatim, isolated from the source rows", () => {
    const config = validConfig();
    const snapshot = validConfig();
    const row = templateRow({ config });
    const log = logRow({ configSnapshot: snapshot });
    const document = buildExportDocument({
      accountEmail: "o@example.com",
      children: [],
      templates: [row],
      logs: [log],
      entries: [],
    });
    expect(document.templates[0].config).toEqual(config);
    expect(document.logs[0].config_snapshot).toEqual(snapshot);
    // Mutating the SOURCE rows after the build must not change the document…
    (config.items as unknown[]).push({ label: "X" });
    (snapshot.items as unknown[]).push({ label: "Y" });
    expect((document.templates[0].config as typeof config).items).toHaveLength(
      1,
    );
    expect(
      (document.logs[0].config_snapshot as typeof snapshot).items,
    ).toHaveLength(1);
    // …and mutating the DOCUMENT must not write back into the rows (D5 deep
    // copy — the response can never alias a mutable query object).
    (document.templates[0].config as { items: unknown[] }).items.push({
      label: "Z",
    });
    expect(config.items).toHaveLength(2);
    // An unusual stored value is copied exactly as stored — not re-validated,
    // not dropped (D5; contrast logs.get, which revalidates to render).
    const odd = { any: ["json", 1, null, true] };
    const oddDocument = buildExportDocument({
      accountEmail: "o@example.com",
      children: [],
      templates: [],
      logs: [logRow({ configSnapshot: odd })],
      entries: [],
    });
    expect(oddDocument.logs[0].config_snapshot).toEqual(odd);
    // An absent stored value exports as JSON null, never as a dropped key.
    const absent = toExportLog({ ...logRow(), configSnapshot: undefined }, []);
    expect(absent).toHaveProperty("config_snapshot", null);
  });

  it("ordering comparators report identical keys as equal", () => {
    const child = toExportChild(childRow({}));
    expect(compareChildren(child, { ...child })).toBe(0);
  });
});

describe("D7 byte cap (injectable limit — test seam only)", () => {
  it("defaults to 33,554,432 bytes and accepts a body of exactly that size", () => {
    expect(EXPORT_BYTE_LIMIT).toBe(33_554_432);
    const document = minimalDocument();
    const atLimit = serializeExportDocument(document, EXPORT_BYTE_LIMIT);
    expect(atLimit.ok).toBe(true);
    const serialized = serializeExportDocument(document);
    if (!serialized.ok) throw new Error("expected ok at the default limit");
    // Boundary: exactly the measured byte length passes…
    const exact = serializeExportDocument(document, serialized.bytes);
    expect(exact.ok).toBe(true);
    // …and one byte less is over the cap (never truncates).
    expect(serializeExportDocument(document, serialized.bytes - 1)).toEqual({
      ok: false,
      bytes: serialized.bytes,
    });
  });
});

describe("D11 filename and attachment headers", () => {
  it("derives the fixed filename from exported_at with no child data", () => {
    expect(exportFilename("2026-11-28T09:30:00.000Z")).toBe(
      "toddlebook-export-2026-11-28.json",
    );
    const document = minimalDocument();
    const headers = exportDownloadHeaders(exportFilename(document.exported_at));
    expect(headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(headers["cache-control"]).toBe("no-store");
    expect(headers["content-disposition"]).toBe(
      `attachment; filename="${exportFilename(document.exported_at)}"`,
    );
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    expect(headers["x-frame-options"]).toBe("DENY");
    // The filename carries the date only — no nickname/user value can appear.
    expect(headers["content-disposition"]).not.toContain("Ada");
  });
});

describe("D6 structural exclusion — forbidden keys never reach the bytes", () => {
  it("maps only the allowlisted columns even when rows carry extra fields", () => {
    // Row objects deliberately carry the columns a `select *` regression
    // would leak (owner id, auth-adjacent markers, timestamps outside the
    // contract). The allowlisted mapping must drop every one of them.
    const pollutedChild = {
      ...childRow(),
      userId: "owner-secret-1",
      updatedAt: T0,
    };
    const pollutedTemplate = {
      ...templateRow(),
      userId: "owner-secret-1",
      configVersion: 1,
    };
    const pollutedLog = {
      ...logRow(),
      userId: "owner-secret-1",
      templateId: "00000000-0000-4000-8000-00000000000f",
      configVersion: 1,
      createdAt: T0,
      updatedAt: T0,
    };
    const pollutedEntry = {
      ...entryRow(),
      clientKey: "00000000-0000-4000-8000-000000000010",
      updatedAtToken: "2026-01-02T03:04:05.123456Z",
    };
    const document = buildExportDocument({
      accountEmail: "owner@example.com",
      children: [pollutedChild],
      templates: [pollutedTemplate],
      logs: [pollutedLog],
      entries: [pollutedEntry],
    });
    // Scan the EXACT serialized bytes (UTF-8 round trip) for forbidden
    // key/token names (AC-2: verified on the bytes, not by reasoning).
    const serialized = serializeExportDocument(document);
    if (!serialized.ok) throw new Error("expected ok");
    const bytes = utf8.encode(serialized.body);
    const exportedText = new TextDecoder().decode(bytes);
    for (const forbidden of [
      "password",
      "token",
      "stripe",
      "session",
      "rate_limit",
      "webhook",
      "client_key",
      "user_id",
      "userId",
      "owner-secret-1",
      "config_version",
      "updatedAtToken",
    ]) {
      expect(exportedText.includes(forbidden)).toBe(false);
    }
  });
});

describe("endpoint response shapes (D11/D12 — every outcome no-store)", () => {
  afterEach(() => {
    delete process.env.DEPLOYMENT_MODE;
    delete process.env.CLOUD_APP_ENABLED;
  });

  it("405 for non-GET methods, decided before any readiness or session access", async () => {
    for (const method of ["POST", "PUT", "DELETE"]) {
      const response = await handleExportRequest(method, new Headers());
      expect(response.status).toBe(405);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("content-type")).toBe(
        "application/json; charset=utf-8",
      );
      const body = (await response.json()) as { error: string };
      expect(body.error).toBe("method_not_allowed");
    }
    const direct = methodNotAllowedResponse();
    expect(direct.status).toBe(405);
    expect(direct.headers.get("cache-control")).toBe("no-store");
  });

  it("GET while the surface is not ready fails closed with the gate 503", async () => {
    // No DEPLOYMENT_MODE → invalid mode → the exact #22 gate body.
    delete process.env.DEPLOYMENT_MODE;
    delete process.env.DATABASE_URL;
    const response = await handleExportRequest("GET", new Headers());
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("digital_unavailable");
  });

  it("GET in a launch-disabled cloud fails closed with the gate 404", async () => {
    process.env.DEPLOYMENT_MODE = "cloud";
    delete process.env.CLOUD_APP_ENABLED;
    const response = await handleExportRequest("GET", new Headers());
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("not_found");
  });

  it("413 over cap: honest message, the documented limit, no invented contact", async () => {
    const response = tooLargeResponse();
    expect(response.status).toBe(413);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-disposition")).toBeNull();
    const body = (await response.json()) as {
      error: string;
      detail: string;
      limit_bytes: number;
    };
    expect(body.error).toBe("export_too_large");
    expect(body.detail).toBe(EXPORT_TOO_LARGE_MESSAGE);
    expect(body.detail).toContain("32 MB");
    expect(body.limit_bytes).toBe(EXPORT_BYTE_LIMIT);
    // Honest support path: no fabricated address, URL or SLA (#40 owns the
    // real contact — the message must not invent one).
    expect(EXPORT_TOO_LARGE_MESSAGE).not.toMatch(/@/);
    expect(EXPORT_TOO_LARGE_MESSAGE).not.toMatch(/https?:\/\//);
  });

  it("401 envelope and 503 failure responses carry no-store and no child data", () => {
    const unauthorized = unauthenticatedResponse();
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("cache-control")).toBe("no-store");
    const failure = exportFailureResponse();
    expect(failure.status).toBe(503);
    expect(failure.headers.get("cache-control")).toBe("no-store");
    for (const response of [unauthorized, failure]) {
      expect(response.headers.get("content-disposition")).toBeNull();
    }
    expect(EXPORT_JSON_HEADERS["cache-control"]).toBe("no-store");
  });
});

// Integration tests for the JSON export (issue #28; AC-14; FR-35;
// TR-12/TR-13; SPEC §Server operations `account.export`, §Contracts →
// Export v1, §Error Handling). Skipped unless TEST_DATABASE_URL points at a
// disposable PostgreSQL 16 with the migrated schema.
//
// Covers: the round trip (parse the exported document and assert
// schema_version, counts, ids, ordering, verbatim snapshot survival after a
// template edit AND delete, HH:MM normalization, null preservation), strict
// two-owner isolation (only the session owner's rows), the empty-account
// export, the forbidden-key byte scan on the REAL serialized bytes, the
// over-cap branch through the injectable test seam (never a 32 MB fixture),
// and the endpoint request core end-to-end against the real session
// (200 attachment headers + no-store; 401 without a session; gate
// fail-closed without a valid configuration).
//
// The unauthenticated 302/404 gate shapes and the download click-through
// are proven against the production build by scripts/e2e/export.mjs and
// scripts/smoke/runtime-modes.mjs.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const describeDb = TEST_DATABASE_URL ? describe : describe.skip;

// Deterministic self-host-no-SMTP shape BEFORE importing modules that
// capture configuration (same setup as logs.test.ts).
process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.AUTH_SECRET =
  "integration-test-secret-not-a-real-secret-0123456789";
process.env.APP_URL = "http://127.0.0.1:4173";
delete process.env.SMTP_HOST;
delete process.env.SMTP_PORT;
delete process.env.SMTP_USER;
delete process.env.SMTP_PASSWORD;
delete process.env.DEPLOYMENT_MODE;

const PASSWORD = "correct-horse-battery-1";

let pool: Pool;

/** Cookie headers built from a `returnHeaders: true` response. */
function cookieHeadersFrom(headers: Headers): Headers {
  return new Headers({
    cookie: headers
      .getSetCookie()
      .map((cookie) => cookie.split(";")[0] ?? "")
      .join("; "),
  });
}

function nightConfig(label: string): Record<string, unknown> {
  return {
    version: 1,
    mainLanguage: "English",
    subLanguage: "中文",
    daysPerPage: 1,
    items: [
      { label, translation: null, icon: "Baby" },
      { label: "Formula", translation: "奶粉", icon: "Package" },
    ],
  };
}

/** Keys that must never appear anywhere in an exported document (D6). */
const FORBIDDEN_BYTES = [
  "password",
  "token",
  "stripe",
  "session",
  "rate_limit",
  "webhook",
  "client_key",
  "user_id",
  "hash",
  "config_version",
];

describeDb("JSON export (#28)", () => {
  let ownerId: string;
  let ownerEmail: string;
  let otherId: string;
  let otherEmail: string;
  let emptyId: string;
  let emptyEmail: string;

  // Seeded export corpus for the owner account.
  let childAda: string;
  let childBo: string;
  let templateKept: string;
  let templateGone: string;
  let snapshotConfig: Record<string, unknown>;
  let editedConfig: Record<string, unknown>;
  let logJan01A: string;
  let logJan01B: string;
  let logJan02: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DATABASE_URL });
    const { getAuthInstance } = await import("../../src/server/auth/instance");
    const auth = getAuthInstance();
    ownerEmail = `export-a-${randomUUID()}@test.example`;
    otherEmail = `export-b-${randomUUID()}@test.example`;
    emptyEmail = `export-c-${randomUUID()}@test.example`;
    ownerId = (
      await auth.api.signUpEmail({
        body: { email: ownerEmail, password: PASSWORD, name: "" },
      })
    ).user.id;
    otherId = (
      await auth.api.signUpEmail({
        body: { email: otherEmail, password: PASSWORD, name: "" },
      })
    ).user.id;
    emptyId = (
      await auth.api.signUpEmail({
        body: { email: emptyEmail, password: PASSWORD, name: "" },
      })
    ).user.id;

    const { createChild, listChildren } =
      await import("../../src/server/care/children");
    const { createTemplate, updateTemplate, deleteTemplate, listTemplates } =
      await import("../../src/server/care/templates");
    const { createLog } = await import("../../src/server/care/logs");
    const { createEntry } = await import("../../src/server/care/entries");

    function unwrap<T>(
      envelope: { ok: true; data: T } | { ok: false; error: unknown },
    ): T {
      if (!envelope.ok) {
        throw new Error(`seed step failed: ${JSON.stringify(envelope.error)}`);
      }
      return envelope.data;
    }

    childAda = unwrap(await createChild(ownerId, "Ada")).id;
    childBo = unwrap(await createChild(ownerId, "Bo")).id;
    expect(await listChildren(ownerId)).toHaveLength(2);

    // Template GONE is edited and deleted after the logs snapshot it
    // (D5: the snapshot survives both, proven against the exported bytes).
    snapshotConfig = nightConfig("Night");
    templateGone = unwrap(
      await createTemplate(ownerId, "Night kit", snapshotConfig),
    ).id;
    templateKept = unwrap(await createTemplate(ownerId, "Day kit")).id;

    logJan01A = unwrap(
      await createLog(ownerId, childAda, "2026-01-01", templateGone),
    ).id;
    logJan01B = unwrap(
      await createLog(ownerId, childBo, "2026-01-01", templateKept),
    ).id;
    logJan02 = unwrap(
      await createLog(ownerId, childAda, "2026-01-02", templateGone),
    ).id;

    // Entries: same-time pair for the (occurred_time, id) tie-break, a
    // later one with value+note, and one with null value/note. The stored
    // `time` is HH:MM:SS — the export must read back HH:MM (D3).
    unwrap(
      await createEntry(ownerId, logJan02, {
        itemIndex: 0,
        occurredTime: "09:30",
        value: "wet",
        note: "after feed",
        clientKey: randomUUID(),
      }),
    );
    unwrap(
      await createEntry(ownerId, logJan02, {
        itemIndex: 1,
        occurredTime: "08:15",
        value: null,
        note: null,
        clientKey: randomUUID(),
      }),
    );
    unwrap(
      await createEntry(ownerId, logJan02, {
        itemIndex: 0,
        occurredTime: "08:15",
        value: "first",
        note: null,
        clientKey: randomUUID(),
      }),
    );
    unwrap(
      await createEntry(ownerId, logJan01A, {
        itemIndex: 0,
        occurredTime: "22:05",
        value: null,
        note: "night",
        clientKey: randomUUID(),
      }),
    );

    // The other account's rows must never leak into A's export.
    const otherChild = unwrap(await createChild(otherId, "Zoe"));
    const otherTemplate = unwrap(
      await createTemplate(otherId, "Other kit", nightConfig("Zoe-marker")),
    );
    const otherLog = unwrap(
      await createLog(otherId, otherChild.id, "2026-01-05", otherTemplate.id),
    );
    unwrap(
      await createEntry(otherId, otherLog.id, {
        itemIndex: 0,
        occurredTime: "10:00",
        value: "Zoe-value",
        note: null,
        clientKey: randomUUID(),
      }),
    );

    // Edit AND delete the snapshotted template AFTER the logs exist: the
    // exported config_snapshot must equal the snapshot taken at creation
    // (D5/FR-35: template edits never rewrite history, deletion preserves
    // the snapshot), while the KEPT template exports its CURRENT config.
    editedConfig = nightConfig("Night EDITED");
    unwrap(
      await updateTemplate(ownerId, templateGone, undefined, editedConfig),
    );
    unwrap(await deleteTemplate(ownerId, templateGone));
    const remaining = await listTemplates(ownerId);
    expect(remaining.ok).toBe(true);
    if (remaining.ok) {
      expect(remaining.data).toHaveLength(1);
    }
  });

  afterAll(async () => {
    const { getDatabasePool } = await import("../../src/server/db/pool");
    await pool.end();
    await getDatabasePool()
      .end()
      .catch(() => {});
  });

  it("round-trips the owner's data as the exact Export v1 document", async () => {
    const { serializeOwnerExport } =
      await import("../../src/server/care/export");
    const outcome = await serializeOwnerExport(ownerId, ownerEmail);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const document = JSON.parse(outcome.body) as Record<string, unknown>;

    // Contract marker and account email (session value, not input).
    expect(document.schema_version).toBe(1);
    expect(document.account).toEqual({ email: ownerEmail });
    expect(typeof document.exported_at).toBe("string");
    expect(Object.keys(document)).toEqual([
      "schema_version",
      "exported_at",
      "account",
      "children",
      "templates",
      "logs",
    ]);

    // Counts: 2 children, 1 surviving template, 3 logs, 4 entries (3 under
    // logJan02, 1 under logJan01A).
    const children = document.children as Array<Record<string, unknown>>;
    const templates = document.templates as Array<Record<string, unknown>>;
    const logs = document.logs as Array<Record<string, unknown>>;
    expect(children).toHaveLength(2);
    expect(templates).toHaveLength(1);
    expect(logs).toHaveLength(3);
    expect(logs.flatMap((log) => log.entries as unknown[])).toHaveLength(4);

    // Ordering (D4): logs by (log_date, id); entries by (occurred_time, id).
    expect(logs.map((log) => log.log_date)).toEqual([
      "2026-01-01",
      "2026-01-01",
      "2026-01-02",
    ]);
    expect(new Set(logs.slice(0, 2).map((log) => log.id))).toEqual(
      new Set([logJan01A, logJan01B]),
    );
    const jan02 = logs.find((log) => log.id === logJan02) as Record<
      string,
      unknown
    >;
    const jan02Entries = jan02.entries as Array<Record<string, unknown>>;
    expect(jan02Entries.map((entry) => entry.occurred_time)).toEqual([
      "08:15",
      "08:15",
      "09:30",
    ]);
    // HH:MM normalization (D3): stored 08:15:00 → exported "08:15".
    expect(
      jan02Entries.every((entry) =>
        /^\d{2}:\d{2}$/.test(entry.occurred_time as string),
      ),
    ).toBe(true);
    // Null preservation (D3).
    const nullEntry = jan02Entries.find(
      (entry) => entry.value === null,
    ) as Record<string, unknown>;
    expect(nullEntry.note).toBeNull();
    expect(nullEntry.item_label).toBe("Formula");

    // Verbatim snapshot (D5): logJan02 was created from templateGone, which
    // was EDITED and then DELETED after creation — the export must carry the
    // ORIGINAL snapshot, never the edited config, and survive the delete.
    expect(jan02.config_snapshot).toEqual(snapshotConfig);
    expect(jan02.config_snapshot).not.toEqual(editedConfig);
    // The kept template exports its CURRENT config verbatim (created with
    // no config → the domain default set).
    const { DEFAULT_TEMPLATE_CONFIG } =
      await import("../../src/domain/sheet-config");
    expect(templates[0].config).toEqual(DEFAULT_TEMPLATE_CONFIG);
    const keptSnapshot = logs.find((log) => log.id === logJan01B) as Record<
      string,
      unknown
    >;
    expect(keptSnapshot.config_snapshot).toEqual(DEFAULT_TEMPLATE_CONFIG);

    // The filename is derived from exported_at (D11) and carries no child
    // data.
    expect(outcome.filename).toBe(
      `toddlebook-export-${(document.exported_at as string).slice(0, 10)}.json`,
    );
  });

  it("exports ONLY the session owner's rows (two-account isolation, D8)", async () => {
    const { serializeOwnerExport } =
      await import("../../src/server/care/export");
    const outcomeA = await serializeOwnerExport(ownerId, ownerEmail);
    const outcomeB = await serializeOwnerExport(otherId, otherEmail);
    expect(outcomeA.ok && outcomeB.ok).toBe(true);
    if (!outcomeA.ok || !outcomeB.ok) return;
    const bodyA = outcomeA.body;
    const bodyB = outcomeB.body;

    // A's bytes: no B child/template id, nickname or entry marker.
    const otherChildList = await pool.query(
      "SELECT id, nickname FROM child_profile WHERE user_id = $1",
      [otherId],
    );
    for (const row of otherChildList.rows) {
      expect(bodyA).not.toContain(row.id);
      expect(bodyA).not.toContain(row.nickname);
    }
    expect(bodyA).not.toContain("Zoe-value");
    expect(bodyA).not.toContain(otherId);
    // B's bytes: the mirrored guarantee.
    expect(bodyB).not.toContain(ownerId);
    expect(bodyB).not.toContain("Ada");
    expect(bodyB).not.toContain("Night");
    const parsedB = JSON.parse(bodyB) as {
      account: { email: string };
      children: unknown[];
      templates: unknown[];
      logs: Array<{ entries: unknown[] }>;
    };
    expect(parsedB.account.email).toBe(otherEmail);
    expect(parsedB.children).toHaveLength(1);
    expect(parsedB.templates).toHaveLength(1);
    expect(parsedB.logs).toHaveLength(1);
    expect(parsedB.logs[0].entries).toHaveLength(1);
    // And B's template config carries B's marker, never A's.
    expect(JSON.stringify(parsedB)).toContain("Zoe-marker");
    expect(JSON.stringify(parsedB)).not.toContain("Night");
  });

  it("exports a valid empty document for an owner without data", async () => {
    const { serializeOwnerExport } =
      await import("../../src/server/care/export");
    const outcome = await serializeOwnerExport(emptyId, emptyEmail);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const document = JSON.parse(outcome.body) as {
      schema_version: number;
      account: { email: string };
      children: unknown[];
      templates: unknown[];
      logs: unknown[];
    };
    expect(document.schema_version).toBe(1);
    expect(document.account).toEqual({ email: emptyEmail });
    expect(document.children).toEqual([]);
    expect(document.templates).toEqual([]);
    expect(document.logs).toEqual([]);
  });

  it("scans the REAL serialized bytes for forbidden keys/tokens (AC-2/D6)", async () => {
    const { serializeOwnerExport } =
      await import("../../src/server/care/export");
    const outcome = await serializeOwnerExport(ownerId, ownerEmail);
    if (!outcome.ok) throw new Error("expected ok");
    const bytes = new TextEncoder().encode(outcome.body);
    const exportedText = new TextDecoder().decode(bytes);
    for (const forbidden of FORBIDDEN_BYTES) {
      expect(exportedText.includes(forbidden)).toBe(false);
    }
    // The measured byte length is the exact body length the endpoint sends.
    expect(bytes.length).toBe(outcome.bytes);
  });

  it("rejects an over-cap document through the test seam without a 32 MB fixture (D7)", async () => {
    const { serializeOwnerExport, EXPORT_BYTE_LIMIT } =
      await import("../../src/server/care/export");
    // The seam is an argument of the service — never exposed over HTTP.
    const outcome = await serializeOwnerExport(ownerId, ownerEmail, {
      byteLimit: 10,
    });
    expect(outcome).toMatchObject({ ok: false, reason: "too_large" });
    if (outcome.ok) return;
    expect(outcome.bytes).toBeGreaterThan(10);
    // The default limit is the documented 32 MB value.
    expect(EXPORT_BYTE_LIMIT).toBe(33_554_432);
  });

  it("endpoint core: gate fail-closed without valid configuration", async () => {
    // No DEPLOYMENT_MODE → invalid mode → the #22 gate 503 (fail-closed
    // before any session or data access).
    delete process.env.DEPLOYMENT_MODE;
    const { handleExportRequest } =
      await import("../../src/server/handlers/export");
    const response = await handleExportRequest("GET", new Headers());
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("digital_unavailable");
  });

  it("endpoint core: 401 envelope without a session when the surface is ready", async () => {
    // Valid self-host configuration + the server-start check registrations
    // (the middleware imports them for their side effect in the real
    // process) so the SESSION layer is exercised, not the readiness layer.
    process.env.DEPLOYMENT_MODE = "selfhost";
    await import("../../src/server/auth/register-checks");
    await import("../../src/server/db/register-database-check");
    const { handleExportRequest } =
      await import("../../src/server/handlers/export");
    const response = await handleExportRequest("GET", new Headers());
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-disposition")).toBeNull();
    const body = (await response.json()) as {
      ok: boolean;
      error: { code: string };
    };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("UNAUTHENTICATED");
  });

  it("endpoint core: authenticated request returns the attachment with no-store", async () => {
    process.env.DEPLOYMENT_MODE = "selfhost";
    await import("../../src/server/auth/register-checks");
    await import("../../src/server/db/register-database-check");
    const { getAuthInstance } = await import("../../src/server/auth/instance");
    const { handleExportRequest } =
      await import("../../src/server/handlers/export");
    const auth = getAuthInstance();
    const signIn = await auth.api.signInEmail({
      body: { email: ownerEmail, password: PASSWORD },
      returnHeaders: true,
    });
    const response = await handleExportRequest(
      "GET",
      cookieHeadersFrom(signIn.headers),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("content-type")).toBe(
      "application/json; charset=utf-8",
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe(
      "strict-origin-when-cross-origin",
    );
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    const disposition = response.headers.get("content-disposition") ?? "";
    expect(disposition).toMatch(
      /^attachment; filename="toddlebook-export-\d{4}-\d{2}-\d{2}\.json"$/,
    );
    expect(disposition).not.toContain("Ada");
    const document = (await response.json()) as {
      schema_version: number;
      account: { email: string };
      children: unknown[];
      logs: unknown[];
    };
    expect(document.schema_version).toBe(1);
    expect(document.account.email).toBe(ownerEmail);
    expect(document.children).toHaveLength(2);
    expect(document.logs).toHaveLength(3);
    // POST is rejected even with a valid session (D12: GET only).
    const post = await handleExportRequest(
      "POST",
      cookieHeadersFrom(signIn.headers),
    );
    expect(post.status).toBe(405);
    expect(post.headers.get("cache-control")).toBe("no-store");
  });
});

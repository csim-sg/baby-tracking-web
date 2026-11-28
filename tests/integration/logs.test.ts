// Integration tests for the day-log and care-entry services (issue #26;
// AC-04/AC-05/AC-06; FR-15–FR-22; TR-04/TR-08/TR-12). Skipped unless
// TEST_DATABASE_URL points at a disposable PostgreSQL 16 with the migrated
// schema. Covers: one-log-per-child/date (409 with the existing id), the
// immutable snapshot (template edit/delete preservation), idempotent
// entry create and retry-at-cap, the 300-entry cap, stale-token conflicts,
// create-then-immediate-update with the lossless token (D11), label
// derivation (D9), parent-timestamp bumps (D10), cascade delete, the
// ATOMIC owner predicate on entry mutations (an ownership change inside
// the pre-read → mutation window conflicts, FR-22), history
// pagination boundaries (TR-04), and the entry-write rate limit (D13).
//
// The server-function DTO path (gates, session owner, unknown-key
// rejection, 429 over RPC) is exercised end-to-end by scripts/e2e/logs.mjs
// against the production build.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const describeDb = TEST_DATABASE_URL ? describe : describe.skip;

// Deterministic self-host-no-SMTP shape BEFORE importing modules that
// capture configuration (same setup as templates.test.ts).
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

function validConfig(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    version: 1,
    mainLanguage: "English",
    subLanguage: "中文",
    daysPerPage: 1,
    items: [
      { label: "Diaper", translation: null, icon: "Baby" },
      { label: "Formula", translation: "奶粉", icon: "Package" },
      { label: "Sleep", translation: null, icon: "Moon" },
    ],
    ...overrides,
  };
}

async function entryCount(logId: string): Promise<number> {
  const result = await pool.query(
    "SELECT count(*)::int AS n FROM care_entry WHERE day_log_id = $1",
    [logId],
  );
  return result.rows[0].n as number;
}

describeDb("day logs and care entries (#26)", () => {
  let ownerId: string;
  let otherId: string;
  let childA: string;
  let childB: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DATABASE_URL });
    const { getAuthInstance } = await import("../../src/server/auth/instance");
    const auth = getAuthInstance();
    ownerId = (
      await auth.api.signUpEmail({
        body: {
          email: `log-a-${randomUUID()}@test.example`,
          password: PASSWORD,
          name: "",
        },
      })
    ).user.id;
    otherId = (
      await auth.api.signUpEmail({
        body: {
          email: `log-b-${randomUUID()}@test.example`,
          password: PASSWORD,
          name: "",
        },
      })
    ).user.id;
    const { createChild } = await import("../../src/server/care/children");
    const childAResult = await createChild(ownerId, "Ada");
    const childBResult = await createChild(ownerId, "Bo");
    if (!childAResult.ok || !childBResult.ok) {
      throw new Error("expected child creation ok");
    }
    childA = childAResult.data.id;
    childB = childBResult.data.id;
  });

  afterAll(async () => {
    const { getDatabasePool } = await import("../../src/server/db/pool");
    await pool.end();
    await getDatabasePool()
      .end()
      .catch(() => {});
  });

  it("creates a log with an immutable snapshot copy; duplicate child/date → 409 with the existing id", async () => {
    const { createTemplate } = await import("../../src/server/care/templates");
    const { createLog, getLog } = await import("../../src/server/care/logs");
    const template = await createTemplate(ownerId, "Log source", validConfig());
    expect(template.ok).toBe(true);
    if (!template.ok) throw new Error("expected template ok");

    const created = await createLog(
      ownerId,
      childA,
      "2026-03-01",
      template.data.id,
    );
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error("expected create ok");
    expect(created.data.logDate).toBe("2026-03-01");
    expect(created.data.childNickname).toBe("Ada");
    expect(created.data.templateId).toBe(template.data.id);
    expect(created.data.configVersion).toBe(1);
    expect(created.data.config).toEqual(template.data.config);
    expect(created.data.entries).toEqual([]);

    // Duplicate create → 409 CONFLICT carrying the EXISTING log id (FR-16;
    // the guardrail "409 with existing ID and the UI opens it").
    const duplicate = await createLog(
      ownerId,
      childA,
      "2026-03-01",
      template.data.id,
    );
    expect(duplicate).toMatchObject({
      ok: false,
      error: { code: "CONFLICT" },
    });
    if (!duplicate.ok) {
      expect(duplicate.error.fields?.existingLogId).toBe(created.data.id);
    }

    // Stored snapshot equals the canonical config (deep copy landed in the
    // jsonb), and config_version is 1.
    const stored = await pool.query(
      "SELECT config_snapshot, config_version, to_char(log_date, 'YYYY-MM-DD') AS log_date FROM day_log WHERE id = $1",
      [created.data.id],
    );
    expect(stored.rows[0].config_version).toBe(1);
    expect(stored.rows[0].config_snapshot).toEqual(template.data.config);
    expect(stored.rows[0].log_date).toBe("2026-03-01");

    // Read back by (child, date) — the editor selector.
    const byDate = await getLog(ownerId, { childId: childA, logDate: "2026-03-01" });
    expect(byDate.ok).toBe(true);
    // …and by id.
    const byId = await getLog(ownerId, { logId: created.data.id });
    expect(byId.ok).toBe(true);
  });

  it("rejects invalid dates, foreign children and foreign templates as NOT_FOUND/VALIDATION", async () => {
    const { createTemplate } = await import("../../src/server/care/templates");
    const { createLog } = await import("../../src/server/care/logs");
    const template = await createTemplate(ownerId, "Another source", validConfig());
    if (!template.ok) throw new Error("expected template ok");

    expect(await createLog(ownerId, childA, "2026-02-30", template.data.id)).toMatchObject({
      ok: false,
      error: { code: "VALIDATION" },
    });
    expect(await createLog(ownerId, childA, "not-a-date", template.data.id)).toMatchObject({
      ok: false,
      error: { code: "VALIDATION" },
    });
    // Foreign (other account's) template: same NOT_FOUND as absent.
    const foreign = await createTemplate(otherId, "Foreign template", validConfig());
    if (!foreign.ok) throw new Error("expected foreign template ok");
    expect(await createLog(ownerId, childA, "2026-03-02", foreign.data.id)).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
    // Well-formed but absent template id: same NOT_FOUND.
    expect(
      await createLog(ownerId, childA, "2026-03-02", randomUUID()),
    ).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
  });

  it("template edit and deletion never move a taken snapshot (AC-05; FR-15/FR-16)", async () => {
    const {
      createTemplate,
      updateTemplate,
      deleteTemplate,
    } = await import("../../src/server/care/templates");
    const { createLog, getLog } = await import("../../src/server/care/logs");
    const template = await createTemplate(ownerId, "Snapshot source", validConfig());
    if (!template.ok) throw new Error("expected template ok");
    const originalConfig = template.data.config;

    const log = await createLog(ownerId, childB, "2026-03-03", template.data.id);
    expect(log.ok).toBe(true);
    if (!log.ok) throw new Error("expected log ok");

    // Edit the template, then delete it: the log keeps the original
    // snapshot; deletion only nulls provenance (the #23 SET NULL FK).
    const edited = await updateTemplate(
      ownerId,
      template.data.id,
      undefined,
      validConfig({ items: [{ label: "Rewritten", translation: null, icon: "Star" }] }),
    );
    expect(edited.ok).toBe(true);
    const deleted = await deleteTemplate(ownerId, template.data.id);
    expect(deleted).toEqual({ ok: true, data: { deleted: true } });

    const after = await getLog(ownerId, { logId: log.data.id });
    expect(after.ok).toBe(true);
    if (after.ok) {
      expect(after.data.config).toEqual(originalConfig);
      expect(after.data.templateId).toBeNull();
      expect(after.data.configVersion).toBe(1);
    }
    // Raw stored row proves the jsonb never moved.
    const stored = await pool.query(
      "SELECT config_snapshot FROM day_log WHERE id = $1",
      [log.data.id],
    );
    expect(stored.rows[0].config_snapshot).toEqual(originalConfig);
  });

  it("entries: idempotent retry returns the same entry; different content conflicts; stale tokens conflict; immediate retry with the returned token succeeds (FR-19; D8/D11)", async () => {
    const { createTemplate } = await import("../../src/server/care/templates");
    const { createLog, getLog } = await import("../../src/server/care/logs");
    const { createEntry, updateEntry, deleteEntry } = await import(
      "../../src/server/care/entries"
    );
    const template = await createTemplate(ownerId, "Entry log", validConfig());
    if (!template.ok) throw new Error("expected template ok");
    const log = await createLog(ownerId, childA, "2026-03-10", template.data.id);
    if (!log.ok) throw new Error("expected log ok");
    const logId = log.data.id;

    const clientKey = randomUUID();
    const first = await createEntry(ownerId, logId, {
      itemIndex: 1,
      occurredTime: "08:15",
      value: "  120 ml ",
      note: "  right side  ",
      clientKey,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("expected entry ok");
    // Normalization: time keeps the HH:MM shape, text is trimmed.
    expect(first.data.occurredTime).toBe("08:15");
    expect(first.data.value).toBe("120 ml");
    expect(first.data.note).toBe("right side");
    // D9: the label is copied from the snapshot item, never from input.
    expect(first.data.itemLabel).toBe("Formula");
    expect(first.data.itemIndex).toBe(1);
    // D11: the token is the lossless microsecond string.
    expect(first.data.updatedAtToken).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/,
    );

    // Same key + same content (after normalization) → the SAME entry.
    const retry = await createEntry(ownerId, logId, {
      itemIndex: 1,
      occurredTime: "08:15",
      value: "120 ml",
      note: "right side",
      clientKey,
    });
    expect(retry.ok).toBe(true);
    if (retry.ok) {
      expect(retry.data.id).toBe(first.data.id);
    }

    // Same key + different content → 409 CONFLICT.
    const conflicting = await createEntry(ownerId, logId, {
      itemIndex: 1,
      occurredTime: "08:15",
      value: "different",
      note: "right side",
      clientKey,
    });
    expect(conflicting).toMatchObject({ ok: false, error: { code: "CONFLICT" } });

    // D11 (the trap): create → IMMEDIATELY update with the returned token
    // must succeed — the token round-trips losslessly.
    const immediate = await updateEntry(ownerId, first.data.id, first.data.updatedAtToken, {
      value: "130 ml",
    });
    expect(immediate.ok).toBe(true);
    if (immediate.ok) {
      expect(immediate.data.value).toBe("130 ml");
      expect(immediate.data.updatedAtToken).not.toBe(first.data.updatedAtToken);
    }
    // The OLD token is now stale → 409, never silent last-write-wins.
    const stale = await updateEntry(ownerId, first.data.id, first.data.updatedAtToken, {
      value: "overwritten",
    });
    expect(stale).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
    // A well-formed but wrong token is a 409, not an error.
    const wrong = await updateEntry(
      ownerId,
      first.data.id,
      "2020-01-01T00:00:00.000000Z",
      { value: "nope" },
    );
    expect(wrong).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
    // A MALFORMED token never reaches the ::timestamptz cast → VALIDATION.
    const malformed = await updateEntry(ownerId, first.data.id, "garbage", {
      value: "nope",
    });
    expect(malformed).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
    // Value persisted unchanged by the rejected updates.
    const reread = await getLog(ownerId, { logId });
    if (reread.ok) {
      expect(reread.data.entries.find((entry) => entry.id === first.data.id)?.value).toBe(
        "130 ml",
      );
    }

    // D9 on edit: changing the index re-derives the label from the snapshot.
    const relabeled = await updateEntry(ownerId, first.data.id, immediate.ok ? immediate.data.updatedAtToken : "", {
      itemIndex: 2,
    });
    expect(relabeled.ok).toBe(true);
    if (relabeled.ok) {
      expect(relabeled.data.itemIndex).toBe(2);
      expect(relabeled.data.itemLabel).toBe("Sleep");
    }

    // Empty-after-trim text becomes null (D14).
    const cleared = await updateEntry(ownerId, first.data.id, relabeled.ok ? relabeled.data.updatedAtToken : "", {
      value: "   ",
      note: "",
    });
    expect(cleared.ok).toBe(true);
    if (cleared.ok) {
      expect(cleared.data.value).toBeNull();
      expect(cleared.data.note).toBeNull();
    }

    // Parent updated_at moves with every entry write (D10).
    const parentBefore = await pool.query(
      "SELECT updated_at FROM day_log WHERE id = $1",
      [logId],
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    const extra = await createEntry(ownerId, logId, {
      itemIndex: 0,
      occurredTime: "09:00",
      value: null,
      note: null,
      clientKey: randomUUID(),
    });
    expect(extra.ok).toBe(true);
    const parentAfter = await pool.query(
      "SELECT updated_at FROM day_log WHERE id = $1",
      [logId],
    );
    expect(parentAfter.rows[0].updated_at > parentBefore.rows[0].updated_at).toBe(true);

    // Delete the entry; the parent timestamp moves again.
    const removed = await deleteEntry(ownerId, first.data.id);
    expect(removed).toEqual({ ok: true, data: { deleted: true } });
    expect(await entryCount(logId)).toBe(1);
  });

  it("entry validation: snapshot-derived index range (D9), time shape, length bounds", async () => {
    const { createTemplate } = await import("../../src/server/care/templates");
    const { createLog } = await import("../../src/server/care/logs");
    const { createEntry, updateEntry } = await import(
      "../../src/server/care/entries"
    );
    const template = await createTemplate(ownerId, "Bounds log", validConfig());
    if (!template.ok) throw new Error("expected template ok");
    const log = await createLog(ownerId, childA, "2026-03-11", template.data.id);
    if (!log.ok) throw new Error("expected log ok");
    const logId = log.data.id;

    // Three items in the snapshot: index 3 is INSIDE the column's 0..15
    // check but OUTSIDE the snapshot range → VALIDATION (D9, not just the
    // database check).
    expect(
      await createEntry(ownerId, logId, {
        itemIndex: 3,
        occurredTime: "08:00",
        value: null,
        note: null,
        clientKey: randomUUID(),
      }),
    ).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
    expect(
      await createEntry(ownerId, logId, {
        itemIndex: -1,
        occurredTime: "08:00",
        value: null,
        note: null,
        clientKey: randomUUID(),
      }),
    ).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
    expect(
      await createEntry(ownerId, logId, {
        itemIndex: 1.5,
        occurredTime: "08:00",
        value: null,
        note: null,
        clientKey: randomUUID(),
      }),
    ).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
    expect(
      await createEntry(ownerId, logId, {
        itemIndex: 0,
        occurredTime: "24:00",
        value: null,
        note: null,
        clientKey: randomUUID(),
      }),
    ).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
    expect(
      await createEntry(ownerId, logId, {
        itemIndex: 0,
        occurredTime: "08:00",
        value: "x".repeat(65),
        note: null,
        clientKey: randomUUID(),
      }),
    ).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
    expect(
      await createEntry(ownerId, logId, {
        itemIndex: 0,
        occurredTime: "08:00",
        value: null,
        note: "n".repeat(501),
        clientKey: randomUUID(),
      }),
    ).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
    expect(await entryCount(logId)).toBe(0);

    // Boundary acceptance: index 2, value 64, note 500.
    const ok = await createEntry(ownerId, logId, {
      itemIndex: 2,
      occurredTime: "23:59",
      value: "x".repeat(64),
      note: "n".repeat(500),
      clientKey: randomUUID(),
    });
    expect(ok.ok).toBe(true);

    // Update-side bounds too.
    if (ok.ok) {
      expect(
        await updateEntry(ownerId, ok.data.id, ok.data.updatedAtToken, {
          value: "x".repeat(65),
        }),
      ).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
      expect(
        await updateEntry(ownerId, ok.data.id, ok.data.updatedAtToken, {
          itemIndex: 3,
        }),
      ).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
    }
  });

  it(
    "the 300-entry cap holds; a retry at the cap returns the existing entry, not LIMIT (D8)",
    { timeout: 120_000 },
    async () => {
      const { createTemplate } = await import("../../src/server/care/templates");
      const { createLog } = await import("../../src/server/care/logs");
      const { createEntry, MAX_ENTRIES_PER_LOG } = await import(
        "../../src/server/care/entries"
      );
      expect(MAX_ENTRIES_PER_LOG).toBe(300);
      const template = await createTemplate(ownerId, "Cap log", validConfig());
      if (!template.ok) throw new Error("expected template ok");
      const log = await createLog(ownerId, childB, "2026-03-12", template.data.id);
      if (!log.ok) throw new Error("expected log ok");
      const logId = log.data.id;

      // Bulk-insert 299 rows in ONE statement (test-infrastructure speed;
      // the service itself is what is under test for the boundary).
      const rows: unknown[] = [];
      for (let i = 0; i < 299; i += 1) {
        rows.push(
          `('${randomUUID()}', '${logId}', ${i % 3}, 'Diaper', '${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00', NULL, NULL, '${randomUUID()}')`,
        );
      }
      await pool.query(
        `INSERT INTO care_entry (id, day_log_id, item_index, item_label, occurred_time, value, note, client_key) VALUES ${rows.join(",")}`,
      );
      expect(await entryCount(logId)).toBe(299);

      // Entry #300 through the service → allowed (count < cap).
      const threeHundredth = await createEntry(ownerId, logId, {
        itemIndex: 0,
        occurredTime: "23:50",
        value: "boundary",
        note: null,
        clientKey: randomUUID(),
      });
      expect(threeHundredth.ok).toBe(true);
      expect(await entryCount(logId)).toBe(300);

      // #301 → LIMIT 422.
      const over = await createEntry(ownerId, logId, {
        itemIndex: 0,
        occurredTime: "23:55",
        value: null,
        note: null,
        clientKey: randomUUID(),
      });
      expect(over).toMatchObject({ ok: false, error: { code: "LIMIT" } });
      expect(await entryCount(logId)).toBe(300);

      // D8: a retry AT THE CAP with an existing key + matching content
      // returns that entry — idempotency precedes the cap.
      const retryAtCap = await createEntry(ownerId, logId, {
        itemIndex: 0,
        occurredTime: "23:50",
        value: "boundary",
        note: null,
        clientKey: threeHundredth.ok ? threeHundredth.data.clientKey : randomUUID(),
      });
      expect(retryAtCap.ok).toBe(true);
      if (retryAtCap.ok && threeHundredth.ok) {
        expect(retryAtCap.data.id).toBe(threeHundredth.data.id);
      }
      // A different-content retry at the cap conflicts (before the cap).
      expect(
        await createEntry(ownerId, logId, {
          itemIndex: 0,
          occurredTime: "23:50",
          value: "changed",
          note: null,
          clientKey: threeHundredth.ok ? threeHundredth.data.clientKey : randomUUID(),
        }),
      ).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
      expect(await entryCount(logId)).toBe(300);
    },
  );

  it("owner isolation: foreign log/entry ids read as NOT_FOUND; entries reach the owner only through day_log (FR-22; AC-04)", async () => {
    const { createTemplate } = await import("../../src/server/care/templates");
    const { createLog, getLog, deleteLog } = await import("../../src/server/care/logs");
    const { createEntry, updateEntry, deleteEntry } = await import(
      "../../src/server/care/entries"
    );
    const template = await createTemplate(ownerId, "Isolation log", validConfig());
    if (!template.ok) throw new Error("expected template ok");
    const log = await createLog(ownerId, childA, "2026-03-13", template.data.id);
    if (!log.ok) throw new Error("expected log ok");
    const entry = await createEntry(ownerId, log.data.id, {
      itemIndex: 0,
      occurredTime: "07:30",
      value: null,
      note: null,
      clientKey: randomUUID(),
    });
    if (!entry.ok) throw new Error("expected entry ok");

    // Other account: same NOT_FOUND for get/delete/update/create-on-log.
    expect(await getLog(otherId, { logId: log.data.id })).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
    expect(await getLog(otherId, { childId: childA, logDate: "2026-03-13" })).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
    expect(await deleteLog(otherId, log.data.id)).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
    expect(
      await createEntry(otherId, log.data.id, {
        itemIndex: 0,
        occurredTime: "07:30",
        value: null,
        note: null,
        clientKey: randomUUID(),
      }),
    ).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    expect(
      await updateEntry(otherId, entry.data.id, entry.data.updatedAtToken, {
        value: "hijacked",
      }),
    ).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    expect(await deleteEntry(otherId, entry.data.id)).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
    // Malformed ids at the SERVICE boundary also read as missing (D6) —
    // the DTO guard rejects earlier, but the service never throws a cast.
    expect(await getLog(ownerId, { logId: "a".repeat(36) })).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
    expect(await deleteEntry(ownerId, "a".repeat(36))).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });

    // The owner still has everything; deleting the LOG cascades entries.
    expect((await getLog(ownerId, { logId: log.data.id })).ok).toBe(true);
    const deleted = await deleteLog(ownerId, log.data.id);
    expect(deleted).toEqual({ ok: true, data: { deleted: true } });
    const cascaded = await pool.query(
      "SELECT count(*)::int AS n FROM care_entry WHERE id = $1",
      [entry.data.id],
    );
    expect(cascaded.rows[0].n).toBe(0);
  });

  it("the UPDATE owner predicate is atomic: an ownership change inside the write window conflicts instead of writing (FR-22; reviewer loop-1 P2)", { timeout: 30_000 }, async () => {
    const { createTemplate } = await import("../../src/server/care/templates");
    const { createLog } = await import("../../src/server/care/logs");
    const { createEntry, updateEntry } = await import(
      "../../src/server/care/entries"
    );
    const template = await createTemplate(ownerId, "Window log", validConfig());
    if (!template.ok) throw new Error("expected template ok");
    const log = await createLog(ownerId, childA, "2026-03-14", template.data.id);
    if (!log.ok) throw new Error("expected log ok");
    const entry = await createEntry(ownerId, log.data.id, {
      itemIndex: 0,
      occurredTime: "07:00",
      value: "original",
      note: null,
      clientKey: randomUUID(),
    });
    if (!entry.ok) throw new Error("expected entry ok");
    const entryId = entry.data.id;
    // The composite (child_id, user_id)/(template_id, user_id) FKs require
    // the child to follow the log's owner and the template to be dropped,
    // so the reassignment below moves both.
    const { createChild } = await import("../../src/server/care/children");
    const foreignChild = await createChild(otherId, "Zed");
    if (!foreignChild.ok) throw new Error("expected foreign child ok");

    // Hold the PARENT log row lock in a separate session so the mutation
    // transaction blocks INSIDE the pre-read → mutation window.
    const locker = await pool.connect();
    let committed = false;
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM day_log WHERE id = $1 FOR UPDATE", [
        log.data.id,
      ]);
      const pending = updateEntry(ownerId, entryId, entry.data.updatedAtToken, {
        value: "written-across-the-boundary",
      });

      // Wait until the service transaction is lock-blocked on the parent
      // (fixed code: the owner-scoped parent lock; older code blocked on
      // the parent's D10 bump — the poll covers both shapes).
      const deadline = Date.now() + 15_000;
      let blocked = false;
      while (Date.now() < deadline) {
        const activity = await pool.query(
          `select 1 from pg_stat_activity
           where wait_event_type = 'Lock'
             and query ilike '%day_log%'
             and (query ilike '%for update%' or query ilike 'update "day_log"%')`,
        );
        if ((activity.rowCount ?? 0) > 0) {
          blocked = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(blocked).toBe(true);

      // The ownership change is written by the LOCKER (same session — no
      // self-block) and commits INSIDE the window.
      await locker.query(
        "UPDATE day_log SET user_id = $2, child_id = $3, template_id = NULL WHERE id = $1",
        [log.data.id, otherId, foreignChild.data.id],
      );
      await locker.query("COMMIT");
      committed = true;

      // The parent left this owner inside the write window, so the entry
      // is a FOREIGN resource for the caller: NOT_FOUND — never a
      // cross-owner write (pre-fix code returned ok:true here) and never
      // a silent last-write-wins. The stale-token 409 contract for an
      // owned entry is covered by the earlier update tests.
      const result = await pending;
      expect(result).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
      // The row content is untouched.
      const stored = await pool.query(
        "SELECT value FROM care_entry WHERE id = $1",
        [entryId],
      );
      expect(stored.rows[0].value).toBe("original");
    } finally {
      if (!committed) {
        await locker.query("ROLLBACK").catch(() => {});
      }
      locker.release();
    }
    // Restore ownership so later tests stay coherent, then clean up.
    await pool.query(
      "UPDATE day_log SET user_id = $2, child_id = $3 WHERE id = $1",
      [log.data.id, ownerId, childA],
    );
  });

  it("history: newest first, 30 per page, stable keyset across same-date children, child filter, foreign filter empty, malformed cursor VALIDATION (FR-20; TR-04; D12)", async () => {
    // 35 SQL-inserted logs (test-infrastructure speed), all owned by
    // ownerId. The (child_id, log_date) unique constraint means one log
    // per child/date: 30 dates for childA; childB shares 2026-04-01 (the
    // same-date-across-children tie) plus four more dates.
    const insertRows: string[] = [];
    const aprilDates = Array.from({ length: 30 }, (_, index) => {
      const day = String(index + 1).padStart(2, "0");
      return `2026-04-${day}`;
    });
    for (const date of aprilDates) {
      insertRows.push(
        `('${randomUUID()}', '${ownerId}', '${childA}', '${date}', NULL, '{}', 1)`,
      );
    }
    const mayDates = ["2026-04-02", "2026-04-03", "2026-04-04", "2026-04-05"];
    insertRows.push(
      `('${randomUUID()}', '${ownerId}', '${childB}', '2026-04-01', NULL, '{}', 1)`,
    );
    for (const date of mayDates) {
      insertRows.push(
        `('${randomUUID()}', '${ownerId}', '${childB}', '${date}', NULL, '{}', 1)`,
      );
    }
    void mayDates;
    await pool.query(
      `INSERT INTO day_log (id, user_id, child_id, log_date, template_id, config_snapshot, config_version) VALUES ${insertRows.join(",")}`,
    );

    const { listLogs } = await import("../../src/server/care/logs");
    const { parseHistoryCursor } = await import("../../src/domain/care-values");

    const page1 = await listLogs(ownerId, {});
    expect(page1.ok).toBe(true);
    if (!page1.ok) throw new Error("expected page ok");
    expect(page1.data.items).toHaveLength(30);
    expect(page1.data.nextCursor).not.toBeNull();
    // Strict (log_date desc, id desc) ordering; counts are non-negative.
    for (let i = 1; i < page1.data.items.length; i += 1) {
      const previous = page1.data.items[i - 1];
      const current = page1.data.items[i];
      expect(
        previous.logDate > current.logDate ||
          (previous.logDate === current.logDate && previous.id > current.id),
      ).toBe(true);
    }
    // A same-date page mixes children and carries nicknames.
    expect(page1.data.items.some((item) => item.childNickname === "Ada")).toBe(true);
    expect(page1.data.items.some((item) => item.childNickname === "Bo")).toBe(true);

    // Page 2 continues exactly where page 1 stopped — no skip, no repeat.
    const cursor = page1.data.nextCursor;
    const page2 = await listLogs(ownerId, { cursor: parseHistoryCursor(cursor) ?? undefined });
    expect(page2.ok).toBe(true);
    if (!page2.ok) throw new Error("expected page 2 ok");
    const page1Ids = new Set(page1.data.items.map((item) => item.id));
    for (const item of page2.data.items) {
      expect(page1Ids.has(item.id)).toBe(false);
      expect(
        page1.data.items[page1.data.items.length - 1].logDate >= item.logDate,
      ).toBe(true);
    }
    // Full coverage: page1 + page2 contain every log for the owner.
    const total = await pool.query(
      "SELECT count(*)::int AS n FROM day_log WHERE user_id = $1",
      [ownerId],
    );
    expect(total.rows[0].n).toBe(page1.data.items.length + page2.data.items.length);
    // The last page reports a null cursor.
    expect(page2.data.nextCursor).toBeNull();

    // Child filter: only that child's logs (bounded by the child index).
    const filtered = await listLogs(ownerId, { childId: childA });
    expect(filtered.ok).toBe(true);
    if (filtered.ok) {
      expect(filtered.data.items.length).toBeGreaterThan(0);
      for (const item of filtered.data.items) {
        expect(item.childId).toBe(childA);
        expect(item.childNickname).toBe("Ada");
      }
    }
    // A foreign child id is a FILTER, not a fetch: empty page, no error.
    const foreignFilter = await listLogs(ownerId, { childId: randomUUID() });
    expect(foreignFilter.ok).toBe(true);
    if (foreignFilter.ok) {
      expect(foreignFilter.data.items).toEqual([]);
      expect(foreignFilter.data.nextCursor).toBeNull();
    }
    // A malformed cursor is VALIDATION.
    expect(await listLogs(ownerId, { cursor: { date: "2026-13-40", id: randomUUID() } })).toMatchObject({
      ok: false,
      error: { code: "VALIDATION" },
    });
  });

  it("D13: tripping the entry-write limit rejects with a 429 envelope Response through the real limiter and policy", async () => {
    // `enforceRateLimits` itself needs a live request context (TanStack
    // AsyncLocalStorage) that a vitest process does not have — the full
    // guard→429→no-row path is proven over real RPC in scripts/e2e/logs.mjs.
    // Here the limiter MECHANICS and the 429 envelope contract are proven
    // against the real database with the real policy and scope strings.
    const {
      RATE_LIMIT_POLICIES,
      consumeRateLimit,
    } = await import("../../src/server/auth/rate-limit");
    const { rateLimitEnvelope } = await import("../../src/server/auth/guard");
    const policy = RATE_LIMIT_POLICIES["entry-write"];
    expect(policy.identifier.limit).toBeGreaterThan(0);
    const identifier = `entry-limit-${randomUUID()}`;
    for (let count = 0; count < policy.identifier.limit; count += 1) {
      const result = await consumeRateLimit(
        pool,
        "entry-write:id",
        identifier,
        policy.identifier.limit,
        policy.identifier.windowSeconds,
      );
      expect(result.allowed).toBe(true);
    }
    const tripped = await consumeRateLimit(
      pool,
      "entry-write:id",
      identifier,
      policy.identifier.limit,
      policy.identifier.windowSeconds,
    );
    // The exact condition under which enforceRateLimits throws: the fns
    // await it BEFORE the service, so a tripped limit can never write.
    expect(tripped.allowed).toBe(false);
    const envelope = rateLimitEnvelope("entry-write", tripped.retryAfterSeconds);
    expect(envelope.status).toBe(429);
    const body = await envelope.text();
    expect(body).toContain("RATE_LIMITED");
    expect(body).toContain("entry write");
  });
});

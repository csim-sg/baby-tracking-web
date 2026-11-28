// Integration tests for the sheet-template service (issue #25; AC-04/AC-05;
// FR-13–FR-16, FR-22; TR-08/TR-12). Skipped unless TEST_DATABASE_URL points
// at a disposable PostgreSQL 16 with the migrated schema. Covers: CRUD with
// persistence, the name/config rules, the 50 cap (including the advisory-
// locked race), cross-owner NOT_FOUND at the service layer, D6 re-validation
// of corrupted stored JSON (generic INTERNAL, no unvalidated JSON leaves the
// server), and the D7 snapshot contract against a real stored row.
//
// The server-function DTO path (malformed ids read as missing, owner from
// session) is exercised end-to-end by scripts/e2e/templates.mjs against the
// production build.
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const describeDb = TEST_DATABASE_URL ? describe : describe.skip;

// Deterministic self-host-no-SMTP shape BEFORE importing modules that
// capture configuration (same setup as auth-children.test.ts).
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
    daysPerPage: 2,
    items: [
      { label: "Diaper", translation: null, icon: "Baby" },
      { label: "Formula", translation: "奶粉", icon: "Package" },
    ],
    ...overrides,
  };
}

describeDb("sheet templates (#25)", () => {
  let ownerId: string;
  let otherId: string;

  beforeAll(async () => {
    pool = new Pool({ connectionString: TEST_DATABASE_URL });
    const { getAuthInstance } = await import("../../src/server/auth/instance");
    const auth = getAuthInstance();
    ownerId = (
      await auth.api.signUpEmail({
        body: {
          email: `tpl-a-${randomUUID()}@test.example`,
          password: PASSWORD,
          name: "",
        },
      })
    ).user.id;
    otherId = (
      await auth.api.signUpEmail({
        body: {
          email: `tpl-b-${randomUUID()}@test.example`,
          password: PASSWORD,
          name: "",
        },
      })
    ).user.id;
  });

  afterAll(async () => {
    const { getDatabasePool } = await import("../../src/server/db/pool");
    await pool.end();
    await getDatabasePool()
      .end()
      .catch(() => {});
  });

  it("create with no config stores the domain default set; config_version 1; row persists", async () => {
    const { createTemplate, getTemplate } =
      await import("../../src/server/care/templates");
    const { DEFAULT_TEMPLATE_CONFIG } =
      await import("../../src/domain/sheet-config");
    const created = await createTemplate(ownerId, "  Default sheet  ");
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error("expected create ok");
    expect(created.data.name).toBe("Default sheet");
    expect(created.data.config).toEqual(DEFAULT_TEMPLATE_CONFIG);
    expect(created.data.configVersion).toBe(1);

    const fetched = await getTemplate(ownerId, created.data.id);
    expect(fetched.ok).toBe(true);
    if (fetched.ok) {
      expect(fetched.data.config).toEqual(DEFAULT_TEMPLATE_CONFIG);
      // The stored jsonb equals the canonical serialization of the default.
      const stored = await pool.query(
        "SELECT config, config_version FROM sheet_template WHERE id = $1",
        [created.data.id],
      );
      expect(stored.rows[0].config_version).toBe(1);
      expect(stored.rows[0].config).toEqual(DEFAULT_TEMPLATE_CONFIG);
    }
  });

  it("create with an explicit config stores it; name and config rules are enforced", async () => {
    const { createTemplate } = await import("../../src/server/care/templates");
    const created = await createTemplate(ownerId, "Explicit", validConfig());
    expect(created.ok).toBe(true);

    // Name: trim, 1–80.
    const empty = await createTemplate(ownerId, "   ");
    expect(empty).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
    const tooLong = await createTemplate(ownerId, "x".repeat(81));
    expect(tooLong).toMatchObject({ ok: false, error: { code: "VALIDATION" } });
    const boundary = await createTemplate(ownerId, "x".repeat(80));
    expect(boundary.ok).toBe(true);

    // Config validation propagates per-field problems.
    const badConfig = await createTemplate(ownerId, "Bad", {
      version: 1,
      mainLanguage: "Klingon",
      subLanguage: null,
      daysPerPage: 2,
      items: [],
    });
    expect(badConfig).toMatchObject({
      ok: false,
      error: {
        code: "VALIDATION",
        fields: { mainLanguage: expect.any(String) },
      },
    });
  });

  it("get/list/update/delete: list order is newest edit first with item counts; update bumps updated_at and keeps untouched fields", async () => {
    const {
      createTemplate,
      listTemplates,
      getTemplate,
      updateTemplate,
      deleteTemplate,
    } = await import("../../src/server/care/templates");

    const first = await createTemplate(ownerId, "First", validConfig());
    const second = await createTemplate(ownerId, "Second", validConfig());
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) throw new Error("expected creates ok");

    const before = await listTemplates(ownerId);
    expect(before.ok).toBe(true);
    if (before.ok) {
      const names = before.data.map((entry) => entry.name);
      expect(names.indexOf("Second")).toBeLessThan(names.indexOf("First"));
      const firstItem = before.data.find((entry) => entry.id === first.data.id);
      expect(firstItem).toMatchObject({ name: "First", itemCount: 2 });
    }

    // Update name only: config unchanged, updated_at bumped.
    const renamed = await updateTemplate(
      ownerId,
      first.data.id,
      "First renamed",
    );
    expect(renamed.ok).toBe(true);
    if (renamed.ok) {
      expect(renamed.data.name).toBe("First renamed");
      expect(renamed.data.config).toEqual(first.data.config);
      expect(renamed.data.updatedAt >= first.data.updatedAt).toBe(true);
    }
    // Update config only: name unchanged.
    const nextConfig = validConfig({ daysPerPage: 1 });
    const recolored = await updateTemplate(
      ownerId,
      first.data.id,
      undefined,
      nextConfig,
    );
    expect(recolored.ok).toBe(true);
    if (recolored.ok) {
      expect(recolored.data.name).toBe("First renamed");
      expect(recolored.data.config.daysPerPage).toBe(1);
    }
    // Update with neither field is a VALIDATION error.
    const nothing = await updateTemplate(ownerId, first.data.id);
    expect(nothing).toMatchObject({ ok: false, error: { code: "VALIDATION" } });

    // get returns the validated config; delete removes the row.
    const got = await getTemplate(ownerId, first.data.id);
    expect(got.ok).toBe(true);
    const deleted = await deleteTemplate(ownerId, first.data.id);
    expect(deleted).toEqual({ ok: true, data: { deleted: true } });
    const gone = await getTemplate(ownerId, first.data.id);
    expect(gone).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
  });

  it("cross-owner ids read as NOT_FOUND (never a distinguishable forbidden response)", async () => {
    const { createTemplate, getTemplate, updateTemplate, deleteTemplate } =
      await import("../../src/server/care/templates");
    const created = await createTemplate(ownerId, "Mine", validConfig());
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error("expected create ok");
    const id = created.data.id;

    expect(await getTemplate(otherId, id)).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
    expect(await updateTemplate(otherId, id, "Hijacked")).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
    expect(await deleteTemplate(otherId, id)).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
    // Unknown uuid is the same NOT_FOUND for the owner.
    expect(
      await getTemplate(ownerId, "00000000-0000-0000-0000-000000000000"),
    ).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    // The template is untouched.
    expect(await getTemplate(ownerId, id)).toMatchObject({ ok: true });
    expect(await deleteTemplate(ownerId, id)).toEqual({
      ok: true,
      data: { deleted: true },
    });
  });

  // 50 sequential creates over the remote test database need more than the
  // default 5 s vitest timeout (tunnel latency); the cap logic itself is
  // what is asserted.
  it(
    "the 50 cap is enforced; concurrent creates at the cap race safely under the advisory lock",
    { timeout: 60_000 },
    async () => {
      const { createTemplate, listTemplates, deleteTemplate, MAX_TEMPLATES } =
        await import("../../src/server/care/templates");
      const capOwner = (
        await pool.query(
          'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES ($1, \'\', $2, true, now(), now()) RETURNING id',
          [`capuser-${randomUUID()}`, `cap-${randomUUID()}@test.example`],
        )
      ).rows[0].id as string;

      for (let count = 1; count <= MAX_TEMPLATES; count += 1) {
        const result = await createTemplate(capOwner, `Template ${count}`);
        expect(result.ok, `create #${count}`).toBe(true);
      }
      const filled = await listTemplates(capOwner);
      expect(filled.ok).toBe(true);
      if (!filled.ok) throw new Error("expected list ok");
      expect(filled.data).toHaveLength(MAX_TEMPLATES);

      const fiftyFirst = await createTemplate(capOwner, "One Too Many");
      expect(fiftyFirst).toMatchObject({ ok: false, error: { code: "LIMIT" } });

      // Free one slot, then race two creates: exactly one may win.
      const listed = await listTemplates(capOwner);
      if (!listed.ok) throw new Error("expected list ok");
      const freed = await deleteTemplate(capOwner, listed.data[0]!.id);
      expect(freed.ok).toBe(true);
      const [raceA, raceB] = await Promise.all([
        createTemplate(capOwner, "Race A"),
        createTemplate(capOwner, "Race B"),
      ]);
      const winners = [raceA, raceB].filter((entry) => entry.ok).length;
      expect(winners).toBe(1);
      const after = await listTemplates(capOwner);
      expect(after.ok).toBe(true);
      if (!after.ok) throw new Error("expected list ok");
      expect(after.data).toHaveLength(MAX_TEMPLATES);
    },
  );

  it("D6: a corrupted stored config revalidates to a generic INTERNAL on read — no unvalidated JSON is served", async () => {
    const { createTemplate, getTemplate, listTemplates, deleteTemplate } =
      await import("../../src/server/care/templates");
    const created = await createTemplate(ownerId, "Corrupt me", validConfig());
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error("expected create ok");
    const id = created.data.id;

    for (const corrupt of [
      {
        version: 2,
        mainLanguage: "English",
        subLanguage: null,
        daysPerPage: 1,
        items: [],
      },
      { totally: "different" },
      "not-even-an-object",
    ]) {
      await pool.query("UPDATE sheet_template SET config = $1 WHERE id = $2", [
        JSON.stringify(corrupt),
        id,
      ]);
      const got = await getTemplate(ownerId, id);
      expect(got).toMatchObject({
        ok: false,
        error: { code: "INTERNAL", message: expect.any(String) },
      });
      if (!got.ok) {
        expect(JSON.stringify(got.error)).not.toContain("different");
        expect(got.error.message).not.toMatch(/items|config|version/);
      }
      const listed = await listTemplates(ownerId);
      expect(listed).toMatchObject({ ok: false, error: { code: "INTERNAL" } });
    }
    // Deleting the corrupt row is still possible (delete does not read config).
    expect(await deleteTemplate(ownerId, id)).toEqual({
      ok: true,
      data: { deleted: true },
    });
  });

  it("D7: snapshotTemplateConfig on a stored row shares no reference and edits to the row do not move the snapshot", async () => {
    const {
      createTemplate,
      snapshotTemplateConfig,
      getTemplate,
      updateTemplate,
    } = await import("../../src/server/care/templates");
    const created = await createTemplate(
      ownerId,
      "Snapshot source",
      validConfig(),
    );
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error("expected create ok");

    // Raw stored jsonb (what #26 would snapshot at log creation).
    const stored = await pool.query(
      "SELECT config, config_version FROM sheet_template WHERE id = $1",
      [created.data.id],
    );
    const raw = stored.rows[0].config;
    const result = snapshotTemplateConfig(raw);
    expect(result).toHaveProperty("snapshot");
    if (!("snapshot" in result)) throw new Error("expected snapshot");
    expect(result.snapshot.configVersion).toBe(stored.rows[0].config_version);
    expect(result.snapshot.config).not.toBe(raw);
    expect(result.snapshot.config.items[0]).not.toBe(raw.items[0]);

    // Mutating the snapshot leaves the stored row untouched…
    result.snapshot.config.items[0]!.label = "MUTATED-SNAPSHOT";
    const reread = await pool.query(
      "SELECT config FROM sheet_template WHERE id = $1",
      [created.data.id],
    );
    expect(reread.rows[0].config.items[0].label).toBe("Diaper");

    // …and editing the template afterwards does not move the taken snapshot.
    const edited = await updateTemplate(
      ownerId,
      created.data.id,
      undefined,
      validConfig({
        items: [{ label: "Changed", translation: null, icon: "Star" }],
      }),
    );
    expect(edited.ok).toBe(true);
    expect(result.snapshot.config.items[0]!.label).toBe("MUTATED-SNAPSHOT");
    expect(result.snapshot.config.items).toHaveLength(2);
    const fetched = await getTemplate(ownerId, created.data.id);
    if (fetched.ok) {
      expect(fetched.data.config.items[0]).toEqual({
        label: "Changed",
        translation: null,
        icon: "Star",
      });
    }
  });
});

// Integration tests for S4 allowlisted suggestion selection (SPEC-003 S4,
// issue #61; FR-13/FR-13a; ADR-003 §3/§5). Skipped unless
// TEST_DATABASE_URL points at a disposable PostgreSQL 16 with the migrated
// schema (0001–0003 applied by `npm run migrate`).
//
// Evidence map (issue #61 verification list):
// - AGGREGATE: distinct-day counting, the inclusive 14-day window,
//   owner scoping through day_log, exact normalized matching (stored-case
//   variants match; renamed labels never do).
// - ELIGIBILITY: no consent → no suggestion; withdrawn → none; stale text
//   version → none; flag off → none with NO care read at all; unknown
//   mode → none; consent-store failure and aggregate failure both fail
//   closed. Locked/purge-pending eligibility is enforced by the `/app`
//   gate + #29 session revocation (billing.test.ts integration evidence);
//   this module deliberately does not import billing (ADR-003 §8).
// - NO-SIGNAL: selection writes nothing — the table set, the consent
//   events and the suppression table are byte-identical around every
//   selection (ADR-003 §3: no persisted derived signal).
// - QUERY AUDIT: every statement executed during a granted selection is
//   captured; the care aggregate is the ONLY statement touching care
//   tables, reads exactly item_label + log_date, and NO statement ever
//   references `"note"`, `"value"` or `"nickname"`; decoy rows (medical
//   labels, clinical free text) never influence the outcome.
// - ZERO VENDOR REQUESTS: `globalThis.fetch` is booby-trapped to throw
//   across a granted selection (plus the structural no-HTTP-client scan in
//   tests/unit/marketing-suggestion-copy.test.ts).
// - RULE COVERAGE: R1–R5 each fire from seeded data; order tests prove
//   the first match in rule set order wins (at most one suggestion).
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { countRoutineDays } from "../../src/server/care/routine-days";
import {
  consentStateForUser,
  recordConsentEvent,
} from "../../src/server/marketing/consent";
import { MARKETING_CONSENT_TEXT_VERSION } from "../../src/server/marketing/consent-text";
import { getDatabasePool } from "../../src/server/db/pool";
import {
  evaluateRuleSet,
  MARKETING_RULE_SET_V1,
  ruleWindow,
} from "../../src/server/marketing/rules";
import { selectSuggestionForAccount } from "../../src/server/marketing/selection";
import type { Db } from "../../src/server/db/client";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const describeDb = TEST_DATABASE_URL ? describe : describe.skip;

// Deterministic CLOUD flag-on configuration BEFORE the shared pool is
// created (same recipe as the other integration suites). Selection reads
// the env live on every call, so per-test env overrides still apply.
process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.AUTH_SECRET =
  "integration-test-secret-not-a-real-secret-0123456789";
process.env.APP_URL = "http://127.0.0.1:4173";
process.env.DEPLOYMENT_MODE = "cloud";
process.env.MARKETING_ENABLED = "true";

/** Fixed evaluation instant: window = 2026-11-19..2026-12-02 (inclusive). */
const NOW = new Date("2026-12-02T10:00:00Z");
const IN_WINDOW = ["2026-11-20", "2026-11-25", "2026-12-01"] as const;
const OUT_OF_WINDOW = "2026-11-18"; // one day before the inclusive window

let pool: Pool;

// -- helpers -------------------------------------------------------------- //

async function query(sql: string, values: unknown[] = []) {
  const result = await pool.query(sql, values);
  return result.rows;
}

/** Inserts a minimal auth `user` row, discovering required columns. */
async function insertUser(label: string): Promise<string> {
  const id = randomUUID();
  const columns = await query(
    `SELECT column_name, data_type, column_default, is_nullable
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'user'`,
  );
  const names: string[] = [];
  const values: unknown[] = [];
  for (const column of columns) {
    const name = String(column.column_name);
    const required =
      column.is_nullable === "NO" &&
      column.column_default === null &&
      !/\bnextval\(/.test(String(column.column_default ?? ""));
    if (!required || name === "id") {
      continue;
    }
    names.push(`"${name}"`);
    const dataType = String(column.data_type);
    if (dataType === "boolean") {
      values.push(true);
    } else if (dataType === "timestamp with time zone" || dataType === "date") {
      values.push(new Date(Date.now() + 60 * 60 * 1000));
    } else if (name.toLowerCase().includes("email")) {
      values.push(`${label}-${randomUUID()}@test.example`);
    } else if (name.toLowerCase() === "name") {
      values.push(`Owner ${label}`);
    } else {
      values.push(randomUUID());
    }
  }
  names.push('"id"');
  values.push(id);
  await query(
    `INSERT INTO "user" (${names.join(", ")}) VALUES (${names
      .map((_, position) => `$${position + 1}`)
      .join(", ")})`,
    values,
  );
  return id;
}

async function insertChild(userId: string): Promise<string> {
  const rows = await query(
    `INSERT INTO child_profile (user_id, nickname) VALUES ($1, $2) RETURNING id`,
    [userId, "Testchild"],
  );
  return String(rows[0]?.id);
}

async function insertDayLog(
  userId: string,
  childId: string,
  logDate: string,
): Promise<string> {
  const rows = await query(
    `INSERT INTO day_log (user_id, child_id, log_date, config_snapshot)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [
      userId,
      childId,
      logDate,
      JSON.stringify({ items: [{ label: "Diaper" }] }),
    ],
  );
  return String(rows[0]?.id);
}

/**
 * One care entry with an explicit label and OPTIONAL free text. Free text
 * here is a decoy: clinical wording must never influence selection.
 */
async function insertEntry(
  logId: string,
  itemLabel: string,
  freeText: { value?: string; note?: string } = {},
): Promise<void> {
  await query(
    `INSERT INTO care_entry (day_log_id, item_index, item_label, occurred_time, value, note, client_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      logId,
      0,
      itemLabel,
      "08:30:00",
      freeText.value ?? null,
      freeText.note ?? null,
      randomUUID(),
    ],
  );
}

/** One account: user + child + entries on explicit dates. */
async function seedAccount(
  label: string,
  entries: Array<{
    date: string;
    itemLabel: string;
    freeText?: { value?: string; note?: string };
  }>,
): Promise<string> {
  const userId = await insertUser(label);
  const childId = await insertChild(userId);
  const logIds = new Map<string, string>();
  for (const entry of entries) {
    let logId = logIds.get(entry.date);
    if (!logId) {
      logId = await insertDayLog(userId, childId, entry.date);
      logIds.set(entry.date, logId);
    }
    await insertEntry(logId, entry.itemLabel, entry.freeText);
  }
  return userId;
}

async function grantConsent(userId: string): Promise<void> {
  await recordConsentEvent(pool, {
    userId,
    purpose: "marketing_data",
    action: "granted",
    textVersion: MARKETING_CONSENT_TEXT_VERSION,
    source: "account_settings",
  });
}

/** Intercepts every statement the SHARED app pool executes. */
function auditAppPool(): { statements: string[]; restore(): void } {
  const appPool = getDatabasePool();
  const statements: string[] = [];
  const original = appPool.query.bind(appPool);
  const wrapper = ((text: unknown, params?: unknown) => {
    const raw = text as { text?: string; sql?: string } | string;
    statements.push(
      typeof raw === "string" ? raw : String(raw?.text ?? raw?.sql ?? raw),
    );
    return original(text as never, params as never);
  }) as typeof appPool.query;
  appPool.query = wrapper;
  return {
    statements,
    restore() {
      appPool.query = original;
    },
  };
}

async function tableNames(): Promise<string[]> {
  const rows = await query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`,
  );
  return rows.map((row) => String(row.table_name)).sort();
}

async function consentEventCount(userId?: string): Promise<number> {
  const rows = userId
    ? await query(
        `SELECT count(*)::int AS n FROM marketing_consent_event WHERE user_id = $1`,
        [userId],
      )
    : await query(`SELECT count(*)::int AS n FROM marketing_consent_event`);
  return Number(rows[0]?.n ?? 0);
}

async function suppressionCount(): Promise<number> {
  const rows = await query(
    `SELECT count(*)::int AS n FROM marketing_suppression`,
  );
  return Number(rows[0]?.n ?? 0);
}

// -- suite ---------------------------------------------------------------- //

describeDb("allowlisted suggestion selection (#61; FR-13a)", () => {
  beforeAll(() => {
    pool = new Pool({ connectionString: TEST_DATABASE_URL });
  });

  afterAll(async () => {
    await pool.end();
  });

  // ---- AGGREGATE -------------------------------------------------------- //

  it("aggregate: counts DISTINCT log dates per normalized label inside the inclusive window", async () => {
    const userId = await seedAccount("aggregate", [
      // Three diaper entries on ONE date still count as ONE distinct day.
      { date: IN_WINDOW[0], itemLabel: "Diaper" },
      { date: IN_WINDOW[0], itemLabel: "DIAPER", freeText: { value: "6" } },
      { date: IN_WINDOW[1], itemLabel: "  diaper  " },
      {
        date: IN_WINDOW[2],
        itemLabel: "Diaper",
        freeText: { note: "temperature 38.1, extra fussy" },
      },
      // Outside the window: not counted.
      { date: OUT_OF_WINDOW, itemLabel: "Diaper" },
      // Formula below threshold on distinct days.
      { date: IN_WINDOW[0], itemLabel: "Formula" },
      { date: IN_WINDOW[1], itemLabel: "FORMULA" },
    ]);
    const { from, to } = ruleWindow(NOW);
    const counts = await countRoutineDays({
      ownerId: userId,
      labels: MARKETING_RULE_SET_V1.map((rule) => rule.label),
      from,
      to,
    });
    expect(Object.fromEntries(counts)).toEqual({ diaper: 3, formula: 2 });
  });

  it("aggregate: is owner-scoped — another owner's matching rows never count", async () => {
    const otherId = await seedAccount(
      "aggregate-other",
      IN_WINDOW.map((date) => ({ date, itemLabel: "Diaper" })),
    );
    const userId = await seedAccount("aggregate-lonely", [
      { date: IN_WINDOW[0], itemLabel: "Diaper" },
    ]);
    const { from, to } = ruleWindow(NOW);
    const counts = await countRoutineDays({
      ownerId: userId,
      labels: MARKETING_RULE_SET_V1.map((rule) => rule.label),
      from,
      to,
    });
    expect(Object.fromEntries(counts)).toEqual({ diaper: 1 });
    // And the other owner sees only their own three days.
    const otherCounts = await countRoutineDays({
      ownerId: otherId,
      labels: MARKETING_RULE_SET_V1.map((rule) => rule.label),
      from,
      to,
    });
    expect(Object.fromEntries(otherCounts)).toEqual({ diaper: 3 });
  });

  it("aggregate: renamed labels never match the allowlist (no fuzzy match)", async () => {
    const userId = await seedAccount("renamed", [
      ...IN_WINDOW.map((date) => ({ date, itemLabel: "Nappy" })),
      ...IN_WINDOW.map((date) => ({ date, itemLabel: "diaper changing" })),
      ...IN_WINDOW.map((date) => ({ date, itemLabel: "diapers" })),
    ]);
    const { from, to } = ruleWindow(NOW);
    const counts = await countRoutineDays({
      ownerId: userId,
      labels: MARKETING_RULE_SET_V1.map((rule) => rule.label),
      from,
      to,
    });
    expect(counts.size).toBe(0);
  });

  // ---- ELIGIBILITY (fail closed) ---------------------------------------- //

  it("no suggestion without a marketing_data grant, even with matching data", async () => {
    const userId = await seedAccount(
      "no-consent",
      IN_WINDOW.map((date) => ({ date, itemLabel: "Diaper" })),
    );
    expect(await selectSuggestionForAccount({ userId, now: NOW })).toBeNull();
  });

  it("R1 (diaper): a current grant plus three distinct days yields exactly the R1 suggestion", async () => {
    const userId = await seedAccount("r1-diaper", [
      {
        date: IN_WINDOW[0],
        itemLabel: "Diaper",
        freeText: { note: "temperature 39, called the doctor" },
      },
      { date: IN_WINDOW[1], itemLabel: "DIAPER", freeText: { value: "runny" } },
      { date: IN_WINDOW[2], itemLabel: " diaper " },
      // Decoys: medical LABEL (high count, not allowlisted) and a `poop` label.
      { date: IN_WINDOW[0], itemLabel: "Medicine" },
      { date: IN_WINDOW[1], itemLabel: "Medicine" },
      { date: IN_WINDOW[2], itemLabel: "Medicine" },
      { date: IN_WINDOW[0], itemLabel: "Poop" },
      { date: IN_WINDOW[1], itemLabel: "Poop" },
      { date: IN_WINDOW[2], itemLabel: "Poop" },
    ]);
    await grantConsent(userId);
    const suggestion = await selectSuggestionForAccount({ userId, now: NOW });
    expect(suggestion).toEqual({
      ruleId: "R1",
      category: "Diapering accessories",
      sample: "A washable changing mat",
    });
  });

  it("two distinct days stay below the threshold even with many same-day entries", async () => {
    const userId = await seedAccount("threshold", [
      { date: IN_WINDOW[0], itemLabel: "Diaper" },
      { date: IN_WINDOW[0], itemLabel: "Diaper" },
      { date: IN_WINDOW[0], itemLabel: "Diaper" },
      { date: IN_WINDOW[1], itemLabel: "Diaper" },
      { date: IN_WINDOW[1], itemLabel: "Diaper" },
    ]);
    await grantConsent(userId);
    expect(await selectSuggestionForAccount({ userId, now: NOW })).toBeNull();
  });

  it("R2 (formula) fires for a formula-only account", async () => {
    const userId = await seedAccount(
      "r2-formula",
      IN_WINDOW.map((date) => ({ date, itemLabel: "Formula" })),
    );
    await grantConsent(userId);
    expect(
      await selectSuggestionForAccount({ userId, now: NOW }),
    ).toMatchObject({
      ruleId: "R2",
      category: "Feeding accessories",
      sample: "A bottle drying rack",
    });
  });

  it("R3 (breastfeeding) fires; order proof: breastfeeding beats a matched food label (R3 before R4)", async () => {
    const userId = await seedAccount("r3-breastfeeding", [
      ...IN_WINDOW.map((date) => ({ date, itemLabel: "Breastfeeding" })),
      ...IN_WINDOW.map((date) => ({ date, itemLabel: "Food" })),
    ]);
    await grantConsent(userId);
    expect(
      await selectSuggestionForAccount({ userId, now: NOW }),
    ).toMatchObject({
      ruleId: "R3",
      sample: "A nursing pillow",
    });
  });

  it("R4 (food) fires over a matched sleep label (R4 before R5)", async () => {
    const userId = await seedAccount("r4-food", [
      ...IN_WINDOW.map((date) => ({ date, itemLabel: "Food" })),
      ...IN_WINDOW.map((date) => ({ date, itemLabel: "Sleep" })),
    ]);
    await grantConsent(userId);
    expect(
      await selectSuggestionForAccount({ userId, now: NOW }),
    ).toMatchObject({
      ruleId: "R4",
      sample: "A silicone suction plate",
    });
  });

  it("R5 (sleep) fires for a sleep-only account", async () => {
    const userId = await seedAccount(
      "r5-sleep",
      IN_WINDOW.map((date) => ({ date, itemLabel: "Sleep" })),
    );
    await grantConsent(userId);
    expect(
      await selectSuggestionForAccount({ userId, now: NOW }),
    ).toMatchObject({
      ruleId: "R5",
      category: "Sleep-environment accessories",
      sample: "A cot sheet set",
    });
  });

  it("R1 wins over every later rule (at most one suggestion, set order)", async () => {
    const userId = await seedAccount("all-rules", [
      ...IN_WINDOW.map((date) => ({ date, itemLabel: "Diaper" })),
      ...IN_WINDOW.map((date) => ({ date, itemLabel: "Formula" })),
      ...IN_WINDOW.map((date) => ({ date, itemLabel: "Breastfeeding" })),
      ...IN_WINDOW.map((date) => ({ date, itemLabel: "Food" })),
      ...IN_WINDOW.map((date) => ({ date, itemLabel: "Sleep" })),
    ]);
    await grantConsent(userId);
    expect(
      await selectSuggestionForAccount({ userId, now: NOW }),
    ).toMatchObject({
      ruleId: "R1",
    });
  });

  it("withdrawal stops selection immediately", async () => {
    const userId = await seedAccount(
      "withdrawn",
      IN_WINDOW.map((date) => ({ date, itemLabel: "Diaper" })),
    );
    await grantConsent(userId);
    expect(
      await selectSuggestionForAccount({ userId, now: NOW }),
    ).toMatchObject({
      ruleId: "R1",
    });
    await recordConsentEvent(pool, {
      userId,
      purpose: "marketing_data",
      action: "withdrawn",
      textVersion: MARKETING_CONSENT_TEXT_VERSION,
      source: "account_settings",
    });
    expect(await selectSuggestionForAccount({ userId, now: NOW })).toBeNull();
    expect(
      await consentStateForUser(
        pool,
        userId,
        "marketing_data",
        MARKETING_CONSENT_TEXT_VERSION,
      ),
    ).toEqual({ kind: "withdrawn" });
  });

  it("a stale consent-text version is not consent (no suggestion)", async () => {
    const userId = await seedAccount(
      "stale-version",
      IN_WINDOW.map((date) => ({ date, itemLabel: "Formula" })),
    );
    await recordConsentEvent(pool, {
      userId,
      purpose: "marketing_data",
      action: "granted",
      textVersion: "2020-01-01.stale.1",
      source: "account_settings",
    });
    expect(await selectSuggestionForAccount({ userId, now: NOW })).toBeNull();
  });

  it("flag off (or unknown mode): no suggestion and NO CARE READ at all", async () => {
    const userId = await seedAccount(
      "flag-off",
      IN_WINDOW.map((date) => ({ date, itemLabel: "Diaper" })),
    );
    await grantConsent(userId);
    const audit = auditAppPool();
    try {
      // Flag absent → inert: not even the consent row is read.
      expect(
        await selectSuggestionForAccount({ userId, now: NOW, env: {} }),
      ).toBeNull();
      expect(audit.statements).toHaveLength(0);
      // Unknown mode is equally inert even with MARKETING_ENABLED=true.
      expect(
        await selectSuggestionForAccount({
          userId,
          now: NOW,
          env: { MARKETING_ENABLED: "true" },
        }),
      ).toBeNull();
      expect(audit.statements).toHaveLength(0);
      // Self-host ignores the flag entirely.
      expect(
        await selectSuggestionForAccount({
          userId,
          now: NOW,
          env: { DEPLOYMENT_MODE: "selfhost", MARKETING_ENABLED: "true" },
        }),
      ).toBeNull();
      expect(audit.statements).toHaveLength(0);
    } finally {
      audit.restore();
    }
    // The flag-on path with the SAME account still selects (control).
    expect(
      await selectSuggestionForAccount({ userId, now: NOW }),
    ).toMatchObject({
      ruleId: "R1",
    });
  });

  it("fails closed on a consent-store error and on an aggregate error", async () => {
    const userId = await seedAccount(
      "fail-closed",
      IN_WINDOW.map((date) => ({ date, itemLabel: "Diaper" })),
    );
    await grantConsent(userId);
    // Consent store down → "unavailable" → no suggestion.
    const brokenStore = {
      query: async () => {
        throw new Error("store down");
      },
    };
    expect(
      await selectSuggestionForAccount({
        userId,
        now: NOW,
        executor: brokenStore,
      }),
    ).toBeNull();
    // Aggregate down → no suggestion (never a fallback, never a crash).
    const brokenDb = new Proxy(
      {},
      {
        get() {
          throw new Error("aggregate down");
        },
      },
    ) as unknown as Db;
    expect(
      await selectSuggestionForAccount({ userId, now: NOW, db: brokenDb }),
    ).toBeNull();
    // Control: the real path still works after the failures.
    expect(
      await selectSuggestionForAccount({ userId, now: NOW }),
    ).toMatchObject({
      ruleId: "R1",
    });
  });

  // ---- NO-SIGNAL + QUERY AUDIT + ZERO VENDOR REQUESTS -------------------- //

  it("selection persists nothing: table set, consent events and suppression are unchanged", async () => {
    const userId = await seedAccount(
      "no-signal",
      IN_WINDOW.map((date) => ({ date, itemLabel: "Diaper" })),
    );
    await grantConsent(userId);
    const tablesBefore = await tableNames();
    const eventsBefore = await consentEventCount(userId);
    // DELTA assertion, not global emptiness: other suites legitimately own
    // consent/suppression rows in this shared disposable database.
    const suppressionBefore = await suppressionCount();
    for (let round = 0; round < 3; round += 1) {
      expect(
        await selectSuggestionForAccount({ userId, now: NOW }),
      ).toMatchObject({
        ruleId: "R1",
      });
    }
    expect(await tableNames()).toEqual(tablesBefore);
    expect(await consentEventCount(userId)).toBe(eventsBefore);
    expect(await suppressionCount()).toBe(suppressionBefore);
    // The pinned 13-table set is untouched (schema.test.ts pins it exactly;
    // here we prove selection added neither a table nor a row).
    expect(tablesBefore.filter((name) => name.startsWith("marketing"))).toEqual(
      ["marketing_consent_event", "marketing_suppression"],
    );
  });

  it("query audit: the granted path reads item_label + log_date only — never note, value or nickname", async () => {
    const userId = await seedAccount("query-audit", [
      {
        date: IN_WINDOW[0],
        itemLabel: "Diaper",
        freeText: { note: "free text that must not be read", value: "x" },
      },
      {
        date: IN_WINDOW[1],
        itemLabel: "Diaper",
        freeText: { note: "more free text", value: "y" },
      },
      { date: IN_WINDOW[2], itemLabel: "Diaper" },
    ]);
    await grantConsent(userId);
    const audit = auditAppPool();
    let suggestion: unknown;
    try {
      suggestion = await selectSuggestionForAccount({ userId, now: NOW });
    } finally {
      audit.restore();
    }
    expect(suggestion).toMatchObject({ ruleId: "R1" });
    // Every executed statement passes the free-text audit.
    expect(audit.statements.length).toBeGreaterThan(0);
    for (const statement of audit.statements) {
      expect(statement).not.toMatch(/"(note|value|nickname)"/i);
    }
    // Exactly ONE statement touches care tables, and it reads exactly the
    // two permitted columns (owner scoping via day_log.user_id).
    const careStatements = audit.statements.filter((statement) =>
      /care_entry|day_log/.test(statement),
    );
    expect(careStatements).toHaveLength(1);
    expect(careStatements[0]).toMatch(/item_label/i);
    expect(careStatements[0]).toMatch(/log_date/i);
    expect(careStatements[0]).toMatch(/day_log/i);
    expect(careStatements[0]).not.toMatch(/child_profile/i);
    // Every other statement touches only the marketing consent table.
    for (const statement of audit.statements) {
      if (!careStatements.includes(statement)) {
        expect(statement).toMatch(/marketing_consent_event/i);
      }
    }
  });

  it("zero vendor requests: a granted selection completes with every network API disabled", async () => {
    const userId = await seedAccount(
      "no-network",
      IN_WINDOW.map((date) => ({ date, itemLabel: "Diaper" })),
    );
    await grantConsent(userId);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("network disabled in this test");
    });
    try {
      const suggestion = await selectSuggestionForAccount({ userId, now: NOW });
      expect(suggestion).toMatchObject({ ruleId: "R1" });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

// Integration tests for the marketing consent foundation (SPEC-003 S3,
// issue #53; ADR-003 §2/§4/§7/§9). Skipped unless TEST_DATABASE_URL points
// at a disposable PostgreSQL 16 with the migrated schema (0003 applied by
// `npm run migrate` — the evidence run applies it twice first).
//
// Covers: the fail-closed consent-state reads (including a broken store),
// latest-event authority with stale versions, the withdrawal application
// (apply → replay → unknown account → expired/foreign tokens), CONCURRENT
// duplicate withdrawals (exactly one insert wins, uniform outcomes), the
// withdrawal rate-limit budgets, the flag-off inert path, the bounded
// request-boundary body read (an under-limit chunked body accepted
// end-to-end; an oversized chunked body rejected before parsing even with
// a valid token), and the FR-35
// export exclusion (consent/suppression rows exist but never appear in the
// export document).
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  consentStateForUser,
  recordConsentEvent,
  type MarketingExecutor,
} from "../../src/server/marketing/consent";
import { MARKETING_CONSENT_TEXT_VERSION } from "../../src/server/marketing/consent-text";
import { marketingEnabled } from "../../src/server/marketing/flags";
import { serializeOwnerExport } from "../../src/server/care/export";
import { applyWithdrawal, enforceWithdrawRateLimits } from "../../src/server/marketing/withdrawal";
import {
  createWithdrawalToken,
  suppressionSubjectHash,
} from "../../src/server/marketing/tokens";
import { handleWithdrawalRequest } from "../../src/server/handlers/marketing-withdraw";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const describeDb = TEST_DATABASE_URL ? describe : describe.skip;

const SECRET = "integration-test-secret-not-a-real-secret-0123456789";

// The shared application pool reads DATABASE_URL lazily at first use
// (getDatabasePool); point it at the disposable database like the other
// integration suites, and pin the deterministic no-SMTP/no-mode shape.
process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.AUTH_SECRET = SECRET;
const NOW = Math.floor(Date.now() / 1000);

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
    [userId, "Nick"],
  );
  return String(rows[0]?.id);
}

async function insertDayLog(userId: string, childId: string): Promise<string> {
  const rows = await query(
    `INSERT INTO day_log (user_id, child_id, log_date, config_snapshot)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [userId, childId, "2026-11-28", JSON.stringify({ items: [{ label: "Feed" }] })],
  );
  return String(rows[0]?.id);
}

async function insertEntry(logId: string): Promise<void> {
  await query(
    `INSERT INTO care_entry (day_log_id, item_index, item_label, occurred_time, client_key)
     VALUES ($1, $2, $3, $4, $5)`,
    [logId, 0, "Feed", "08:30:00", randomUUID()],
  );
}

// -- suite ---------------------------------------------------------------- //

describeDb("marketing consent foundation (#53; ADR-003)", () => {
  beforeAll(() => {
    pool = new Pool({ connectionString: TEST_DATABASE_URL });
  });

  afterAll(async () => {
    await pool.end();
  });

  it("consent state derives from the latest event and fails closed", async () => {
    const userId = await insertUser("consent");
    expect(
      await consentStateForUser(pool, userId, "marketing_data", MARKETING_CONSENT_TEXT_VERSION),
    ).toEqual({ kind: "none" });

    await recordConsentEvent(pool, {
      userId,
      purpose: "marketing_data",
      action: "granted",
      textVersion: MARKETING_CONSENT_TEXT_VERSION,
      source: "account_settings",
    });
    expect(
      await consentStateForUser(pool, userId, "marketing_data", MARKETING_CONSENT_TEXT_VERSION),
    ).toEqual({ kind: "granted" });

    // A grant under a stale text version is NOT consent (ADR-003 §2).
    await query(`DELETE FROM marketing_consent_event WHERE user_id = $1`, [userId]);
    await recordConsentEvent(pool, {
      userId,
      purpose: "marketing_data",
      action: "granted",
      textVersion: "2020-01-01.stale.1",
      source: "account_settings",
    });
    expect(
      await consentStateForUser(pool, userId, "marketing_data", MARKETING_CONSENT_TEXT_VERSION),
    ).toEqual({ kind: "stale_version" });

    // Withdrawal event (via the real application path) → withdrawn.
    const { token } = createWithdrawalToken({
      secret: SECRET,
      userId,
      purpose: "marketing_data",
      nowSec: NOW,
    });
    const applied = await applyWithdrawal(pool, { token, secret: SECRET });
    expect(applied).toEqual({ ok: true, result: "applied" });
    expect(
      await consentStateForUser(pool, userId, "marketing_data", MARKETING_CONSENT_TEXT_VERSION),
    ).toEqual({ kind: "withdrawn" });

    // Purpose separation: marketing_email was never granted.
    expect(
      await consentStateForUser(pool, userId, "marketing_email", MARKETING_CONSENT_TEXT_VERSION),
    ).toEqual({ kind: "none" });
  });

  it("a broken store resolves to unavailable, never to consent", async () => {
    const broken: MarketingExecutor = {
      query: async () => {
        throw new Error("store down");
      },
    };
    expect(
      await consentStateForUser(broken, "any-user", "marketing_data", MARKETING_CONSENT_TEXT_VERSION),
    ).toEqual({ kind: "unavailable" });
  });

  it("withdrawal is single-use and replay-safe; failures stay uniform", async () => {
    const userId = await insertUser("withdraw");
    const { token, jti } = createWithdrawalToken({
      secret: SECRET,
      userId,
      purpose: "marketing_data",
      nowSec: NOW,
    });

    const first = await applyWithdrawal(pool, { token, secret: SECRET });
    expect(first).toEqual({ ok: true, result: "applied" });

    // Replay of the SAME token: already applied, no second event.
    const replay = await applyWithdrawal(pool, { token, secret: SECRET });
    expect(replay).toEqual({ ok: true, result: "already_applied" });
    const events = await query(
      `SELECT id FROM marketing_consent_event WHERE token_jti = $1`,
      [jti],
    );
    expect(events).toHaveLength(1);

    // Invalid / foreign-signed / expired tokens: typed rejections.
    expect(
      await applyWithdrawal(pool, { token: "garbage", secret: SECRET }),
    ).toEqual({ ok: false, reason: "invalid_token" });
    const foreign = createWithdrawalToken({
      secret: "other-secret",
      userId,
      purpose: "marketing_data",
      nowSec: NOW,
    });
    expect(
      await applyWithdrawal(pool, { token: foreign.token, secret: SECRET }),
    ).toEqual({ ok: false, reason: "invalid_token" });
    const expired = createWithdrawalToken({
      secret: SECRET,
      userId,
      purpose: "marketing_data",
      nowSec: NOW - 30 * 24 * 60 * 60 - 1,
    });
    expect(
      await applyWithdrawal(pool, { token: expired.token, secret: SECRET }),
    ).toEqual({ ok: false, reason: "invalid_token" });

    // A token for an account that does not exist: uniform rejection, no
    // existence disclosure, no row.
    const ghost = createWithdrawalToken({
      secret: SECRET,
      userId: "ghost-user-" + randomUUID(),
      purpose: "marketing_data",
      nowSec: NOW,
    });
    expect(
      await applyWithdrawal(pool, { token: ghost.token, secret: SECRET }),
    ).toEqual({ ok: false, reason: "unknown_account" });
    expect(
      await query(
        `SELECT id FROM marketing_consent_event WHERE token_jti = $1`,
        [ghost.jti],
      ),
    ).toHaveLength(0);
  });

  it("concurrent duplicate withdrawals insert exactly one event", async () => {
    const userId = await insertUser("race");
    const { token, jti } = createWithdrawalToken({
      secret: SECRET,
      userId,
      purpose: "marketing_data",
      nowSec: NOW,
    });
    // Five simultaneous attempts with the same token (same jti): the unique
    // constraint decides; every outcome is applied-or-already-applied.
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        applyWithdrawal(pool, { token, secret: SECRET }),
      ),
    );
    const appliedCount = results.filter(
      (r) => r.ok && r.result === "applied",
    ).length;
    const alreadyCount = results.filter(
      (r) => r.ok && r.result === "already_applied",
    ).length;
    expect(appliedCount).toBe(1);
    expect(alreadyCount).toBe(4);
    expect(
      await query(`SELECT id FROM marketing_consent_event WHERE token_jti = $1`, [jti]),
    ).toHaveLength(1);
  });

  it("withdrawal rate limits are per-IP and per-token, independent budgets", async () => {
    const ip = `198.51.100.${Math.floor(Math.random() * 200) + 10}`;
    const tokenA = `tok-a-${randomUUID()}`;
    // IP budget: 10 per hour (limit hit on the 11th).
    for (let count = 0; count < 10; count += 1) {
      const response = await enforceWithdrawRateLimits(ip, `tok-${randomUUID()}`);
      expect(response).toBeNull();
    }
    const eleventh = await enforceWithdrawRateLimits(ip, `tok-${randomUUID()}`);
    expect(eleventh?.status).toBe(429);
    // A DIFFERENT IP is unaffected.
    expect(await enforceWithdrawRateLimits("203.0.113.9", `tok-${randomUUID()}`)).toBeNull();
    // Per-token budget: 10 per hour for the same token value.
    for (let count = 0; count < 10; count += 1) {
      expect(await enforceWithdrawRateLimits(`198.0.2.${count + 1}`, tokenA)).toBeNull();
    }
    expect((await enforceWithdrawRateLimits("198.0.2.99", tokenA))?.status).toBe(429);
  });

  it("the flag stays default-off and inert (no rows written while disabled)", () => {
    // Shipped default: flag absent → false, regardless of mode.
    expect(marketingEnabled({})).toBe(false);
    expect(
      marketingEnabled({ DEPLOYMENT_MODE: "selfhost", MARKETING_ENABLED: "true" }),
    ).toBe(false);
    expect(
      marketingEnabled({ DEPLOYMENT_MODE: "cloud", MARKETING_ENABLED: "true" }),
    ).toBe(true);
  });

  it("the request boundary accepts an UNDER-LIMIT chunked body end-to-end", async () => {
    // Reviewer loop 1 P2 follow-up: the bounded-body fix must not reject
    // legitimate small bodies. A real fetch-style Request gives a
    // ReadableStream body with NO Content-Length (chunked-style upload);
    // the whole flow runs through handleWithdrawalRequest exactly as the
    // nitro event drives it.
    const userId = await insertUser("boundary-accept");
    const { token, jti } = createWithdrawalToken({
      secret: SECRET,
      userId,
      purpose: "marketing_data",
      nowSec: NOW,
    });
    const body = new Request("https://withdraw.test/post", {
      method: "POST",
      body: new URLSearchParams({ token }).toString(),
    });
    const response = await handleWithdrawalRequest({
      method: "POST",
      headers: new Headers({
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://withdraw.test",
      }),
      ip: `198.51.200.${Math.floor(Math.random() * 200) + 10}`,
      body: body.body,
      env: {
        DEPLOYMENT_MODE: "cloud",
        MARKETING_ENABLED: "true",
        APP_URL: "https://withdraw.test",
        AUTH_SECRET: SECRET,
      },
    });
    expect(response.status).toBe(200);
    expect((await response.text()).includes("Request received")).toBe(true);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    // The under-limit body was fully accepted: exactly one withdrawn event.
    expect(
      await query(
        `SELECT id, action FROM marketing_consent_event WHERE token_jti = $1`,
        [jti],
      ),
    ).toHaveLength(1);
    expect(
      await query(
        `SELECT id FROM marketing_consent_event WHERE token_jti = $1 AND action = 'withdrawn'`,
        [jti],
      ),
    ).toHaveLength(1);
  });

  it("the request boundary rejects an OVERSIZED chunked body before parsing even with a valid token", async () => {
    // The oversize request must answer the uniform page WITHOUT consuming
    // the rest of the stream or writing any row — even though the carried
    // token is perfectly valid.
    const userId = await insertUser("boundary-oversize");
    const { token, jti } = createWithdrawalToken({
      secret: SECRET,
      userId,
      purpose: "marketing_data",
      nowSec: NOW,
    });
    const prefix = new TextEncoder().encode(`token=${token}&pad=`);
    const chunkCount = 40; // 40 × 8 KiB = 320 KiB ≫ 64 KiB cap
    let chunkIndex = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (chunkIndex >= chunkCount) {
            controller.close();
            return;
          }
          controller.enqueue(
            chunkIndex === 0
              ? prefix
              : new TextEncoder().encode("a".repeat(8 * 1024)),
          );
          chunkIndex += 1;
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const response = await handleWithdrawalRequest({
      method: "POST",
      headers: new Headers({
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://withdraw.test",
      }),
      ip: `198.51.201.${Math.floor(Math.random() * 200) + 10}`,
      body: stream,
      env: {
        DEPLOYMENT_MODE: "cloud",
        MARKETING_ENABLED: "true",
        APP_URL: "https://withdraw.test",
        AUTH_SECRET: SECRET,
      },
    });
    expect(response.status).toBe(200);
    expect((await response.text()).includes("Request received")).toBe(true);
    // The transfer was aborted mid-stream (cancel before full consumption)
    // and the valid token was never parsed or applied.
    expect(cancelled).toBe(true);
    expect(
      await query(
        `SELECT id FROM marketing_consent_event WHERE token_jti = $1`,
        [jti],
      ),
    ).toHaveLength(0);
  });

  it("consent and suppression rows are absent from the FR-35 export", async () => {
    // Seed a real account with care data AND marketing rows.
    const userId = await insertUser("export");
    const email = (
      await query(`SELECT email FROM "user" WHERE id = $1`, [userId])
    )[0]?.email as string;
    const childId = await insertChild(userId);
    const logId = await insertDayLog(userId, childId);
    await insertEntry(logId);
    await recordConsentEvent(pool, {
      userId,
      purpose: "marketing_data",
      action: "granted",
      textVersion: MARKETING_CONSENT_TEXT_VERSION,
      source: "account_settings",
    });
    const hash = suppressionSubjectHash(email, SECRET);
    await query(
      `INSERT INTO marketing_suppression (subject_hash, reason, source)
       VALUES ($1, 'withdrawal', 'account_settings')
       ON CONFLICT (subject_hash) DO NOTHING`,
      [hash],
    );

    // The rows exist.
    expect(
      await query(`SELECT id FROM marketing_consent_event WHERE user_id = $1`, [userId]),
    ).toHaveLength(1);
    expect(
      await query(`SELECT subject_hash FROM marketing_suppression WHERE subject_hash = $1`, [hash]),
    ).toHaveLength(1);

    // The Export v1 document carries none of them (ADR-003 condition 3):
    // no marketing keys, no consent purpose/action/text, no subject hash.
    const outcome = await serializeOwnerExport(userId, email);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      const document = JSON.parse(outcome.body) as Record<string, unknown>;
      expect(Object.keys(document).sort()).toEqual([
        "account",
        "children",
        "exported_at",
        "logs",
        "schema_version",
        "templates",
      ]);
      const body = outcome.body;
      expect(body.includes("marketing")).toBe(false);
      expect(body.includes(MARKETING_CONSENT_TEXT_VERSION)).toBe(false);
      expect(body.includes(hash)).toBe(false);
      expect(body.includes("granted")).toBe(false);
      expect(body.includes("withdrawn")).toBe(false);
    }
  });
});

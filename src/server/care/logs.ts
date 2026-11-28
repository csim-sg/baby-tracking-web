/**
 * Owner-scoped day-log service (issue #26; SPEC §Server operations
 * `logs.*`; FR-15–FR-17, FR-20, FR-22; AC-04/AC-05/AC-06).
 *
 * Plain server-side functions over the #23 schema via Drizzle, mirroring
 * `templates.ts`. The OWNER always comes from the session; every query
 * filters by `user_id`; a foreign id is indistinguishable from a missing
 * one — NOT_FOUND (FR-22).
 *
 * Rules enforced here:
 * - ONE log per child/date (FR-17): the create check and the insert run in
 *   ONE transaction serialized by a per-child advisory lock, so concurrent
 *   creates cannot both pass the lookup (the #24 cap mechanism). A
 *   duplicate create returns CONFLICT 409 carrying the EXISTING log id so
 *   the UI can open it instead of overwriting or merging.
 * - Immutable date/layout (FR-17; D3): there is no update operation —
 *   nothing may write `log_date` or `config_snapshot` after insert.
 * - Snapshot on create (D4): the owner-scoped template row's UNTRUSTED
 *   config goes through `snapshotTemplateConfig` (#25 contract) and only
 *   the validated deep copy is stored; a stored template config that fails
 *   validation returns the generic INTERNAL — never unvalidated JSON.
 *   `template_id` is provenance only.
 * - Snapshot on read (D5): `config_snapshot` is untrusted `jsonb` and is
 *   re-validated before it leaves the server; a corrupt row returns the
 *   generic INTERNAL, mirroring #25's read-revalidation.
 * - History (FR-20; TR-04; D12): fixed 30 per page, order
 *   `(log_date DESC, id DESC)`, keyset predicate on the row value
 *   `(log_date, id) < (cursor.date, cursor.id)` over the committed
 *   `day_log_user_id_log_date_id_idx` index; entry counts for the page
 *   come from ONE aggregate query over the page's log ids — no per-row N+1
 *   and no `care_entry` scan.
 * - Writes are transactional per request (TR-08). Deleting a log cascades
 *   its entries at the database level (#23 FK); deleting a template only
 *   nulls provenance and never touches the snapshot.
 *
 * This module imports no Stripe, no billing, and no deployment mode
 * (ARCH-002 care-service boundary).
 */

import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  HISTORY_PAGE_SIZE,
  encodeHistoryCursor,
  isUuidShape,
  validateLogDate,
} from "../../domain/care-values";
import {
  validateTemplateConfig,
  type TemplateConfigV1,
} from "../../domain/sheet-config";
import { getDb } from "../db/client";
import {
  careEntries,
  childProfiles,
  dayLogs,
  sheetTemplates,
} from "../db/schema";
import {
  conflictError,
  internalError,
  notFoundError,
  validationError,
  type Envelope,
} from "../envelope";
import { snapshotTemplateConfig } from "./templates";

export type EntryView = {
  id: string;
  dayLogId: string;
  itemIndex: number;
  itemLabel: string;
  /** 24-hour HH:MM (the `time` column normalizes to HH:MM:SS on read). */
  occurredTime: string;
  value: string | null;
  note: string | null;
  clientKey: string;
  createdAt: string;
  /**
   * D11: the lossless optimistic-concurrency token — the EXACT database
   * `updated_at` (microsecond string), never a millisecond `Date`.
   */
  updatedAtToken: string;
};

export type LogView = {
  id: string;
  childId: string;
  childNickname: string;
  logDate: string;
  templateId: string | null;
  config: TemplateConfigV1;
  configVersion: number;
  createdAt: string;
  updatedAt: string;
  entries: EntryView[];
};

export type LogListItem = {
  id: string;
  childId: string;
  childNickname: string;
  logDate: string;
  entryCount: number;
  updatedAt: string;
};

export type HistoryPage = {
  items: LogListItem[];
  /** Opaque cursor for the next page; null on the last page. */
  nextCursor: string | null;
};

/** Selects the entry columns plus the lossless D11 token expression. */
export const entryColumns = {
  id: careEntries.id,
  dayLogId: careEntries.dayLogId,
  itemIndex: careEntries.itemIndex,
  itemLabel: careEntries.itemLabel,
  occurredTime: careEntries.occurredTime,
  value: careEntries.value,
  note: careEntries.note,
  clientKey: careEntries.clientKey,
  createdAt: careEntries.createdAt,
  updatedAtToken: sql<string>`to_char(${careEntries.updatedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
};

export function toEntryView(row: {
  id: string;
  dayLogId: string;
  itemIndex: number;
  itemLabel: string;
  occurredTime: string;
  value: string | null;
  note: string | null;
  clientKey: string;
  createdAt: Date;
  updatedAtToken: string;
}): EntryView {
  return {
    id: row.id,
    dayLogId: row.dayLogId,
    itemIndex: row.itemIndex,
    itemLabel: row.itemLabel,
    // D7: normalize the `time` read back to the HH:MM shape accepted on input.
    occurredTime: String(row.occurredTime).slice(0, 5),
    value: row.value,
    note: row.note,
    clientKey: row.clientKey,
    createdAt: row.createdAt.toISOString(),
    updatedAtToken: row.updatedAtToken,
  };
}

/**
 * D5: revalidates one stored (untrusted) `config_snapshot`. Returns null
 * when corrupt — the caller surfaces a generic INTERNAL (never the stored
 * JSON), exactly like #25's stored-config revalidation.
 */
function revalidateSnapshot(raw: unknown): TemplateConfigV1 | null {
  const validated = validateTemplateConfig(raw);
  return "config" in validated ? validated.config : null;
}

/** `logs.list` (read): newest first, 30 per page, optional child filter. */
export async function listLogs(
  ownerId: string,
  options: { childId?: string; cursor?: { date: string; id: string } },
): Promise<Envelope<HistoryPage>> {
  const conditions = [eq(dayLogs.userId, ownerId)];
  if (options.childId !== undefined) {
    // A malformed filter is input validation (D12); a well-formed foreign
    // child simply yields an empty page below.
    if (!isUuidShape(options.childId)) {
      return validationError({ childId: "Choose a child profile." });
    }
    conditions.push(eq(dayLogs.childId, options.childId));
  }
  if (options.cursor) {
    // D12: the cursor must be strictly shaped before it reaches a cast.
    const cursorDate = validateLogDate(options.cursor.date);
    if ("problem" in cursorDate || !isUuidShape(options.cursor.id)) {
      return validationError({ cursor: "This page link is not valid." });
    }
    // D12 keyset: the row value comparison keeps same-date logs across
    // children stable (no skip, no repeat) over the committed index.
    conditions.push(
      sql`(${dayLogs.logDate}, ${dayLogs.id}) < (${cursorDate.value}::date, ${options.cursor.id}::uuid)`,
    );
  }
  const rows = await getDb()
    .select({
      id: dayLogs.id,
      childId: dayLogs.childId,
      logDate: dayLogs.logDate,
      updatedAt: dayLogs.updatedAt,
      childNickname: childProfiles.nickname,
    })
    .from(dayLogs)
    .innerJoin(childProfiles, eq(childProfiles.id, dayLogs.childId))
    .where(and(...conditions))
    .orderBy(desc(dayLogs.logDate), desc(dayLogs.id))
    // One extra row detects a next page without a second query.
    .limit(HISTORY_PAGE_SIZE + 1);

  const hasMore = rows.length > HISTORY_PAGE_SIZE;
  const page = hasMore ? rows.slice(0, HISTORY_PAGE_SIZE) : rows;
  const pageIds = page.map((row) => row.id);

  // ONE aggregate query for the page's entry counts (TR-04: no N+1, no
  // care_entry scan — the in-list rides the primary key).
  const counts = new Map<string, number>();
  if (pageIds.length > 0) {
    const counted = await getDb()
      .select({
        dayLogId: careEntries.dayLogId,
        total: sql<number>`count(*)::int`,
      })
      .from(careEntries)
      .where(inArray(careEntries.dayLogId, pageIds))
      .groupBy(careEntries.dayLogId);
    for (const row of counted) {
      counts.set(row.dayLogId, row.total);
    }
  }

  const items: LogListItem[] = page.map((row) => ({
    id: row.id,
    childId: row.childId,
    childNickname: row.childNickname,
    logDate: String(row.logDate),
    entryCount: counts.get(row.id) ?? 0,
    updatedAt: row.updatedAt.toISOString(),
  }));

  const nextCursor = hasMore
    ? encodeHistoryCursor({
        date: String(page[page.length - 1].logDate),
        id: page[page.length - 1].id,
      })
    : null;
  return { ok: true, data: { items, nextCursor } };
}

/**
 * `logs.get` (read): one OWNED log plus its entries and the re-validated
 * snapshot. Resolves by log id or by `(childId, logDate)` (SPEC operation
 * table); foreign/absent ids are the same NOT_FOUND.
 */
export async function getLog(
  ownerId: string,
  selector: { logId: string } | { childId: string; logDate: string },
): Promise<Envelope<LogView>> {
  const conditions = [eq(dayLogs.userId, ownerId)];
  if ("logId" in selector) {
    // D6: a malformed id reads as missing — it must never reach the
    // PostgreSQL uuid cast (which would throw).
    if (!isUuidShape(selector.logId)) {
      return notFoundError();
    }
    conditions.push(eq(dayLogs.id, selector.logId));
  } else {
    if (!isUuidShape(selector.childId)) {
      return notFoundError();
    }
    const date = validateLogDate(selector.logDate);
    if ("problem" in date) {
      return validationError({ date: date.problem });
    }
    conditions.push(eq(dayLogs.childId, selector.childId));
    conditions.push(eq(dayLogs.logDate, date.value));
  }
  const rows = await getDb()
    .select({
      id: dayLogs.id,
      childId: dayLogs.childId,
      logDate: dayLogs.logDate,
      templateId: dayLogs.templateId,
      configSnapshot: dayLogs.configSnapshot,
      configVersion: dayLogs.configVersion,
      createdAt: dayLogs.createdAt,
      updatedAt: dayLogs.updatedAt,
      childNickname: childProfiles.nickname,
    })
    .from(dayLogs)
    .innerJoin(childProfiles, eq(childProfiles.id, dayLogs.childId))
    .where(and(...conditions))
    .limit(1);
  const row = rows[0];
  if (!row) {
    return notFoundError();
  }
  const config = revalidateSnapshot(row.configSnapshot);
  if (!config) {
    return internalError();
  }
  const entryRows = await getDb()
    .select(entryColumns)
    .from(careEntries)
    .where(eq(careEntries.dayLogId, row.id))
    // The committed (day_log_id, occurred_time, id) index serves this order.
    .orderBy(careEntries.occurredTime, careEntries.id);
  return {
    ok: true,
    data: {
      id: row.id,
      childId: row.childId,
      childNickname: row.childNickname,
      logDate: String(row.logDate),
      templateId: row.templateId,
      config,
      configVersion: row.configVersion,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      entries: entryRows.map(toEntryView),
    },
  };
}

/**
 * `logs.create` (write): child + date + owned template → empty log with an
 * immutable snapshot copy (D4). Duplicate child/date → CONFLICT 409 with
 * the EXISTING log id (fields.existingLogId); one-per-day is serialized by
 * a per-child advisory lock inside the create transaction (TR-08).
 */
export async function createLog(
  ownerId: string,
  rawChildId: unknown,
  rawDate: unknown,
  rawTemplateId: unknown,
): Promise<Envelope<LogView>> {
  if (!isUuidShape(rawChildId)) {
    return notFoundError();
  }
  if (!isUuidShape(rawTemplateId)) {
    return notFoundError();
  }
  const childId = rawChildId;
  const templateId = rawTemplateId;
  const date = validateLogDate(rawDate);
  if ("problem" in date) {
    return validationError({ date: date.problem });
  }

  // The child must be owned (foreign/absent → NOT_FOUND; the composite FK
  // would reject the insert at the database level anyway — this reads as
  // the same NOT_FOUND without leaking which check failed).
  const owned = await getDb()
    .select({ id: childProfiles.id, nickname: childProfiles.nickname })
    .from(childProfiles)
    .where(
      and(eq(childProfiles.id, childId), eq(childProfiles.userId, ownerId)),
    )
    .limit(1);
  if (!owned[0]) {
    return notFoundError();
  }

  const db = getDb();
  return db.transaction(async (tx) => {
    // Serialize the lookup+insert per child so two concurrent creates for
    // the same child/date cannot both pass (advisory lock released with
    // the transaction — same mechanism as the #24 child cap).
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended('toddlebook:log_create:' || ${childId}, 42))`,
    );
    const existing = await tx
      .select({ id: dayLogs.id })
      .from(dayLogs)
      .where(
        and(
          eq(dayLogs.childId, childId),
          eq(dayLogs.logDate, date.value),
          eq(dayLogs.userId, ownerId),
        ),
      )
      .limit(1);
    if (existing[0]) {
      // FR-16: never overwrite or merge — 409 with the existing id so the
      // UI opens it (issue guardrail).
      return conflictError("A log for this child and date already exists.", {
        existingLogId: existing[0].id,
      });
    }
    // D4: owner-scoped template read; only the validated deep copy lands
    // in config_snapshot. template_id is provenance only.
    const templates = await tx
      .select({ config: sheetTemplates.config })
      .from(sheetTemplates)
      .where(
        and(
          eq(sheetTemplates.id, templateId),
          eq(sheetTemplates.userId, ownerId),
        ),
      )
      .limit(1);
    const template = templates[0];
    if (!template) {
      return notFoundError();
    }
    const snapshot = snapshotTemplateConfig(template.config);
    if ("problems" in snapshot) {
      // The stored template config failed validation: generic INTERNAL,
      // never unvalidated JSON (D4).
      return internalError();
    }
    const inserted = await tx
      .insert(dayLogs)
      .values({
        userId: ownerId,
        childId,
        logDate: date.value,
        templateId,
        configSnapshot: snapshot.snapshot.config,
        configVersion: snapshot.snapshot.configVersion,
      })
      .returning();
    const row = inserted[0];
    if (!row) {
      return internalError();
    }
    // A fresh log has no entries; the view is built entirely from data
    // read/written inside THIS transaction (no cross-connection read).
    return {
      ok: true,
      data: {
        id: row.id,
        childId: row.childId,
        childNickname: owned[0].nickname,
        logDate: String(row.logDate),
        templateId: row.templateId,
        config: snapshot.snapshot.config,
        configVersion: row.configVersion,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
        entries: [],
      },
    };
  });
}

/**
 * `logs.delete` (delete): removes the OWNED log; entries cascade at the
 * database level (#23 `on delete cascade`). Empty logs may be deleted and
 * recreated (FR-17); the explicit confirmation flag is enforced by the
 * server-function wrapper.
 */
export async function deleteLog(
  ownerId: string,
  logId: string,
): Promise<Envelope<{ deleted: true }>> {
  if (!isUuidShape(logId)) {
    // D6: malformed id — never reach the uuid cast.
    return notFoundError();
  }
  const deleted = await getDb()
    .delete(dayLogs)
    .where(and(eq(dayLogs.id, logId), eq(dayLogs.userId, ownerId)))
    .returning({ id: dayLogs.id });
  if (deleted.length === 0) {
    return notFoundError();
  }
  return { ok: true, data: { deleted: true } };
}

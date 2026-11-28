/**
 * Owner-scoped care-entry service (issue #26; SPEC §Server operations
 * `entries.*`; FR-18, FR-19, FR-22; AC-04/AC-06; TR-08).
 *
 * `care_entry` has NO `user_id` column (SPEC §Data Model): the owner is
 * reached through `day_log` in EVERY query below — the join/filter is the
 * ownership boundary, and the composite owner keys keep the parent log
 * owner-checked at the database level too.
 *
 * Rules enforced here:
 * - Idempotent create (FR-19; D8): ONE transaction per request, serialized
 *   on the parent log row (`SELECT … FOR UPDATE`), in this order —
 *   (a) owner-scoped log lookup → NOT_FOUND; (b) `(day_log_id, client_key)`
 *   lookup: matching content (after the SAME normalization) returns the
 *   existing entry, different content → CONFLICT 409; (c) the 300-entry
 *   cap → LIMIT 422; (d) insert. A retry on a full log therefore returns
 *   the existing entry, not LIMIT, and the `unique (day_log_id,
 *   client_key)` constraint stays the database backstop.
 * - Item label (D9): copied from `config_snapshot.items[itemIndex].label`
 *   at write time; the index must satisfy
 *   `0 <= itemIndex < items.length` (stricter than the column's 0..15
 *   check, because a two-day sheet has at most 7 items); an edit that
 *   changes the index re-derives the label — client input never writes it.
 * - Parent timestamp (TR-08; D10): every entry write updates
 *   `day_log.updated_at` in the SAME transaction as the entry write.
 * - Optimistic concurrency (FR-19; D11): the token is the exact database
 *   `updated_at` rendered losslessly (`to_char … .US"Z"`), because
 *   `timestamptz` is microsecond-precision while a JavaScript `Date` is
 *   millisecond-precision — a naive round trip would make every edit
 *   conflict. The update is a single
 *   `UPDATE … WHERE id AND updated_at = $token::timestamptz AND owner`,
 *   where the owner is re-checked through `day_log` INSIDE the same
 *   statement (atomic owner predicate, FR-22) — zero rows updated →
 *   CONFLICT 409, never silent last-write-wins.
 *
 * This module imports no Stripe, no billing, and no deployment mode
 * (ARCH-002 care-service boundary).
 */

import { and, eq, sql } from "drizzle-orm";
import {
  MAX_ENTRIES_PER_LOG,
  isOccToken,
  isUuidShape,
  validateEntryNote,
  validateEntryValue,
  validateOccurredTime,
} from "../../domain/care-values";
import { validateTemplateConfig } from "../../domain/sheet-config";
import { getDb } from "../db/client";
import { careEntries, dayLogs } from "../db/schema";
import {
  conflictError,
  internalError,
  limitError,
  notFoundError,
  validationError,
  type Envelope,
} from "../envelope";
import { entryColumns, toEntryView, type EntryView } from "./logs";

/** FR-18: at most 300 entries per log (re-exported for callers). */
export { MAX_ENTRIES_PER_LOG };

/** The validated, normalized content of an entry write. */
type EntryContent = {
  itemIndex: number;
  occurredTime: string;
  value: string | null;
  note: string | null;
};

/**
 * D8(b): compares incoming content with a stored entry AFTER the same
 * normalization both were written with, so a retry is recognized even when
 * the client echoes whitespace that trimming removes.
 */
function contentMatches(stored: EntryView, incoming: EntryContent): boolean {
  return (
    stored.itemIndex === incoming.itemIndex &&
    stored.occurredTime === incoming.occurredTime &&
    stored.value === incoming.value &&
    stored.note === incoming.note
  );
}

/**
 * `entries.create` (write): idempotent by `client_key`; enforces the
 * snapshot-derived index range (D9) and the 300 cap (FR-18) inside the
 * FOR-UPDATE-serialized transaction; bumps the parent `updated_at` (D10).
 * Values are normalized HERE (not only at the DTO boundary) so the stored
 * row and every idempotency comparison use exactly the same D7/D14
 * canonicalization — and so the service can never write an un-normalized
 * `time`/text value regardless of caller.
 */
export async function createEntry(
  ownerId: string,
  rawDayLogId: unknown,
  rawContent: EntryContent & { clientKey: string },
): Promise<Envelope<EntryView>> {
  if (!isUuidShape(rawDayLogId)) {
    return notFoundError();
  }
  if (!isUuidShape(rawContent.clientKey)) {
    // client_key is not a resource reference — a malformed one is invalid
    // input (VALIDATION), not a missing resource.
    return validationError({
      clientKey: "The client key must be a UUID.",
    });
  }
  const time = validateOccurredTime(rawContent.occurredTime);
  if ("problem" in time) {
    return validationError({ occurredTime: time.problem });
  }
  const value = validateEntryValue(rawContent.value);
  if ("problem" in value) {
    return validationError({ value: value.problem });
  }
  const note = validateEntryNote(rawContent.note);
  if ("problem" in note) {
    return validationError({ note: note.problem });
  }
  const content: EntryContent & { clientKey: string } = {
    itemIndex: rawContent.itemIndex,
    occurredTime: time.value,
    value: value.value,
    note: note.value,
    clientKey: rawContent.clientKey,
  };
  const dayLogId = rawDayLogId;
  const db = getDb();
  return db.transaction(async (tx) => {
    // (a) owner-scoped log lookup, row-locked so concurrent entry writes
    // on the same log serialize (D8; TR-08). Locking the parent also makes
    // the cap check and the parent bump race-free.
    const logRows = await tx
      .select({ id: dayLogs.id, configSnapshot: dayLogs.configSnapshot })
      .from(dayLogs)
      .where(and(eq(dayLogs.id, dayLogId), eq(dayLogs.userId, ownerId)))
      .limit(1)
      .for("update");
    const log = logRows[0];
    if (!log) {
      return notFoundError();
    }
    // (b) idempotency BEFORE the cap: a retry on a full log returns the
    // existing entry, never LIMIT (D8).
    const existingRows = await tx
      .select(entryColumns)
      .from(careEntries)
      .where(
        and(
          eq(careEntries.dayLogId, dayLogId),
          eq(careEntries.clientKey, content.clientKey),
        ),
      )
      .limit(1);
    const existing = existingRows[0];
    if (existing) {
      const view = toEntryView(existing);
      if (contentMatches(view, content)) {
        return { ok: true, data: view };
      }
      return conflictError(
        "This entry was already saved with different content.",
      );
    }
    // The snapshot is untrusted jsonb: revalidated before the label is
    // derived (D5/D9); corrupt → generic INTERNAL.
    const snapshot = validateTemplateConfig(log.configSnapshot);
    if ("problems" in snapshot) {
      return internalError();
    }
    // D9: snapshot-derived range, stricter than the column's 0..15 check.
    const { itemIndex } = content;
    if (
      !Number.isInteger(itemIndex) ||
      itemIndex < 0 ||
      itemIndex >= snapshot.config.items.length
    ) {
      return validationError({
        itemIndex: "Choose an item from this log's sheet.",
      });
    }
    // (c) the 300-entry cap (FR-18).
    const counted = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(careEntries)
      .where(eq(careEntries.dayLogId, dayLogId));
    if ((counted[0]?.total ?? 0) >= MAX_ENTRIES_PER_LOG) {
      return limitError(
        `A day log can hold up to ${MAX_ENTRIES_PER_LOG} entries.`,
      );
    }
    // (d) insert with the snapshot-derived label; the unique
    // (day_log_id, client_key) constraint remains the database backstop.
    const label = snapshot.config.items[itemIndex].label;
    const inserted = await tx
      .insert(careEntries)
      .values({
        dayLogId,
        itemIndex,
        itemLabel: label,
        occurredTime: content.occurredTime,
        value: content.value,
        note: content.note,
        clientKey: content.clientKey,
      })
      .returning({ id: careEntries.id });
    const created = inserted[0];
    if (!created) {
      return internalError();
    }
    // D10: parent timestamp moves in the same transaction.
    await tx
      .update(dayLogs)
      .set({ updatedAt: new Date() })
      .where(eq(dayLogs.id, dayLogId));
    const readBack = await tx
      .select(entryColumns)
      .from(careEntries)
      .where(eq(careEntries.id, created.id))
      .limit(1);
    const row = readBack[0];
    if (!row) {
      return internalError();
    }
    return { ok: true, data: toEntryView(row) };
  });
}

/**
 * `entries.update` (write): optimistic concurrency on the lossless token
 * (D11). Order: owner-scoped read (join through day_log) → absent/foreign
 * 404 → token-shape validation → token mismatch 409 → ONE
 * `UPDATE … WHERE id AND updated_at = $token::timestamptz AND <owner
 * through day_log>` → zero rows is 409. The owner predicate is atomic
 * with the mutation (FR-22): the pre-read cannot protect the write on its
 * own. An index change re-derives the label from the snapshot (D9); the
 * parent `updated_at` bumps in the same transaction (D10).
 */
export async function updateEntry(
  ownerId: string,
  rawEntryId: unknown,
  rawToken: unknown,
  patch: {
    itemIndex?: number;
    occurredTime?: string;
    value?: string | null;
    note?: string | null;
  },
): Promise<Envelope<EntryView>> {
  if (!isUuidShape(rawEntryId)) {
    return notFoundError();
  }
  const entryId = rawEntryId;
  // A malformed token must never reach the `::timestamptz` cast (PostgreSQL
  // would throw); a well-formed but stale token fails the predicate → 409.
  if (!isOccToken(rawToken)) {
    return validationError({
      updatedAt: "This entry's version is missing or malformed — reload.",
    });
  }
  const token = rawToken;
  const hasIndex = patch.itemIndex !== undefined;
  const hasTime = patch.occurredTime !== undefined;
  const hasValue = patch.value !== undefined;
  const hasNote = patch.note !== undefined;
  if (!hasIndex && !hasTime && !hasValue && !hasNote) {
    return validationError({
      entry: "Change the time, item, value, or note before saving.",
    });
  }
  if (hasIndex) {
    const providedIndex = patch.itemIndex;
    if (
      typeof providedIndex !== "number" ||
      !Number.isInteger(providedIndex) ||
      providedIndex < 0
    ) {
      return validationError({
        itemIndex: "Choose an item from this log's sheet.",
      });
    }
  }
  let occurredTime: string | undefined;
  if (hasTime) {
    const time = validateOccurredTime(patch.occurredTime);
    if ("problem" in time) {
      return validationError({ occurredTime: time.problem });
    }
    occurredTime = time.value;
  }
  let value: string | null | undefined;
  if (hasValue) {
    const validatedValue = validateEntryValue(patch.value);
    if ("problem" in validatedValue) {
      return validationError({ value: validatedValue.problem });
    }
    value = validatedValue.value;
  }
  let note: string | null | undefined;
  if (hasNote) {
    const validatedNote = validateEntryNote(patch.note);
    if ("problem" in validatedNote) {
      return validationError({ note: validatedNote.problem });
    }
    note = validatedNote.value;
  }

  const db = getDb();
  // Owner-scoped pre-read (the entry has no user_id — reach the owner
  // through day_log). The UPDATE predicate re-checks the token, so a row
  // changed between this read and the write still conflicts safely.
  const currentRows = await db
    .select({
      id: careEntries.id,
      dayLogId: careEntries.dayLogId,
      itemIndex: careEntries.itemIndex,
      itemLabel: careEntries.itemLabel,
      occurredTime: careEntries.occurredTime,
      value: careEntries.value,
      note: careEntries.note,
      clientKey: careEntries.clientKey,
      createdAt: careEntries.createdAt,
      updatedAtToken: entryColumns.updatedAtToken,
      configSnapshot: dayLogs.configSnapshot,
    })
    .from(careEntries)
    .innerJoin(dayLogs, eq(dayLogs.id, careEntries.dayLogId))
    .where(and(eq(careEntries.id, entryId), eq(dayLogs.userId, ownerId)))
    .limit(1);
  const current = currentRows[0];
  if (!current) {
    return notFoundError();
  }
  const stale = current.updatedAtToken !== token;
  if (stale) {
    return conflictError(
      "This entry changed after you loaded it. Reload to get the latest version.",
    );
  }
  // D9: an index change re-derives the label from the snapshot. The
  // snapshot is untrusted jsonb → revalidated (D5); corrupt → INTERNAL.
  let itemIndex: number | undefined;
  let itemLabel: string | undefined;
  if (hasIndex) {
    const nextIndex = patch.itemIndex;
    if (
      typeof nextIndex !== "number" ||
      !Number.isInteger(nextIndex) ||
      nextIndex < 0
    ) {
      return validationError({
        itemIndex: "Choose an item from this log's sheet.",
      });
    }
    const snapshot = validateTemplateConfig(current.configSnapshot);
    if ("problems" in snapshot) {
      return internalError();
    }
    if (nextIndex >= snapshot.config.items.length) {
      return validationError({
        itemIndex: "Choose an item from this log's sheet.",
      });
    }
    itemIndex = nextIndex;
    itemLabel = snapshot.config.items[nextIndex].label;
  }

  const set: Partial<typeof careEntries.$inferInsert> = {
    updatedAt: new Date(),
  };
  if (itemIndex !== undefined) {
    set.itemIndex = itemIndex;
    set.itemLabel = itemLabel;
  }
  if (occurredTime !== undefined) {
    set.occurredTime = occurredTime;
  }
  if (value !== undefined) {
    set.value = value;
  }
  if (note !== undefined) {
    set.note = note;
  }

  return db.transaction(async (tx) => {
    // Owner-scoped parent lock FIRST (the same serialization pattern as
    // `createEntry`'s FOR UPDATE): the lock re-checks ownership at
    // mutation time and pins the parent row, so no concurrent ownership
    // change can commit while the entry write runs. A parent that left
    // this owner between the pre-read and this transaction reads as
    // NOT_FOUND — never as a cross-owner write (FR-22).
    const lockedParent = await tx
      .select({ id: dayLogs.id })
      .from(dayLogs)
      .where(and(eq(dayLogs.id, current.dayLogId), eq(dayLogs.userId, ownerId)))
      .limit(1)
      .for("update");
    if (lockedParent.length === 0) {
      return notFoundError();
    }
    // D11 + FR-22: the single guarded UPDATE carries the entry id, the
    // lossless token, AND the owner through day_log in the SAME WHERE
    // clause (atomic owner predicate, defense in depth alongside the
    // parent lock); zero rows updated → CONFLICT.
    const updated = await tx
      .update(careEntries)
      .set(set)
      .where(
        and(
          eq(careEntries.id, entryId),
          sql`${careEntries.updatedAt} = ${token}::timestamptz`,
          sql`exists (select 1 from ${dayLogs} where ${dayLogs.id} = ${careEntries.dayLogId} and ${dayLogs.userId} = ${ownerId})`,
        ),
      )
      .returning({ id: careEntries.id });
    if (updated.length === 0) {
      return conflictError(
        "This entry changed after you loaded it. Reload to get the latest version.",
      );
    }
    // D10: parent timestamp moves in the same transaction; the parent row
    // is already locked by this transaction.
    await tx
      .update(dayLogs)
      .set({ updatedAt: new Date() })
      .where(eq(dayLogs.id, current.dayLogId));
    // The read-back reaches the owner through day_log too (FR-22): a row
    // whose parent log left this owner is never served back.
    const readBack = await tx
      .select(entryColumns)
      .from(careEntries)
      .innerJoin(dayLogs, eq(dayLogs.id, careEntries.dayLogId))
      .where(and(eq(careEntries.id, entryId), eq(dayLogs.userId, ownerId)))
      .limit(1);
    const row = readBack[0];
    if (!row) {
      return internalError();
    }
    return { ok: true, data: toEntryView(row) };
  });
}

/**
 * `entries.delete` (delete): removes the OWNED entry (owner reached
 * through day_log) and bumps the parent `updated_at` in the same
 * transaction (D10); foreign/absent id → 404.
 */
export async function deleteEntry(
  ownerId: string,
  rawEntryId: unknown,
): Promise<Envelope<{ deleted: true }>> {
  if (!isUuidShape(rawEntryId)) {
    return notFoundError();
  }
  const entryId = rawEntryId;
  const db = getDb();
  return db.transaction(async (tx) => {
    // Owner-scoped pre-read locking ONLY the parent row (parent-first
    // ordering, the `createEntry`/`updateEntry` serialization pattern):
    // absent/foreign → NOT_FOUND, and the parent cannot change ownership
    // while the delete runs (FR-22).
    const rows = await tx
      .select({ id: careEntries.id, dayLogId: careEntries.dayLogId })
      .from(careEntries)
      .innerJoin(dayLogs, eq(dayLogs.id, careEntries.dayLogId))
      .where(and(eq(careEntries.id, entryId), eq(dayLogs.userId, ownerId)))
      .limit(1)
      .for("update", { of: dayLogs });
    const row = rows[0];
    if (!row) {
      return notFoundError();
    }
    await tx.delete(careEntries).where(
      and(
        eq(careEntries.id, entryId),
        // FR-22: the owner predicate stays atomic with the mutation
        // itself, matching `updateEntry`.
        sql`exists (select 1 from ${dayLogs} where ${dayLogs.id} = ${careEntries.dayLogId} and ${dayLogs.userId} = ${ownerId})`,
      ),
    );
    // D10: parent timestamp moves in the same transaction.
    await tx
      .update(dayLogs)
      .set({ updatedAt: new Date() })
      .where(eq(dayLogs.id, row.dayLogId));
    return { ok: true, data: { deleted: true } };
  });
}

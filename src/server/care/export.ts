/**
 * Owner-scoped JSON export service (issue #28; SPEC §Server operations
 * `account.export`; §Contracts → Export v1; FR-35; AC-14; TR-12/TR-13).
 *
 * Operation class: READ (SPEC operation table), an account-settings
 * surface (FR-11). Since #29 the entitlement composes at the BOUNDARY
 * (src/server/handlers/export.ts + the server functions) — this serializer
 * itself stays billing-free (ARCH-002: care services import no Stripe,
 * subscription state or deployment mode). Reachability since #29: a
 * `full` account and the never-subscribed billing-only onboarding can
 * export while they have login access; a locked/non-paying account after
 * access ends cannot — there is no read-only lapse state or settings
 * exception (FR-25/FR-27/FR-33; OD-01). No rate-limit policy (D10:
 * ADR-002 §1 control 2 names auth actions and entry writes, not owner
 * reads). The `export.created` observability event (SPEC §Observability)
 * is #33's and is deliberately not emitted here.
 *
 * Contract (D2): the document shape is EXACTLY the SPEC `Export v1` key
 * set — `schema_version: 1`, `exported_at`, `account.email`, `children`,
 * `templates`, `logs` (each with nested `entries`). No keys are added or
 * removed: `schema_version: 1` is a versioned contract and widening it is
 * a deliberate migration, never an implementation detail.
 *
 * Formats (D3): timestamps use `Date.prototype.toISOString()` (UTC `Z`);
 * `log_date` is the `date` column read as a string (the `logs.list`
 * precedent); `occurred_time` is the `time` read sliced to `HH:MM` (the
 * #26 normalization) so the document matches the contract's `"08:15"`;
 * `null` stays `null` for `value`/`note` — never coerced to `""`.
 *
 * Ordering (D4, deterministic so round-trips are stable and repeated
 * exports are diffable): children `(created_at, id)` ascending; templates
 * `(created_at, id)` ascending; logs `(log_date, id)` ascending; entries
 * `(occurred_time, id)` ascending. The sort runs over the mapped export
 * objects (ISO dates/`HH:MM` strings compare chronologically), so the
 * ordering is a single, unit-testable authority independent of the
 * database's plan.
 *
 * Verbatim portability (D5): stored template `config` and log
 * `config_snapshot` are exported VERBATIM as deep copies — never
 * re-validated, normalized, or dropped. Export is a data-portability copy
 * of stored data: re-validating a corrupt stored snapshot would abort the
 * export or silently rewrite a row, both wrong for FR-35. (Contrast
 * `logs.get`/`templates.get`, which revalidate because they RENDER.)
 * The deep copy also guarantees the serialized document cannot alias a
 * mutable query object.
 *
 * Structural exclusions (D6): every query selects an explicit column
 * allowlist — no `select *` anywhere in this module. The `session`,
 * `account` (password hashes), `verification` (tokens), `rate_limit`,
 * `subscription`, `stripe_event`, and `analytics_consent` tables are never
 * queried. The `user` table contributes only the account email, which arrives from
 * the session (the owner is ALWAYS session-derived, D8), so this module
 * performs no user-table query at all.
 *
 * Owner scoping (D8): every query filters `user_id = ownerId`;
 * `care_entry` has no `user_id` — entries are selected by joining their
 * `day_log` and filtering on that log's `user_id` (the same rule as
 * #26). One owner-scoped read per table plus ONE owner-scoped entry
 * read. Reads are per-request (TR-08); a consistent snapshot of the
 * owner's data is acceptable and no transaction is added (D8).
 *
 * Cap (D7): the document is serialized in memory (no temp files) and the
 * UTF-8 byte length of the EXACT response body is measured against
 * `EXPORT_BYTE_LIMIT` (33,554,432 bytes = 32 MB). Over-cap returns a
 * `too_large` outcome — the caller sends 413 with `Cache-Control:
 * no-store`, never a truncated body and never a partial stream. The
 * `byteLimit` option is a TEST SEAM ONLY (exercising the branch without
 * allocating 32 MB); it is never exposed over HTTP.
 *
 * This module imports no Stripe, no billing, and no deployment mode
 * (ARCH-002 care-service boundary).
 */

import { eq } from "drizzle-orm";
import { getDb } from "../db/client";
import {
  careEntries,
  childProfiles,
  dayLogs,
  sheetTemplates,
} from "../db/schema";

/** D7: the export cap — 32 MiB, measured as UTF-8 bytes of the exact body. */
export const EXPORT_BYTE_LIMIT = 33_554_432;

/**
 * D7: the honest over-cap message — names the limit and the published
 * product-support contact from `/support` (SU-01; OD-07 / issue #40).
 * No SLA or response-time promise.
 */
export const EXPORT_TOO_LARGE_MESSAGE =
  "This export is larger than the 32 MB limit. Contact support@antpolis.com to arrange a copy of your data.";

/** The exact Export v1 document (D2). `schema_version` is always literal 1. */
export type ExportDocument = {
  schema_version: 1;
  exported_at: string;
  account: { email: string };
  children: Array<{ id: string; nickname: string; created_at: string }>;
  templates: Array<{
    id: string;
    name: string;
    config: unknown;
    created_at: string;
    updated_at: string;
  }>;
  logs: Array<{
    id: string;
    child_id: string;
    log_date: string;
    config_snapshot: unknown;
    entries: Array<{
      id: string;
      item_index: number;
      item_label: string;
      occurred_time: string;
      value: string | null;
      note: string | null;
      created_at: string;
    }>;
  }>;
};

export type ExportOutcome =
  | {
      ok: true;
      document: ExportDocument;
      body: string;
      bytes: number;
      filename: string;
    }
  | { ok: false; reason: "too_large"; bytes: number };

/**
 * D5: a defensive deep copy of stored `jsonb`. Stored configs/snapshots are
 * plain JSON, so the JSON round trip is lossless and produces a fully
 * disjoint object tree. NOT a validation step: an unusual stored value is
 * copied exactly as stored (portability over re-validation, D5).
 */
function deepCopyJson(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value ?? null)) as unknown;
}

/** D2/D3: the child level of Export v1 — exactly three keys. */
export function toExportChild(row: {
  id: string;
  nickname: string;
  createdAt: Date;
}): ExportDocument["children"][number] {
  return {
    id: row.id,
    nickname: row.nickname,
    created_at: row.createdAt.toISOString(),
  };
}

/** D2/D3/D5: the template level — exactly five keys, config verbatim. */
export function toExportTemplate(row: {
  id: string;
  name: string;
  config: unknown;
  createdAt: Date;
  updatedAt: Date;
}): ExportDocument["templates"][number] {
  return {
    id: row.id,
    name: row.name,
    config: deepCopyJson(row.config),
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

/** D2/D3: the entry level — exactly seven keys, `HH:MM`, nulls preserved. */
export function toExportEntry(row: {
  id: string;
  itemIndex: number;
  itemLabel: string;
  occurredTime: string;
  value: string | null;
  note: string | null;
  createdAt: Date;
}): ExportDocument["logs"][number]["entries"][number] {
  return {
    id: row.id,
    item_index: row.itemIndex,
    item_label: row.itemLabel,
    // D3: the `time` read normalizes to the HH:MM shape (the #26 D7 form).
    occurred_time: String(row.occurredTime).slice(0, 5),
    // D3: null stays null — never coerced to "".
    value: row.value,
    note: row.note,
    created_at: row.createdAt.toISOString(),
  };
}

/** D2/D3/D5: the log level — exactly five keys, snapshot verbatim. */
export function toExportLog(
  row: {
    id: string;
    childId: string;
    logDate: unknown;
    configSnapshot: unknown;
  },
  entryRows: Array<Parameters<typeof toExportEntry>[0]>,
): ExportDocument["logs"][number] {
  return {
    id: row.id,
    child_id: row.childId,
    // D3: the `date` column reads as a string (the logs.list precedent).
    log_date: String(row.logDate),
    config_snapshot: deepCopyJson(row.configSnapshot),
    entries: entryRows.map(toExportEntry),
  };
}

// -- D4 deterministic ordering over the MAPPED export objects -------------
// (ISO-8601 UTC timestamps, `YYYY-MM-DD` dates and zero-padded `HH:MM`
// times all compare chronologically as plain strings; the id breaks ties.)

function comparePairs(a: [string, string], b: [string, string]): number {
  if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
  if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
  return 0;
}

export function compareChildren(
  a: ExportDocument["children"][number],
  b: ExportDocument["children"][number],
): number {
  return comparePairs([a.created_at, a.id], [b.created_at, b.id]);
}

export function compareTemplates(
  a: ExportDocument["templates"][number],
  b: ExportDocument["templates"][number],
): number {
  return comparePairs([a.created_at, a.id], [b.created_at, b.id]);
}

export function compareLogs(
  a: ExportDocument["logs"][number],
  b: ExportDocument["logs"][number],
): number {
  return comparePairs([a.log_date, a.id], [b.log_date, b.id]);
}

export function compareEntries(
  a: ExportDocument["logs"][number]["entries"][number],
  b: ExportDocument["logs"][number]["entries"][number],
): number {
  return comparePairs([a.occurred_time, a.id], [b.occurred_time, b.id]);
}

export type ExportRowInput = {
  accountEmail: string;
  children: Array<Parameters<typeof toExportChild>[0]>;
  templates: Array<Parameters<typeof toExportTemplate>[0]>;
  logs: Array<Parameters<typeof toExportLog>[0]>;
  entries: Array<Parameters<typeof toExportEntry>[0] & { dayLogId: string }>;
};

/**
 * Assembles the Export v1 document from owner-scoped rows: verbatim deep
 * copies (D5), deterministic ordering (D4), entries grouped under their
 * parent log. Pure — no database access — so the exact key sets, ordering,
 * normalization and copy isolation are unit-testable (TR-13).
 */
export function buildExportDocument(input: ExportRowInput): ExportDocument {
  const entriesByLog = new Map<string, ExportRowInput["entries"]>();
  for (const row of input.entries) {
    const group = entriesByLog.get(row.dayLogId);
    if (group) {
      group.push(row);
    } else {
      entriesByLog.set(row.dayLogId, [row]);
    }
  }
  const document: ExportDocument = {
    schema_version: 1,
    exported_at: new Date().toISOString(),
    account: { email: input.accountEmail },
    children: input.children.map(toExportChild).sort(compareChildren),
    templates: input.templates.map(toExportTemplate).sort(compareTemplates),
    logs: input.logs
      .map((row) => toExportLog(row, entriesByLog.get(row.id) ?? []))
      .sort(compareLogs),
  };
  // D4: entries order (occurred_time, id) ascending WITHIN each log.
  for (const log of document.logs) {
    log.entries.sort(compareEntries);
  }
  return document;
}

/**
 * D11: the fixed attachment filename — the UTC date of `exported_at`, no
 * child or user data in the name (FR-38).
 */
export function exportFilename(exportedAt: string): string {
  return `toddlebook-export-${exportedAt.slice(0, 10)}.json`;
}

const utf8 = new TextEncoder();

export type SerializedDocument =
  { ok: true; body: string; bytes: number } | { ok: false; bytes: number };

/**
 * D7: serializes the document and measures the UTF-8 byte length of the
 * EXACT response body. Over the limit → `ok: false` (the caller sends 413,
 * never a truncated body). `byteLimit` defaults to `EXPORT_BYTE_LIMIT` and
 * exists as a TEST SEAM ONLY — never exposed over HTTP.
 */
export function serializeExportDocument(
  document: ExportDocument,
  byteLimit: number = EXPORT_BYTE_LIMIT,
): SerializedDocument {
  const body = JSON.stringify(document);
  const bytes = utf8.encode(body).length;
  if (bytes > byteLimit) {
    return { ok: false, bytes };
  }
  return { ok: true, body, bytes };
}

/**
 * `account.export` (read): serializes the owner's Export v1 document. The
 * owner id and account email both come from the session (D8/D6 — the
 * handler derives them from `getSession`, never from input).
 */
export async function serializeOwnerExport(
  ownerId: string,
  ownerEmail: string,
  options: { byteLimit?: number } = {},
): Promise<ExportOutcome> {
  // D6: explicit column allowlists — no `select *`; the auth, rate_limit,
  // subscription, stripe_event, and analytics_consent tables are never
  // queried.
  const childRows = await getDb()
    .select({
      id: childProfiles.id,
      nickname: childProfiles.nickname,
      createdAt: childProfiles.createdAt,
    })
    .from(childProfiles)
    .where(eq(childProfiles.userId, ownerId));

  const templateRows = await getDb()
    .select({
      id: sheetTemplates.id,
      name: sheetTemplates.name,
      config: sheetTemplates.config,
      createdAt: sheetTemplates.createdAt,
      updatedAt: sheetTemplates.updatedAt,
    })
    .from(sheetTemplates)
    .where(eq(sheetTemplates.userId, ownerId));

  const logRows = await getDb()
    .select({
      id: dayLogs.id,
      childId: dayLogs.childId,
      logDate: dayLogs.logDate,
      configSnapshot: dayLogs.configSnapshot,
    })
    .from(dayLogs)
    .where(eq(dayLogs.userId, ownerId));

  // D8: care_entry has no user_id — the join through day_log IS the
  // ownership boundary (one owner-scoped entry read for the whole export).
  const entryRows = await getDb()
    .select({
      id: careEntries.id,
      dayLogId: careEntries.dayLogId,
      itemIndex: careEntries.itemIndex,
      itemLabel: careEntries.itemLabel,
      occurredTime: careEntries.occurredTime,
      value: careEntries.value,
      note: careEntries.note,
      createdAt: careEntries.createdAt,
    })
    .from(careEntries)
    .innerJoin(dayLogs, eq(careEntries.dayLogId, dayLogs.id))
    .where(eq(dayLogs.userId, ownerId));

  const document = buildExportDocument({
    accountEmail: ownerEmail,
    children: childRows,
    templates: templateRows,
    logs: logRows,
    entries: entryRows,
  });
  const serialized = serializeExportDocument(
    document,
    options.byteLimit ?? EXPORT_BYTE_LIMIT,
  );
  if (!serialized.ok) {
    return { ok: false, reason: "too_large", bytes: serialized.bytes };
  }
  return {
    ok: true,
    document,
    body: serialized.body,
    bytes: serialized.bytes,
    filename: exportFilename(document.exported_at),
  };
}

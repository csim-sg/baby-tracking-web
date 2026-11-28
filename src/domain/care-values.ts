/**
 * Day-log and care-entry value domain (issue #26; FR-17–FR-19; TR-12; D6,
 * D7, D12, D14).
 *
 * Pure shared constants and hand-written validators for the values that
 * cross the log/entry boundaries. Both the server care services and the
 * `/app/logs` route components import this module, so — exactly like
 * `src/domain/sheet-config.ts` — it imports NOTHING: no server module and
 * no node built-in. Validation decisions implemented here:
 *
 * - `log_date` is `YYYY-MM-DD` and must be a REAL calendar date (a strict
 *   shape check plus a UTC round trip — `2026-02-30` never round-trips).
 *   No past/future window is invented: the SPEC fixes no such rule (D7).
 * - `occurred_time` is 24-hour `HH:MM` (00:00–23:59) with NO seconds
 *   accepted on input; the same shape is returned on reads (the column is
 *   `time`, so server reads normalize by truncating).
 * - `value` is at most 64 and `note` at most 500 characters AFTER trimming;
 *   empty after trim becomes null (TR-12). Lengths are enforced in
 *   JavaScript — UTF-16 length is never smaller than PostgreSQL's code-point
 *   count, so the `varchar` limits remain a database backstop.
 * - The history pagination cursor (D12) is an opaque string to the UI; it
 *   encodes `{ date, id }` and re-parses only into a strictly validated
 *   cursor or null.
 * - Ids are the canonical 8-4-4-4-12 hex UUID shape (D6 — the #25 loop-1
 *   fix). Malformed ids must never reach a PostgreSQL `uuid` comparison.
 */

/** FR-18/TR-12: entry value is at most 64 characters. */
export const MAX_VALUE_LENGTH = 64;

/** FR-18/TR-12: entry note is at most 500 characters. */
export const MAX_NOTE_LENGTH = 500;

/** FR-20/TR-04: history lists 30 logs per page. */
export const HISTORY_PAGE_SIZE = 30;

/** FR-18: at most 300 entries per day log. */
export const MAX_ENTRIES_PER_LOG = 300;

/**
 * Canonical UUID shape (D6). No version constraint — the database accepts
 * any variant, and the guard exists only to keep malformed strings away
 * from PostgreSQL's `uuid` cast.
 */
const UUID_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuidShape(raw: unknown): raw is string {
  return typeof raw === "string" && UUID_SHAPE.test(raw);
}

export type Validated<T> = { value: T } | { problem: string };

/**
 * D7: `YYYY-MM-DD`, a real calendar date (UTC round trip). Accepts only the
 * exact shape — no timestamps, no separators variants, no window rules.
 */
export function validateLogDate(raw: unknown): Validated<string> {
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return { problem: "Use a date in YYYY-MM-DD format." };
  }
  const parsed = new Date(`${raw}T00:00:00Z`);
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== raw
  ) {
    return { problem: "Use a real calendar date." };
  }
  return { value: raw };
}

/**
 * D7: 24-hour `HH:MM` (00:00–23:59) with no seconds accepted. Returns the
 * normalized `HH:MM` string.
 */
export function validateOccurredTime(raw: unknown): Validated<string> {
  if (typeof raw !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(raw)) {
    return { problem: "Use a 24-hour time in HH:MM format." };
  }
  return { value: raw };
}

/**
 * D14: optional text bounded after trimming; empty after trim is null.
 * Returns the normalized (possibly null) value.
 */
export function validateOptionalText(
  raw: unknown,
  maxLength: number,
  label: string,
): Validated<string | null> {
  if (raw === undefined || raw === null) {
    return { value: null };
  }
  if (typeof raw !== "string") {
    return { problem: `${label} must be text.` };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { value: null };
  }
  if (trimmed.length > maxLength) {
    return { problem: `${label} must be at most ${maxLength} characters.` };
  }
  return { value: trimmed };
}

/** Convenience wrapper for the 64-character entry value. */
export function validateEntryValue(raw: unknown): Validated<string | null> {
  return validateOptionalText(raw, MAX_VALUE_LENGTH, "Value");
}

/** Convenience wrapper for the 500-character entry note. */
export function validateEntryNote(raw: unknown): Validated<string | null> {
  return validateOptionalText(raw, MAX_NOTE_LENGTH, "Note");
}

/**
 * D11: the optimistic-concurrency token for entries is the EXACT database
 * `updated_at` value rendered losslessly (`to_char(... 'YYYY-MM-DD"T"HH24:
 * MI:SS.US"Z"')` — microsecond precision). A JavaScript `Date` round trip
 * would truncate to milliseconds and make every edit conflict, so the
 * token is always this string shape.
 */
export const OCC_TOKEN_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export function isOccToken(raw: unknown): raw is string {
  return typeof raw === "string" && OCC_TOKEN_PATTERN.test(raw);
}

/**
 * D12: history cursor codec. The UI treats the cursor as opaque — it only
 * echoes the string back. `parseHistoryCursor` accepts ONLY a cursor that
 * encodes a real `YYYY-MM-DD` date and a canonical UUID id; anything else
 * (including garbage and over-long strings) parses as null, which callers
 * must surface as VALIDATION.
 */
export function encodeHistoryCursor(cursor: {
  date: string;
  id: string;
}): string {
  return encodeURIComponent(
    JSON.stringify({ date: cursor.date, id: cursor.id }),
  );
}

export function parseHistoryCursor(
  raw: unknown,
): { date: string; id: string } | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 200) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeURIComponent(raw));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  // Strict shape: exactly {date, id}. Unknown keys make the cursor
  // malformed (the UI treats it as opaque and can only echo what the
  // server produced — D12/D14 fail-closed consistency).
  const keys = Object.keys(record).sort();
  if (keys.length !== 2 || keys[0] !== "date" || keys[1] !== "id") {
    return null;
  }
  if (!isUuidShape(record.id)) {
    return null;
  }
  const date = validateLogDate(record.date);
  if ("problem" in date) {
    return null;
  }
  return { date: date.value, id: record.id };
}

/**
 * D14: returns the payload keys that are not in `allowed`. Callers reject
 * with a VALIDATION error naming the first unknown key (TR-12: request
 * validation rejects unknown fields).
 */
export function unknownPayloadKeys(
  raw: unknown,
  allowed: readonly string[],
): string[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return [];
  }
  return Object.keys(raw).filter((key) => !allowed.includes(key));
}

/**
 * D14: a well-formed request payload is a RECORD — a non-null, non-array
 * object. Server-function `.validator` callbacks are type casts, so every
 * handler must gate its property access behind this check: a null, array,
 * primitive, or absent payload from a direct RPC call would otherwise
 * throw a TypeError (500) instead of the required VALIDATION envelope
 * (TR-12).
 */
export function isRecordPayload(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

/**
 * D14/TR-12: the single payload-acceptance gate for the log/entry server
 * functions. Returns the VALIDATION detail for the first rejection — a
 * non-record payload (null/array/primitive/absent) or an unknown key — or
 * null when the payload is a record whose keys are all allowed. Callers
 * surface the result as `validationError({ [field]: problem })` BEFORE
 * touching any payload property.
 */
export function payloadRejection(
  raw: unknown,
  allowed: readonly string[],
): { field: string; problem: string } | null {
  if (!isRecordPayload(raw)) {
    return {
      field: "payload",
      problem: "The request payload must be an object.",
    };
  }
  const unknown = unknownPayloadKeys(raw, allowed);
  if (unknown.length > 0) {
    return { field: unknown[0]!, problem: "Unknown field." };
  }
  return null;
}

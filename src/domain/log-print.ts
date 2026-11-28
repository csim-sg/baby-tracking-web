/**
 * Filled-log print placement (issue #27; FR-23; SPEC §Testing Strategy
 * "Print placement").
 *
 * Pure mapping from a day log's entries onto the existing A4 landscape sheet
 * geometry: item ROW = the entry's `itemIndex` over the snapshot config
 * items; HOUR COLUMN = `Number(occurredTime.slice(0, 2))` over the sheet's
 * 24 columns (`12AM … 11PM`). The module — exactly like
 * `src/domain/sheet-config.ts` and `src/domain/care-values.ts` — imports
 * NOTHING, so the placement unit tests need no DB and no browser.
 *
 * FR-23 contract implemented here:
 * - The chronological list is EVERY entry in the order the server returned
 *   (`logs.get` orders by `(occurred_time, id)`) — entries are never
 *   re-sorted, dropped, or merged.
 * - An entry whose `itemIndex` has no grid row (out of the snapshot's item
 *   range) or whose time cannot be read as an hour is NEVER placed in the
 *   grid but ALWAYS stays in the list — the print view never crashes and
 *   never silently omits a record (guardrail).
 */

/** The sheet's hour columns (`12AM` … `11PM`), in grid order. */
export const PRINT_HOURS = 24;

/**
 * The structural entry shape the print view needs. `EntryView`
 * (src/server/care/logs.ts) is structurally assignable to this — the domain
 * module stays server-free by never importing it.
 */
export type LogPrintEntry = {
  id: string;
  itemIndex: number;
  itemLabel: string;
  /** 24-hour HH:MM (normalized by the server read). */
  occurredTime: string;
  value: string | null;
  note: string | null;
};

export type LogPrintPlacement = {
  /**
   * `cells[itemIndex][hour]` is the array of entries placed in that grid
   * cell (in the server's `(occurred_time, id)` order), or null when the
   * cell is empty. Sized `itemCount × PRINT_HOURS`.
   */
  cells: (LogPrintEntry[] | null)[][];
  /** Entries with no placeable grid cell (still in `list`). */
  unplaced: LogPrintEntry[];
  /** Every entry, in the server's `(occurred_time, id)` order. */
  list: LogPrintEntry[];
};

/**
 * The hour column for one entry: `Number(HH)` over the 24 columns, or null
 * when the time cannot be read (malformed shape or out-of-range hour). The
 * server normalizes `occurred_time` to strict HH:MM on reads, so null is a
 * defensive path only — the entry still appears in the list.
 */
export function hourColumnOf(entry: LogPrintEntry): number | null {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(entry.occurredTime)) {
    return null;
  }
  const hour = Number(entry.occurredTime.slice(0, 2));
  return Number.isInteger(hour) && hour >= 0 && hour < PRINT_HOURS
    ? hour
    : null;
}

/**
 * Places every entry on the sheet grid and the chronological list. One read
 * shape serves both renderings (the grid markers and the list), per the
 * issue guardrail ("use one read for grid and list").
 */
export function placeEntriesForPrint(
  itemCount: number,
  entries: LogPrintEntry[],
): LogPrintPlacement {
  const cells: (LogPrintEntry[] | null)[][] = Array.from(
    { length: Math.max(0, itemCount) },
    () => Array.from({ length: PRINT_HOURS }, () => null),
  );
  const unplaced: LogPrintEntry[] = [];
  for (const entry of entries) {
    const hour = hourColumnOf(entry);
    const row = cells[entry.itemIndex];
    if (hour === null || !row) {
      unplaced.push(entry);
      continue;
    }
    const cell = row[hour];
    if (cell) {
      // Several entries may share one item/hour cell: they stack in server
      // order (a marker per entry, FR-23).
      cell.push(entry);
    } else {
      row[hour] = [entry];
    }
  }
  // The list is the server's order verbatim — never re-sorted (FR-23).
  return { cells, unplaced, list: [...entries] };
}

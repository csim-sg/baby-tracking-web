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
 * How the markers inside ONE item/hour cell are laid out (review loop 1
 * rework; PR #50 finding 7245907904). Every tier renders in the same
 * height-neutral, absolutely positioned cell overlay so a concentrated
 * stack can never rewrite the sheet's fixed row geometry:
 *
 * - `sparse` (1–3 entries): today's 2.8 mm marks with 0.7 mm gaps, centred.
 * - `medium` (4–8): a single centred column of 1 mm marks, ≥0.3 mm gaps.
 * - `dense` (9 up to the FR-18 cap of 300): an SVG lattice of 0.36 mm
 *   marks (≈1 pt) with ≥0.15 mm gaps — the measured physical ceiling that
 *   keeps 300 marks separated inside the ~11.1 mm cell (tech-lead
 *   feasibility 7246136435; strategist approval 7246160377, conditional on
 *   the real-route/PDF raster proof the print E2E performs at 300 dpi).
 *
 * The dense tier is drawn as ONE inline SVG (`preserveAspectRatio="none"`)
 * rather than individually positioned CSS boxes: Chrome's print pipeline
 * snaps each sub-pixel CSS box to whole CSS px when emitting the PDF
 * (measured: a 0.36 mm marker is emitted 1 px or 2 px wide depending on its
 * position), so at the ~0.52 mm lattice pitch the snapped 2 px dots
 * physically touch and 300 marks fuse into chains. Inside one SVG the
 * circles keep their exact fractional coordinates, and the generated PDF
 * then rasterizes at 300 dpi as 300 individually separated marks (verified
 * in the print E2E at several hour columns).
 *
 * The lattice is 19 columns × 16 rows = 304 slots ≥ the FR-18 cap of 300
 * (a cell can never hold more than the log's 300-entry cap), chosen over
 * 20 × 15 because its exact pitch widens the horizontal gap to ~0.19 mm
 * (≈2.2 px at 300 dpi), which stays separated at every measured phase.
 * Larger marks stay wherever occupancy permits (strategist boundary
 * 7246160377).
 */
export type MarkerTier = "sparse" | "medium" | "dense";

/** Largest entry count laid out as `sparse`; the 4th 2.8 mm mark cannot fit. */
export const SPARSE_MAX = 3;

/** Largest entry count laid out as `medium`; above this the lattice takes over. */
export const MEDIUM_MAX = 8;

/**
 * Dense-lattice geometry (mm, in the SVG viewBox space): 19 columns × 16
 * rows = 304 slots ≥ the FR-18 cap of 300, marks at the 0.36 mm floor with
 * ≥0.15 mm gaps. The viewBox is stretched by `preserveAspectRatio="none"`
 * onto the ~10.3 mm square cell overlay (≤1.3 % per axis), so printed
 * marks stay ≥0.36 mm.
 */
export const DENSE_LATTICE_COLUMNS = 19;
export const DENSE_LATTICE_ROWS = 16;
export const DENSE_MARKER_DIAMETER_MM = 0.36;
export const DENSE_LATTICE_VIEWBOX_MM = { width: 10.24, height: 10.16 };

/**
 * The SVG viewBox coordinates of the `index`-th dense lattice mark
 * (row-major from the top left). A cell can hold at most the FR-18 cap of
 * 300 entries, so the 304-slot lattice always has room; callers never
 * exceed it.
 */
export function denseLatticePosition(index: number): {
  cx: number;
  cy: number;
} {
  const pitchX =
    (DENSE_LATTICE_VIEWBOX_MM.width - DENSE_MARKER_DIAMETER_MM) /
    (DENSE_LATTICE_COLUMNS - 1);
  const pitchY =
    (DENSE_LATTICE_VIEWBOX_MM.height - DENSE_MARKER_DIAMETER_MM) /
    (DENSE_LATTICE_ROWS - 1);
  const column = index % DENSE_LATTICE_COLUMNS;
  const row = Math.floor(index / DENSE_LATTICE_COLUMNS);
  return {
    cx: DENSE_MARKER_DIAMETER_MM / 2 + column * pitchX,
    cy: DENSE_MARKER_DIAMETER_MM / 2 + row * pitchY,
  };
}

export function markerTier(count: number): MarkerTier {
  if (count <= SPARSE_MAX) {
    return "sparse";
  }
  if (count <= MEDIUM_MAX) {
    return "medium";
  }
  return "dense";
}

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

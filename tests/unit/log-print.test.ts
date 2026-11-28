// Print-placement unit tests (issue #27; FR-23; SPEC §Testing Strategy
// "Print placement: entry-to-row/hour mapping, multiple entries in one cell,
// and no dropped entries"). Pure domain: no DB, no browser.
import { describe, expect, it } from "vitest";

import {
  hourColumnOf,
  placeEntriesForPrint,
  PRINT_HOURS,
  type LogPrintEntry,
} from "../../src/domain/log-print";

function entry(overrides: Partial<LogPrintEntry> = {}): LogPrintEntry {
  return {
    id: overrides.id ?? "00000000-0000-4000-8000-000000000001",
    itemIndex: overrides.itemIndex ?? 0,
    itemLabel: overrides.itemLabel ?? "Diaper",
    occurredTime: overrides.occurredTime ?? "08:30",
    value: overrides.value ?? null,
    note: overrides.note ?? null,
  };
}

describe("hourColumnOf (hour column = Number(HH) over the 24 columns)", () => {
  it("maps 00:00 to column 0 (the 12AM column) and 23:59 to column 23", () => {
    expect(hourColumnOf(entry({ occurredTime: "00:00" }))).toBe(0);
    expect(hourColumnOf(entry({ occurredTime: "00:59" }))).toBe(0);
    expect(hourColumnOf(entry({ occurredTime: "08:30" }))).toBe(8);
    expect(hourColumnOf(entry({ occurredTime: "12:00" }))).toBe(12);
    expect(hourColumnOf(entry({ occurredTime: "13:05" }))).toBe(13);
    expect(hourColumnOf(entry({ occurredTime: "23:59" }))).toBe(23);
  });

  it("minutes never change the column", () => {
    for (let minute = 0; minute < 60; minute += 7) {
      const time = `09:${String(minute).padStart(2, "0")}`;
      expect(hourColumnOf(entry({ occurredTime: time }))).toBe(9);
    }
  });

  it("returns null for a malformed or out-of-range time (defensive; the entry still lists)", () => {
    expect(hourColumnOf(entry({ occurredTime: "24:00" }))).toBeNull();
    expect(hourColumnOf(entry({ occurredTime: "9:30" }))).toBeNull();
    expect(hourColumnOf(entry({ occurredTime: "12:60" }))).toBeNull();
    expect(hourColumnOf(entry({ occurredTime: "" }))).toBeNull();
    expect(hourColumnOf(entry({ occurredTime: "oops" }))).toBeNull();
  });
});

describe("placeEntriesForPrint — entry→row/hour mapping", () => {
  it("places an entry in its item row and hour column", () => {
    const placed = placeEntriesForPrint(5, [
      entry({ itemIndex: 2, occurredTime: "14:15" }),
    ]);
    expect(placed.cells[2]?.[14]).toHaveLength(1);
    expect(placed.cells[2]?.[14]?.[0]?.id).toBe(
      "00000000-0000-4000-8000-000000000001",
    );
    // No other cell holds it.
    let total = 0;
    for (const row of placed.cells) {
      for (const cell of row) total += cell?.length ?? 0;
    }
    expect(total).toBe(1);
    expect(placed.unplaced).toEqual([]);
  });

  it("covers exactly itemCount rows × 24 hour columns", () => {
    const placed = placeEntriesForPrint(16, []);
    expect(placed.cells).toHaveLength(16);
    for (const row of placed.cells) {
      expect(row).toHaveLength(PRINT_HOURS);
      for (const cell of row) expect(cell).toBeNull();
    }
  });

  it("places boundary hours 00:00 and 23:59 on the first and last columns", () => {
    const placed = placeEntriesForPrint(2, [
      entry({
        id: "00000000-0000-4000-8000-00000000000a",
        occurredTime: "00:00",
      }),
      entry({
        id: "00000000-0000-4000-8000-00000000000b",
        occurredTime: "23:59",
        itemIndex: 1,
      }),
    ]);
    expect(placed.cells[0]?.[0]).toHaveLength(1);
    expect(placed.cells[1]?.[23]).toHaveLength(1);
  });
});

describe("placeEntriesForPrint — several entries in one cell", () => {
  it("stacks same item/hour entries in server order", () => {
    const ids = [
      "00000000-0000-4000-8000-00000000000a",
      "00000000-0000-4000-8000-00000000000b",
      "00000000-0000-4000-8000-00000000000c",
    ];
    const placed = placeEntriesForPrint(
      5,
      ids.map((id, index) =>
        entry({ id, itemIndex: 1, occurredTime: "08:30" }),
      ),
    );
    expect(placed.cells[1]?.[8]?.map((e) => e.id)).toEqual(ids);
  });

  it("keeps same-time entries on different item rows apart", () => {
    const placed = placeEntriesForPrint(3, [
      entry({
        id: "00000000-0000-4000-8000-00000000000a",
        itemIndex: 0,
        occurredTime: "09:00",
      }),
      entry({
        id: "00000000-0000-4000-8000-00000000000b",
        itemIndex: 2,
        occurredTime: "09:00",
      }),
    ]);
    expect(placed.cells[0]?.[9]).toHaveLength(1);
    expect(placed.cells[2]?.[9]).toHaveLength(1);
    expect(placed.cells[1]?.[9]).toBeNull();
  });
});

describe("placeEntriesForPrint — no dropped entries", () => {
  it("returns every entry in the list, in the given (server) order", () => {
    const entries = Array.from({ length: 100 }, (_, index) =>
      entry({
        id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        itemIndex: index % 5,
        occurredTime: `${String((index * 7) % 24).padStart(2, "0")}:${String(
          (index * 13) % 60,
        ).padStart(2, "0")}`,
      }),
    );
    const placed = placeEntriesForPrint(5, entries);
    expect(placed.list).toHaveLength(entries.length);
    expect(placed.list.map((e) => e.id)).toEqual(entries.map((e) => e.id));
    // And every entry is placed exactly once in the grid.
    const gridIds = placed.cells
      .flat()
      .flatMap((cell) => cell ?? [])
      .map((e) => e.id)
      .sort();
    expect(gridIds).toEqual([...entries.map((e) => e.id)].sort());
    expect(placed.unplaced).toEqual([]);
  });

  it("keeps an out-of-range itemIndex out of the grid but in the list", () => {
    const placed = placeEntriesForPrint(5, [
      entry({ id: "00000000-0000-4000-8000-00000000000a", itemIndex: 9 }),
      entry({ id: "00000000-0000-4000-8000-00000000000b", itemIndex: 4 }),
    ]);
    expect(
      placed.cells
        .flat()
        .flatMap((cell) => cell ?? [])
        .map((e) => e.id),
    ).toEqual(["00000000-0000-4000-8000-00000000000b"]);
    expect(placed.unplaced.map((e) => e.id)).toEqual([
      "00000000-0000-4000-8000-00000000000a",
    ]);
    expect(placed.list).toHaveLength(2);
  });

  it("keeps an unreadable-time entry out of the grid but in the list", () => {
    const placed = placeEntriesForPrint(2, [
      entry({
        id: "00000000-0000-4000-8000-00000000000a",
        occurredTime: "99:99",
      }),
    ]);
    expect(placed.cells.flat().flatMap((cell) => cell ?? [])).toEqual([]);
    expect(placed.unplaced).toHaveLength(1);
    expect(placed.list).toHaveLength(1);
  });

  it("places nothing for an empty log and never crashes on zero items", () => {
    expect(placeEntriesForPrint(0, []).cells).toEqual([]);
    expect(placeEntriesForPrint(1, []).list).toEqual([]);
    const placed = placeEntriesForPrint(0, [entry({ itemIndex: 0 })]);
    expect(placed.unplaced).toHaveLength(1);
    expect(placed.list).toHaveLength(1);
  });

  it("does not mutate the caller's entry array", () => {
    const entries = [entry(), entry({ itemIndex: 1 })];
    const snapshot = [...entries];
    placeEntriesForPrint(2, entries);
    expect(entries).toEqual(snapshot);
  });
});

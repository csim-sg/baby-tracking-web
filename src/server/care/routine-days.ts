/**
 * The read-only owner-scoped care aggregate for allowlisted marketing
 * selection (SPEC-003 S4, issue #61; FR-13a; ADR-003 §5/§8).
 *
 * Boundary (binding):
 * - This is the ONLY care module `src/server/marketing` may import
 *   (ADR-003 §8; enforced by tests/unit/marketing-boundary.test.ts).
 * - The query reads ONLY `care_entry.item_label` (normalized in SQL) and
 *   `day_log.log_date`, owner-scoped through `day_log.user_id` — the same
 *   ownership join every care query uses (`care_entry` has no owner
 *   column). No other column of either table is selected, filtered or
 *   ordered by; the result carries COUNTS ONLY — no row data, no free
 *   text, no timestamps, no per-child breakdown.
 * - `src/server/care` must never import marketing (ARCH-002): this file is
 *   a plain aggregate with no marketing knowledge. The rule decision
 *   (allowlist, threshold, order) lives in `src/server/marketing/rules.ts`.
 *
 * Shape follows the ADR-003 §8 example: `countRoutineDays({ ownerId,
 * labels, from, to })` counts DISTINCT `log_date` calendar dates per
 * normalized label inside the INCLUSIVE date window. The caller passes an
 * exact normalized label list (the versioned rule set); keys outside it
 * are filtered out in SQL, so the aggregate reads the narrowest possible
 * slice of care data.
 */

import { and, eq, gte, inArray, lte, sql } from "drizzle-orm";

import { getDb, type Db } from "../db/client";
import { careEntries, dayLogs } from "../db/schema";

/** Normalized label → count of DISTINCT `log_date` dates (missing key = 0). */
export type RoutineDayCounts = Map<string, number>;

export async function countRoutineDays(input: {
  ownerId: string;
  /** Exact normalized labels to aggregate (the versioned rule set). */
  labels: readonly string[];
  /** Inclusive window start, `YYYY-MM-DD`. */
  from: string;
  /** Inclusive window end, `YYYY-MM-DD`. */
  to: string;
  /** Drizzle executor override (tests); defaults to the shared client. */
  db?: Db;
}): Promise<RoutineDayCounts> {
  const db = input.db ?? getDb();
  const labelExpression = sql<string>`lower(trim(${careEntries.itemLabel}))`;
  const rows = await db
    .select({
      label: labelExpression.as("label"),
      dayCount: sql<number>`count(distinct ${dayLogs.logDate})::int`.as(
        "day_count",
      ),
    })
    .from(careEntries)
    .innerJoin(dayLogs, eq(dayLogs.id, careEntries.dayLogId))
    .where(
      and(
        eq(dayLogs.userId, input.ownerId),
        gte(dayLogs.logDate, input.from),
        lte(dayLogs.logDate, input.to),
        inArray(labelExpression, [...input.labels]),
      ),
    )
    .groupBy(labelExpression);
  const counts: RoutineDayCounts = new Map();
  for (const row of rows) {
    counts.set(String(row.label), Number(row.dayCount));
  }
  return counts;
}

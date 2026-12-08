/**
 * /app/logs/$date/print — the filled-log A4 print view (issue #27; FR-23/
 * FR-24/FR-25; AC-07). `$date_` is TanStack's non-nested escape segment: the
 * URL keeps `/app/logs/<date>/print`, but the route does NOT nest inside the
 * `$date` editor route (which renders no <Outlet/> — a plain child would
 * render nothing). The generated parent is asserted in the handover
 * evidence and by a real request, not assumed.
 *
 * Read-only by construction: the loader performs `logs.get` only — no
 * mutation, no rate-limit policy, and deliberately NO subscription/paywall
 * check (the entitlement layer is #29/#30; this route is marked `read` so
 * entitlement composes here later, FR-25/FR-33). Printing stays behind the
 * digital-readiness + session gates like every other /app route.
 *
 * Render (FR-23): ONE day on the existing semantic sheet (`.paper-wrap` →
 * `.paper` → `.print-day` → `.tracking-table`) at the fixed A4 landscape
 * geometry the free sheet already owns, with a marker per entry in the
 * correct item row / hour column, followed by the complete chronological
 * time/item/value/note list OUTSIDE `.paper-wrap` in normal flow so it
 * paginates onto continuation pages instead of clipping (the fixed-height
 * sheet box must never grow). The layout is rendered entirely from the
 * log's immutable `config_snapshot` and the entry snapshot labels — never
 * the live template. FR-04 boundary: the Lucide component map, the zh label
 * map and every sheet class string stay in `src/routes/index.tsx`; this
 * file duplicates only the small print-local pieces it needs (icon map over
 * ICON_KEYS with the NO_ICON initials fallback, the zh default-label map,
 * the 24 column labels, the row watermark) and imports nothing from the
 * `/` route.
 */
import { createFileRoute } from "@tanstack/react-router";
import type { LucideIcon } from "lucide-react";
import {
  Baby,
  Bed,
  BookOpen,
  Check,
  Clock3,
  Droplets,
  Heart,
  Milk,
  Moon,
  Package,
  Pill,
  Soup,
  Star,
  Syringe,
  Thermometer,
  Toilet,
} from "lucide-react";

import { isUuidShape, validateLogDate } from "../../../../domain/care-values";
import {
  denseLatticePosition,
  DENSE_LATTICE_VIEWBOX_MM,
  markerTier,
  placeEntriesForPrint,
} from "../../../../domain/log-print";
import { ICON_KEYS, NO_ICON } from "../../../../domain/sheet-config";
import type { LogView } from "../../../../server/care/logs";
import { getLogFn } from "../../../../server/care/logs-fns";

export const Route = createFileRoute("/app/logs/$date_/print")({
  head: () => ({ meta: [{ title: "Print day log — Toddlebook" }] }),
  validateSearch: (search: Record<string, unknown>) => ({
    child: typeof search.child === "string" ? search.child : undefined,
  }),
  loaderDeps: ({ search }) => ({ child: search.child }),
  loader: async ({ params, deps }) => {
    const date = validateLogDate(params.date);
    if ("problem" in date) {
      return { kind: "bad-date" as const, date: params.date };
    }
    // Missing/malformed `child` is a clear message — never a crash and
    // never a partial sheet (guardrail).
    if (!deps.child || !isUuidShape(deps.child)) {
      return { kind: "bad-child" as const };
    }
    const result = await getLogFn({
      data: { childId: deps.child, date: date.value },
    });
    if (result.ok) {
      return { kind: "view" as const, log: result.data };
    }
    if (result.error.code === "NOT_FOUND") {
      return { kind: "missing" as const };
    }
    // INTERNAL (a corrupt snapshot) or anything else: a generic message,
    // never the stored JSON (D5), and never a partial sheet.
    return { kind: "error" as const };
  },
  component: LogPrintPage,
});

/* --- Print-local duplicates (FR-04: originals stay in index.tsx) ---------- */

/** The existing `/` default label translations (verbatim copy). */
const ZH_LABELS: Record<string, string> = {
  Diaper: "换尿布",
  Formula: "喂奶粉",
  Poop: "大便",
  Breastfeeding: "喂人奶",
  Temperature: "量体温",
  Medicine: "吃药",
  Food: "辅食",
  Sleep: "睡觉",
};

/** Print-local icon map over the shared ICON_KEYS (components stay out of `/`). */
const PRINT_ICON_COMPONENTS: Record<(typeof ICON_KEYS)[number], LucideIcon> = {
  Check,
  Heart,
  Milk,
  Package,
  Baby,
  Droplets,
  Thermometer,
  Moon,
  Toilet,
  Soup,
  Syringe,
  Pill,
  Star,
  BookOpen,
  Bed,
  Clock3,
};

/** The sheet's 24 hour-column labels (`12AM … 11PM`), verbatim from `/`. */
const TIMES = Array.from(
  { length: 24 },
  (_, i) => `${i % 12 || 12}${i < 12 ? "AM" : "PM"}`,
);

/** The existing `/` label→initials fallback (verbatim logic). */
function itemInitials(item: string): string {
  const words = item.trim().split(/\s+/).filter(Boolean);
  return (
    words.length > 1
      ? words.map((word) => Array.from(word)[0]).join("")
      : Array.from(words[0] || "")
          .slice(0, 2)
          .join("")
  ).toUpperCase();
}

/** The existing `/` row watermark (verbatim logic; snapshot label only). */
function itemWatermark(item: string): string {
  const safeText = item.replace(
    /[&<>"']/g,
    (character) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&apos;",
      })[character]!,
  );
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 100" preserveAspectRatio="none"><text x="40" y="66" font-family="Arial,sans-serif" font-size="26" fill="#777" fill-opacity=".5">${safeText}</text></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

/** The display label for a snapshot item label under the main language. */
function displayLabel(label: string, mainLanguage: string): string {
  return mainLanguage === "中文" ? (ZH_LABELS[label] ?? label) : label;
}

/** The translation suffix shown next to a label when a sub language is set. */
function translationSuffix(
  label: string,
  translation: string | null,
  subLanguage: string | null,
): string {
  if (!subLanguage) {
    return "";
  }
  const sub =
    translation ?? (subLanguage === "中文" ? ZH_LABELS[label] : null) ?? label;
  return ` / ${sub}`;
}

/* --- Components ----------------------------------------------------------- */

type PrintLoader =
  | { kind: "bad-date"; date: string }
  | { kind: "bad-child" }
  | { kind: "missing" }
  | { kind: "error" }
  | { kind: "view"; log: LogView };

function LogPrintPage() {
  const data = Route.useLoaderData() as PrintLoader;

  if (data.kind !== "view") {
    return <PrintMessage state={data} />;
  }
  return <FilledPrintSheet log={data.log} />;
}

/** Clear message + back links for every non-renderable input (no crash, no partial sheet). */
function PrintMessage({
  state,
}: {
  state: Exclude<PrintLoader, { kind: "view" }>;
}) {
  const text =
    state.kind === "bad-date"
      ? `“${state.date}” is not a valid date. Use the YYYY-MM-DD format, for example /app/logs/2026-01-31/print.`
      : state.kind === "bad-child"
        ? "Add the child to print for, like /app/logs/2026-01-31/print?child=<child id>."
        : state.kind === "missing"
          ? "No day log exists for this child and date. Open the day in the editor first."
          : "This log could not be loaded. Try again from the day logs list.";
  return (
    <div className="flex flex-col gap-4">
      <p
        role="alert"
        className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800"
      >
        {text}
      </p>
      <a
        href="/app/logs"
        className="inline-flex min-h-11 min-w-11 items-center justify-center text-sm font-medium text-ui-green underline-offset-2 hover:underline"
      >
        ← All logs
      </a>
    </div>
  );
}

function FilledPrintSheet({ log }: { log: LogView }) {
  const config = log.config;
  const placement = placeEntriesForPrint(config.items.length, log.entries);
  const main = config.mainLanguage;
  const sub = config.subLanguage;

  return (
    <div className="log-print-root">
      <div className="log-print-controls flex flex-wrap items-center justify-between gap-3 print:hidden">
        <h1 className="w-full font-display text-xl font-extrabold text-stone-900">
          Print preview — {log.logDate} · {log.childNickname}
        </h1>
        <a
          href={`/app/logs/${log.logDate}?child=${encodeURIComponent(log.childId)}`}
          className="inline-flex min-h-11 items-center text-sm font-medium text-ui-green underline-offset-2 hover:underline"
        >
          ← Back to the editor
        </a>
        <button
          type="button"
          onClick={() => window.print()}
          className="rounded-lg bg-ui-green min-h-11 px-4 py-2 text-sm font-semibold text-white hover:opacity-90"
        >
          Print / Save as PDF
        </button>
      </div>

      {/* The sheet box: fixed 297 × 210 mm in print; the wrapper carries the
          page break so the list always starts on the next sheet. */}
      <div className="log-print-sheet">
        <div className="paper-wrap">
          <div className="paper">
            <div className="print-day">
              <div className="print-head">
                <div className="print-date">
                  {main === "中文" ? "日期" : "Date"}
                  {sub && ` / ${sub === "中文" ? "日期" : "Date"}`}
                  <span>
                    {log.logDate} · {log.childNickname}
                  </span>
                </div>
                <div className="item-legend">
                  {config.items.map((item) => {
                    const label = displayLabel(item.label, main);
                    return (
                      <span className="legend-item" key={item.label}>
                        {item.icon === NO_ICON ? (
                          <span
                            className="print-legend-initials"
                            aria-hidden="true"
                          >
                            {itemInitials(item.label)}
                          </span>
                        ) : (
                          (() => {
                            const Icon =
                              PRINT_ICON_COMPONENTS[item.icon] ?? Check;
                            return <Icon aria-hidden="true" />;
                          })()
                        )}
                        <span>
                          {label}
                          {translationSuffix(item.label, item.translation, sub)}
                        </span>
                      </span>
                    );
                  })}
                </div>
              </div>
              <table
                className="tracking-table"
                aria-label={`${main === "中文" ? "每日照护记录" : "Daily care tracker"} 1`}
              >
                <thead>
                  <tr>
                    <th className="table-corner" scope="col">
                      <i className="corner-diagonal" aria-hidden="true" />
                      <span className="corner-time-label">
                        {main === "中文" ? "时间" : "Time"}
                      </span>
                      <span>{main === "中文" ? "事件" : "Event"}</span>
                    </th>
                    {TIMES.map((t) => (
                      <th className="time-heading" key={t} scope="col">
                        {t}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {config.items.map((item, index) => (
                    <tr
                      key={`${item.label}-${index}`}
                      style={{
                        backgroundImage: itemWatermark(
                          displayLabel(item.label, main),
                        ),
                        backgroundRepeat: "no-repeat",
                        backgroundSize: "100% 100%",
                      }}
                    >
                      <th
                        className={`item-heading tint-${index % 5}`}
                        scope="row"
                        aria-label={displayLabel(item.label, main)}
                      >
                        {item.icon === NO_ICON ? (
                          <span
                            className="print-item-initials"
                            aria-hidden="true"
                          >
                            {itemInitials(item.label)}
                          </span>
                        ) : (
                          (() => {
                            const Icon =
                              PRINT_ICON_COMPONENTS[item.icon] ?? Check;
                            return (
                              <Icon
                                className="item-row-icon"
                                aria-hidden="true"
                              />
                            );
                          })()
                        )}
                      </th>
                      {TIMES.map((_, hour) => {
                        const cellEntries = placement.cells[index]?.[hour];
                        return (
                          <td
                            className={`tracking-cell${
                              cellEntries ? " print-entry-cell" : ""
                            }`}
                            key={`${item.label}-${hour}`}
                            style={{ backgroundColor: "transparent" }}
                            data-item={index}
                            data-hour={hour}
                          >
                            {cellEntries && (
                              /* Height-neutral overlay (review loop 1
                               * rework): the marks are absolutely
                               * positioned inside the fixed cell, tiered
                               * by count, so even all 300 entries in one
                               * cell never change the sheet's row
                               * geometry and every entry keeps its own
                               * individually discernible marker (FR-23;
                               * strategist 7245931471/7246160377). The
                               * dense tier draws one inline SVG so the
                               * emitted PDF keeps the exact fractional
                               * circle coordinates — see
                               * src/domain/log-print.ts for why the CSS
                               * boxes fuse at this density. */
                              <span
                                className={`print-entry-overlay print-entry-overlay-${markerTier(
                                  cellEntries.length,
                                )}`}
                              >
                                {markerTier(cellEntries.length) ===
                                "dense" ? (
                                  <svg
                                    className="print-entry-svg"
                                    viewBox={`0 0 ${DENSE_LATTICE_VIEWBOX_MM.width} ${DENSE_LATTICE_VIEWBOX_MM.height}`}
                                    preserveAspectRatio="none"
                                    aria-hidden="true"
                                  >
                                    {cellEntries.map((entry, entryIndex) => {
                                      const position =
                                        denseLatticePosition(entryIndex);
                                      return (
                                        <circle
                                          key={entry.id}
                                          className="print-entry-marker"
                                          data-entry-id={entry.id}
                                          cx={position.cx}
                                          cy={position.cy}
                                          r="0.18"
                                        />
                                      );
                                    })}
                                  </svg>
                                ) : (
                                  cellEntries.map((entry) => (
                                    <i
                                      key={entry.id}
                                      className="print-entry-marker"
                                      data-entry-id={entry.id}
                                      aria-hidden="true"
                                    />
                                  ))
                                )}
                              </span>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>

      {/* The complete chronological record. OUTSIDE .paper-wrap in normal
          flow: the sheet box is fixed at one A4 landscape page, so this
          paginates onto continuation pages instead of clipping (FR-23).
          Rows are block-level grid boxes (not a <table>) because Chromium's
          table fragmentation is unreliable — it splits rows and repeats
          thead across pages, which both shifts pagination and risks exactly
          the clipping FR-23 forbids; ARIA table roles keep the semantics. */}
      <section className="print-log-list" aria-label="Chronological record">
        <h2 className="print-log-title">
          {main === "中文" ? "记录清单" : "Chronological record"} —{" "}
          {log.logDate} · {log.childNickname} ·{" "}
          {placement.list.length === 1
            ? "1 entry"
            : `${placement.list.length} entries`}
        </h2>
        {placement.list.length > 0 && (
          <div
            className="print-log-table"
            role="table"
            aria-label={main === "中文" ? "记录清单" : "Chronological record"}
          >
            <div className="print-log-head" role="row">
              <span
                className="print-log-cell print-log-time"
                role="columnheader"
              >
                {main === "中文" ? "时间" : "Time"}
              </span>
              <span
                className="print-log-cell print-log-item"
                role="columnheader"
              >
                {main === "中文" ? "事件" : "Item"}
              </span>
              <span
                className="print-log-cell print-log-value"
                role="columnheader"
              >
                {main === "中文" ? "数值" : "Value"}
              </span>
              <span
                className="print-log-cell print-log-note"
                role="columnheader"
              >
                {main === "中文" ? "备注" : "Note"}
              </span>
            </div>
            {placement.list.map((entry) => {
              const snapshotItem =
                config.items.find((item) => item.label === entry.itemLabel) ??
                null;
              return (
                <div
                  className="print-log-row"
                  role="row"
                  key={entry.id}
                  data-entry-id={entry.id}
                >
                  <span className="print-log-cell print-log-time" role="cell">
                    {entry.occurredTime}
                  </span>
                  <span className="print-log-cell print-log-item" role="cell">
                    {displayLabel(entry.itemLabel, main)}
                    {translationSuffix(
                      entry.itemLabel,
                      snapshotItem?.translation ?? null,
                      sub,
                    )}
                  </span>
                  <span className="print-log-cell print-log-value" role="cell">
                    {entry.value ?? ""}
                  </span>
                  <span className="print-log-cell print-log-note" role="cell">
                    {entry.note ?? ""}
                  </span>
                </div>
              );
            })}
          </div>
        )}
        {placement.unplaced.length > 0 && (
          <p className="print-log-unplaced-note">
            {placement.unplaced.length}{" "}
            {placement.unplaced.length === 1 ? "entry falls" : "entries fall"}{" "}
            outside the sheet's item rows; the record above stays complete.
          </p>
        )}
      </section>
    </div>
  );
}

/**
 * /app/logs (issue #26; SPEC §Routes): history — newest first, 30 per
 * page, optional child filter, rows with date, child nickname, entry
 * count and last-updated (FR-20; TR-04). Pagination is keyed by the
 * opaque `(log_date, id)` cursor the server returns; "Load more" appends
 * the next page client-side. The "start a log" affordance navigates to
 * the editor for a chosen child/date — the editor offers creation or
 * opens the existing log (FR-16; D2), so this page never creates.
 */
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";

import { isUuidShape } from "../../../domain/care-values";
import { listChildrenFn } from "../../../server/care/children-fns";
import { listLogsFn } from "../../../server/care/logs-fns";
import type { HistoryPage, LogListItem } from "../../../server/care/logs";
import type { ChildProfileView } from "../../../server/care/children";
import { envelopeMessage } from "../../-auth-ui";

export const Route = createFileRoute("/app/logs/")({
  head: () => ({ meta: [{ title: "Day logs — Toddlebook" }] }),
  validateSearch: (search: Record<string, unknown>) => ({
    child: typeof search.child === "string" ? search.child : undefined,
  }),
  loaderDeps: ({ search }) => ({ child: search.child }),
  loader: ({ deps }) =>
    Promise.all([
      listLogsFn({ data: { childId: deps.child } }),
      listChildrenFn(),
    ]),
  component: HistoryPage,
});

function HistoryPage() {
  const [logs, children] = Route.useLoaderData();
  const { child } = Route.useSearch();
  const initial = logs;
  const [page, setPage] = useState<HistoryPage>(
    initial.ok ? initial.data : { items: [], nextCursor: null },
  );
  const [error, setError] = useState<string | null>(
    initial.ok ? null : initial.error.message,
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [newDate, setNewDate] = useState(todayLocal());
  const [newChild, setNewChild] = useState(
    child && isUuidShape(child)
      ? child
      : children.ok
        ? (children.data[0]?.id ?? "")
        : "",
  );

  async function onLoadMore() {
    if (!page.nextCursor || loadingMore) {
      return;
    }
    setLoadingMore(true);
    setError(null);
    try {
      const result = await listLogsFn({
        data: { childId: child, cursor: page.nextCursor },
      });
      if (result.ok) {
        setPage((current) => ({
          items: [...current.items, ...result.data.items],
          nextCursor: result.data.nextCursor,
        }));
      } else {
        setError(result.error.message);
      }
    } catch (err) {
      setError(envelopeMessage(err, "Could not load more history."));
    } finally {
      setLoadingMore(false);
    }
  }

  function onStartLog(event: React.FormEvent) {
    event.preventDefault();
    // The editor creates or opens (FR-16): one route handles both.
    window.location.assign(
      `/app/logs/${newDate}${newChild ? `?child=${encodeURIComponent(newChild)}` : ""}`,
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <section
        aria-labelledby="history-heading"
        className="flex flex-col gap-4"
      >
        <div>
          <h1
            id="history-heading"
            className="font-[family-name:var(--font-display)] text-xl font-extrabold text-stone-900"
          >
            Day logs
          </h1>
          <p className="text-sm text-stone-600">
            One log per child per day, newest first. Opening a log never
            overwrites an existing one.
          </p>
        </div>

        {error && (
          <p
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800"
          >
            {error}
          </p>
        )}
        {notice && (
          <p
            role="status"
            className="rounded-lg border border-[--color-active-line] bg-[--color-active-wash] px-3 py-2 text-sm text-[--color-active-green]"
          >
            {notice}
          </p>
        )}

        <div>
          <label
            htmlFor="history-child-filter"
            className="block text-sm font-medium text-stone-800"
          >
            Filter by child
          </label>
          <select
            id="history-child-filter"
            value={child ?? ""}
            onChange={(event) => {
              const value = event.target.value;
              window.location.assign(
                value
                  ? `/app/logs?child=${encodeURIComponent(value)}`
                  : "/app/logs",
              );
            }}
            className="mt-1 w-full sm:w-64 rounded-lg border border-[--color-control-line] bg-white min-h-11 px-3 py-2 text-base"
          >
            <option value="">All children</option>
            {children.ok &&
              children.data.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.nickname}
                </option>
              ))}
          </select>
        </div>

        {page.items.length === 0 ? (
          <p className="text-sm text-stone-600">
            No day logs yet — start one below.
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {page.items.map((entry) => (
              <LogRow key={entry.id} entry={entry} />
            ))}
          </ul>
        )}

        {page.nextCursor && (
          <button
            type="button"
            onClick={onLoadMore}
            disabled={loadingMore}
            className="self-start rounded-lg border border-[--color-control-line] min-h-11 px-4 py-2 text-sm font-medium text-stone-700 hover:bg-stone-50 disabled:opacity-60"
          >
            {loadingMore ? "Loading…" : "Load more"}
          </button>
        )}
      </section>

      <section
        aria-labelledby="new-log-heading"
        className="flex flex-col gap-3"
      >
        <h2
          id="new-log-heading"
          className="font-[family-name:var(--font-display)] text-lg font-extrabold text-stone-900"
        >
          Start a day log
        </h2>
        <p className="text-sm text-stone-600">
          Pick a child and a date — the editor opens the existing log for that
          day or offers to create one from one of your templates.
        </p>
        {children.ok && children.data.length === 0 ? (
          <p className="text-sm text-stone-600">
            Add a child profile first —{" "}
            <a
              href="/app"
              className="font-medium text-ui-green underline-offset-2 hover:underline"
            >
              go to child profiles
            </a>
            .
          </p>
        ) : (
          <form
            onSubmit={onStartLog}
            className="flex flex-wrap items-end gap-2"
          >
            <div>
              <label
                htmlFor="new-log-child"
                className="block text-sm font-medium text-stone-800"
              >
                Child
              </label>
              <select
                id="new-log-child"
                value={newChild}
                onChange={(event) => setNewChild(event.target.value)}
                className="mt-1 w-full sm:w-56 rounded-lg border border-[--color-control-line] bg-white min-h-11 px-3 py-2 text-base"
              >
                {children.ok &&
                  children.data.map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {entry.nickname}
                    </option>
                  ))}
              </select>
            </div>
            <div>
              <label
                htmlFor="new-log-date"
                className="block text-sm font-medium text-stone-800"
              >
                Date
              </label>
              <input
                id="new-log-date"
                type="date"
                value={newDate}
                onChange={(event) => setNewDate(event.target.value)}
                className="mt-1 rounded-lg border border-[--color-control-line] bg-white min-h-11 px-3 py-2 text-base"
                required
              />
            </div>
            <button
              type="submit"
              className="rounded-lg bg-ui-green min-h-11 px-4 py-2 text-sm font-semibold text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ui-green"
            >
              Open editor
            </button>
          </form>
        )}
      </section>
    </div>
  );
}

function LogRow({ entry }: { entry: LogListItem }) {
  return (
    <li className="rounded-lg border border-[--color-line] bg-white px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="flex flex-col">
          <a
            href={`/app/logs/${entry.logDate}?child=${encodeURIComponent(entry.childId)}`}
            className="inline-flex min-h-11 items-center font-medium text-ui-green underline-offset-2 hover:underline"
          >
            {entry.logDate} — {entry.childNickname}
          </a>
          <span className="text-xs text-ui-ink">
            {entry.entryCount} {entry.entryCount === 1 ? "entry" : "entries"} ·
            last updated {formatTimestamp(entry.updatedAt)}
          </span>
        </span>
        <a
          href={`/app/logs/${entry.logDate}?child=${encodeURIComponent(entry.childId)}`}
          className="inline-flex min-h-11 min-w-11 items-center justify-center text-sm font-medium text-ui-green underline-offset-2 hover:underline"
        >
          Open
        </a>
      </div>
    </li>
  );
}

/** Today in the BROWSER's local time as YYYY-MM-DD (D7: browser default). */
function todayLocal(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** Compact local display for a last-updated timestamp. */
function formatTimestamp(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return iso;
  }
  return parsed.toLocaleString();
}

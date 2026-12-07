/**
 * /app/logs/$date (issue #26; SPEC §Routes): the day-log editor. `$date`
 * is `YYYY-MM-DD` (D2/D7); the child is carried in the `?child=` search
 * parameter and the log is resolved by `(childId, date)`. When no log
 * exists for that child/date the page offers creation (child + template
 * selectors) and opens the created log; a duplicate create surfaces the
 * server's CONFLICT 409 with the existing id and opens it (FR-16).
 * A malformed `$date` renders a validation message — never a crash (D2).
 *
 * Entry editing (FR-18/FR-19; TR-03; D16): one add-form per snapshot item
 * plus per-entry edit/delete. Saves are optimistic in the sense FR-21
 * requires — typed values live in in-memory form state, a pending
 * indicator appears synchronously (well under 100 ms), typing is never
 * blocked, a failed save KEEPS the in-memory values and says the change
 * was NOT saved, and a 409 offers reload-to-latest instead of a silent
 * overwrite. No offline queue, no service worker, no browser storage of
 * care data (FR-21). Notes carry the plain FR-39 warning; nothing here
 * interprets values clinically.
 */
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";

import { isUuidShape, validateLogDate } from "../../../domain/care-values";
import type { TemplateListItem } from "../../../server/care/templates";
import { listTemplatesFn } from "../../../server/care/templates-fns";
import type { ChildProfileView } from "../../../server/care/children";
import { listChildrenFn } from "../../../server/care/children-fns";
import { createLogFn, deleteLogFn } from "../../../server/care/logs-fns";
import {
  createEntryFn,
  deleteEntryFn,
  updateEntryFn,
} from "../../../server/care/entries-fns";
import type { EntryView, LogView } from "../../../server/care/logs";
import { getLogFn } from "../../../server/care/logs-fns";
import { envelopeMessage } from "../../-auth-ui";

export const Route = createFileRoute("/app/logs/$date")({
  head: () => ({ meta: [{ title: "Day log — Toddlebook" }] }),
  validateSearch: (search: Record<string, unknown>) => ({
    child: typeof search.child === "string" ? search.child : undefined,
  }),
  loaderDeps: ({ search }) => ({ child: search.child }),
  loader: async ({ params, deps }) => {
    const date = validateLogDate(params.date);
    if ("problem" in date) {
      return { kind: "bad-date" as const, date: params.date };
    }
    if (deps.child) {
      const result = await getLogForEditor(deps.child, date.value);
      if (result.kind === "view") {
        return { kind: "view" as const, log: result.log };
      }
      if (result.kind === "error") {
        return { kind: "error" as const, text: result.text };
      }
      // NOT_FOUND → creation offer (D2). Fall through.
    }
    const [children, templates] = await Promise.all([
      listChildrenFn(),
      listTemplatesFn(),
    ]);
    return {
      kind: "create" as const,
      date: date.value,
      children,
      templates,
      childParam: deps.child,
    };
  },
  component: LogEditorPage,
});

async function getLogForEditor(
  childId: string,
  date: string,
): Promise<
  | { kind: "view"; log: LogView }
  | { kind: "error"; text: string }
  | { kind: "not-found" }
> {
  const result = await getLogFn({ data: { childId, date } });
  if (result.ok) {
    return { kind: "view", log: result.data };
  }
  if (result.error.code === "NOT_FOUND") {
    return { kind: "not-found" };
  }
  // INTERNAL (a corrupt snapshot) or anything else: never offer creation
  // on top of a server-side failure, and never surface stored JSON (D5).
  return { kind: "error", text: result.error.message };
}

function LogEditorPage() {
  const data = Route.useLoaderData();

  if (data.kind === "bad-date") {
    return (
      <div className="flex flex-col gap-4">
        <p
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800"
        >
          “{data.date}” is not a valid date. Use the YYYY-MM-DD format, for
          example /app/logs/2026-01-31.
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
  if (data.kind === "error") {
    return (
      <div className="flex flex-col gap-4">
        <p
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800"
        >
          {data.text}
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
  if (data.kind === "create") {
    return (
      <CreateLogForm
        date={data.date}
        childrenResult={data.children}
        templatesResult={data.templates}
        childParam={data.childParam}
      />
    );
  }
  return <LogEditor key={data.log.id} log={data.log} />;
}

/** Creation offer (D2): child + template selectors; then opens the log. */
function CreateLogForm({
  date,
  childrenResult,
  templatesResult,
  childParam,
}: {
  date: string;
  childrenResult: Awaited<ReturnType<typeof listChildrenFn>>;
  templatesResult: Awaited<ReturnType<typeof listTemplatesFn>>;
  childParam?: string;
}) {
  const [childId, setChildId] = useState(() => {
    if (childParam && isUuidShape(childParam)) {
      return childParam;
    }
    return childrenResult.ok ? (childrenResult.data[0]?.id ?? "") : "";
  });
  const [templateId, setTemplateId] = useState(
    templatesResult.ok ? (templatesResult.data[0]?.id ?? "") : "",
  );
  const [error, setError] = useState<string | null>(
    childrenResult.ok ? null : childrenResult.error.message,
  );
  const [pending, setPending] = useState(false);

  const children = childrenResult.ok ? childrenResult.data : [];
  const templates = templatesResult.ok ? templatesResult.data : [];

  async function onCreate(event: React.FormEvent) {
    event.preventDefault();
    setPending(true);
    setError(null);
    try {
      const result = await createLogFn({
        data: { childId, date, templateId },
      });
      if (result.ok) {
        openLog(date, childId);
        return;
      }
      if (
        result.error.code === "CONFLICT" &&
        result.error.fields?.existingLogId
      ) {
        // FR-16: open the existing log — never overwrite or merge.
        openLog(date, childId);
        return;
      }
      setError(result.error.message);
    } catch (err) {
      setError(envelopeMessage(err, "Could not create the log. Try again."));
    } finally {
      setPending(false);
    }
  }

  if (children.length === 0) {
    return (
      <div className="flex flex-col gap-4">
        <h1 className="font-[family-name:var(--font-display)] text-xl font-extrabold text-stone-900">
          New day log — {date}
        </h1>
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
      </div>
    );
  }
  if (templates.length === 0) {
    return (
      <div className="flex flex-col gap-4">
        <h1 className="font-[family-name:var(--font-display)] text-xl font-extrabold text-stone-900">
          New day log — {date}
        </h1>
        <p className="text-sm text-stone-600">
          Logs start from one of your saved templates —{" "}
          <a
            href="/app/templates"
            className="font-medium text-ui-green underline-offset-2 hover:underline"
          >
            create a template
          </a>{" "}
          first.
        </p>
      </div>
    );
  }

  return (
    <form onSubmit={onCreate} className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="font-[family-name:var(--font-display)] text-xl font-extrabold text-stone-900">
          New day log — {date}
        </h1>
        <a
          href="/app/logs"
          className="inline-flex min-h-11 min-w-11 items-center justify-center text-sm font-medium text-ui-green underline-offset-2 hover:underline"
        >
          ← All logs
        </a>
      </div>
      {error && (
        <p
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800"
        >
          {error}
        </p>
      )}
      <p className="text-sm text-stone-600">
        The log copies your template's sheet layout as an immutable snapshot —
        later template edits or deletion never change this day.
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <label
            htmlFor="new-log-child-select"
            className="block text-sm font-medium text-stone-800"
          >
            Child
          </label>
          <select
            id="new-log-child-select"
            value={childId}
            onChange={(event) => setChildId(event.target.value)}
            className="mt-1 w-full sm:w-56 rounded-lg border border-[--color-control-line] bg-white min-h-11 px-3 py-2 text-base"
          >
            {children.map((child) => (
              <option key={child.id} value={child.id}>
                {child.nickname}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label
            htmlFor="new-log-template-select"
            className="block text-sm font-medium text-stone-800"
          >
            Template
          </label>
          <select
            id="new-log-template-select"
            value={templateId}
            onChange={(event) => setTemplateId(event.target.value)}
            className="mt-1 w-full sm:w-64 rounded-lg border border-[--color-control-line] bg-white min-h-11 px-3 py-2 text-base"
          >
            {templates.map((template) => (
              <option key={template.id} value={template.id}>
                {template.name}
              </option>
            ))}
          </select>
        </div>
        <button
          type="submit"
          disabled={pending}
          className="rounded-lg bg-ui-green min-h-11 px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-60"
        >
          {pending ? "Creating…" : "Create log"}
        </button>
      </div>
    </form>
  );
}

function openLog(date: string, childId: string): void {
  window.location.assign(
    `/app/logs/${date}?child=${encodeURIComponent(childId)}`,
  );
}

type Banner =
  | { kind: "error"; text: string }
  | { kind: "conflict"; text: string }
  | { kind: "notice"; text: string };

/** The current wall-clock time as HH:MM (D7 input shape). */
function nowHHMM(): string {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, "0")}:${String(
    now.getMinutes(),
  ).padStart(2, "0")}`;
}

function sortEntries(entries: EntryView[]): EntryView[] {
  return [...entries].sort(
    (a, b) =>
      a.occurredTime.localeCompare(b.occurredTime) || a.id.localeCompare(b.id),
  );
}

function LogEditor({ log }: { log: LogView }) {
  const [entries, setEntries] = useState<EntryView[]>(() =>
    sortEntries(log.entries),
  );
  const [banner, setBanner] = useState<Banner | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [addForms, setAddForms] = useState<
    Record<number, { time: string; value: string; note: string }>
  >(() =>
    Object.fromEntries(
      log.config.items.map((_, index) => [
        index,
        { time: nowHHMM(), value: "", note: "" },
      ]),
    ),
  );
  const [editing, setEditing] = useState<null | {
    id: string;
    token: string;
    itemIndex: number;
    time: string;
    value: string;
    note: string;
  }>(null);
  const [deletingLog, setDeletingLog] = useState(false);

  function patchAddForm(
    index: number,
    patch: Partial<{ time: string; value: string; note: string }>,
  ): void {
    setAddForms((current) => ({
      ...current,
      [index]: { ...current[index], ...patch },
    }));
  }

  function openEdit(entry: EntryView): void {
    setEditing({
      id: entry.id,
      token: entry.updatedAtToken,
      itemIndex: entry.itemIndex,
      time: entry.occurredTime,
      value: entry.value ?? "",
      note: entry.note ?? "",
    });
    setBanner(null);
  }

  /** FR-21/D16: a failed save never clears the in-memory form values. */
  function saveFailure(message: string): void {
    setBanner({
      kind: "error",
      text: `Your change was not saved. ${message} Your entry is still in the form below — try again.`,
    });
  }

  async function onAddEntry(
    event: React.FormEvent,
    itemIndex: number,
  ): Promise<void> {
    event.preventDefault();
    const form = addForms[itemIndex];
    const key = `add-${itemIndex}`;
    setPendingKey(key); // synchronous → visible well under 100 ms (TR-03)
    setBanner(null);
    try {
      const result = await createEntryFn({
        data: {
          dayLogId: log.id,
          itemIndex,
          occurredTime: form.time,
          value: form.value,
          note: form.note,
          // FR-19: the client generates the idempotency key per attempt.
          clientKey: crypto.randomUUID(),
        },
      });
      if (result.ok) {
        setEntries((current) => sortEntries([...current, result.data]));
        setAddForms((current) => ({
          ...current,
          [itemIndex]: { ...current[itemIndex], value: "", note: "" },
        }));
        setBanner({ kind: "notice", text: "Entry saved." });
      } else if (result.error.code === "CONFLICT") {
        setBanner({
          kind: "conflict",
          text: `${result.error.message} Reload to load the saved version.`,
        });
      } else {
        saveFailure(result.error.message);
      }
    } catch (err) {
      saveFailure(envelopeMessage(err, "The change could not be saved."));
    } finally {
      setPendingKey(null);
    }
  }

  async function onEditSave(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (!editing) {
      return;
    }
    const key = `edit-${editing.id}`;
    setPendingKey(key);
    setBanner(null);
    try {
      const result = await updateEntryFn({
        data: {
          id: editing.id,
          updatedAt: editing.token,
          itemIndex: editing.itemIndex,
          occurredTime: editing.time,
          value: editing.value,
          note: editing.note,
        },
      });
      if (result.ok) {
        const saved = result.data;
        setEntries((current) =>
          sortEntries(
            current.map((entry) => (entry.id === saved.id ? saved : entry)),
          ),
        );
        setEditing(null);
        setBanner({ kind: "notice", text: "Entry saved." });
      } else if (result.error.code === "CONFLICT") {
        // FR-19/D16: stale edit → offer reload, never a silent overwrite.
        setBanner({
          kind: "conflict",
          text: `${result.error.message} Your edit is still open below — reload to load the latest version first.`,
        });
      } else {
        saveFailure(result.error.message);
      }
    } catch (err) {
      saveFailure(envelopeMessage(err, "The change could not be saved."));
    } finally {
      setPendingKey(null);
    }
  }

  async function onDeleteEntry(entry: EntryView): Promise<void> {
    const key = `del-${entry.id}`;
    setPendingKey(key);
    setBanner(null);
    try {
      const result = await deleteEntryFn({ data: { id: entry.id } });
      if (result.ok) {
        setEntries((current) => current.filter((row) => row.id !== entry.id));
        if (editing?.id === entry.id) {
          setEditing(null);
        }
        setBanner({ kind: "notice", text: "Entry deleted." });
      } else {
        saveFailure(result.error.message);
      }
    } catch (err) {
      saveFailure(envelopeMessage(err, "The change could not be saved."));
    } finally {
      setPendingKey(null);
    }
  }

  async function onDeleteLog(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    setPendingKey("delete-log");
    setBanner(null);
    try {
      const result = await deleteLogFn({ data: { id: log.id, confirm: true } });
      if (result.ok) {
        window.location.assign("/app/logs");
        return;
      }
      setBanner({ kind: "error", text: result.error.message });
    } catch (err) {
      setBanner({
        kind: "error",
        text: envelopeMessage(err, "Could not delete the log. Try again."),
      });
    } finally {
      setPendingKey(null);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="font-[family-name:var(--font-display)] text-xl font-extrabold text-stone-900">
          {log.logDate} — {log.childNickname}
        </h1>
        <a
          href="/app/logs"
          className="inline-flex min-h-11 min-w-11 items-center justify-center text-sm font-medium text-ui-green underline-offset-2 hover:underline"
        >
          ← All logs
        </a>
      </div>

      <p className="text-sm text-stone-600">
        {entries.length} {entries.length === 1 ? "entry" : "entries"} · sheet:{" "}
        {log.config.mainLanguage}
        {log.config.subLanguage ? ` + ${log.config.subLanguage}` : ""} ·{" "}
        {log.config.daysPerPage === 1 ? "1 day" : "2 days"} per page. The layout
        was copied from{" "}
        {log.templateId
          ? "your template at creation"
          : "a template that has since been deleted"}{" "}
        and never changes.
      </p>

      <p className="rounded-lg border border-[--color-line] bg-white px-3 py-2 text-xs text-stone-600">
        Notes are optional. Please avoid unnecessary medical detail — Toddlebook
        stores notes as plain text, does not interpret entries, and is not
        medical advice.
      </p>

      {banner && (
        <div
          role={banner.kind === "notice" ? "status" : "alert"}
          className={
            banner.kind === "notice"
              ? "rounded-lg border border-[--color-active-line] bg-[--color-active-wash] px-3 py-2 text-sm text-[--color-active-green]"
              : banner.kind === "conflict"
                ? "rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900"
                : "rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800"
          }
        >
          <span data-testid="save-banner">{banner.text}</span>
          {banner.kind === "conflict" && (
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="inline-flex min-h-11 min-w-11 items-center justify-center px-2 ml-2 font-semibold underline underline-offset-2"
            >
              Reload latest
            </button>
          )}
        </div>
      )}
      {pendingKey && (
        <p role="status" className="text-xs font-medium text-ui-ink">
          Saving…
        </p>
      )}

      <div className="flex flex-col gap-4">
        {log.config.items.map((item, index) => {
          const itemEntries = entries.filter(
            (entry) => entry.itemIndex === index,
          );
          const form = addForms[index] ?? {
            time: nowHHMM(),
            value: "",
            note: "",
          };
          return (
            <section
              key={`${item.label}-${index}`}
              aria-labelledby={`item-${index}-heading`}
              className="flex flex-col gap-2 rounded-lg border border-[--color-line] bg-white px-4 py-3"
            >
              <h2
                id={`item-${index}-heading`}
                className="text-base font-extrabold text-stone-900"
              >
                {item.label}
                {item.translation && (
                  <span className="ml-2 text-sm font-medium text-ui-ink">
                    {item.translation}
                  </span>
                )}
              </h2>

              {itemEntries.length > 0 && (
                <ul className="flex flex-col gap-2">
                  {itemEntries.map((entry) => (
                    <li
                      key={entry.id}
                      className="flex flex-col gap-2 rounded-lg border border-[--color-control-line] px-3 py-2"
                    >
                      {editing?.id === entry.id ? (
                        <form
                          onSubmit={onEditSave}
                          className="flex flex-col gap-2"
                        >
                          <span className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
                            <span>
                              <label
                                htmlFor={`edit-item-${entry.id}`}
                                className="block text-sm font-medium text-stone-800"
                              >
                                Item
                              </label>
                              <select
                                id={`edit-item-${entry.id}`}
                                value={editing.itemIndex}
                                onChange={(event) =>
                                  setEditing({
                                    ...editing,
                                    itemIndex: Number(event.target.value),
                                  })
                                }
                                className="mt-1 w-full sm:w-auto rounded-lg border border-[--color-control-line] bg-white min-h-11 px-3 py-2 text-base"
                              >
                                {log.config.items.map((option, optionIndex) => (
                                  <option key={optionIndex} value={optionIndex}>
                                    {option.label}
                                  </option>
                                ))}
                              </select>
                            </span>
                            <span>
                              <label
                                htmlFor={`edit-time-${entry.id}`}
                                className="block text-sm font-medium text-stone-800"
                              >
                                Time
                              </label>
                              <input
                                id={`edit-time-${entry.id}`}
                                type="time"
                                step={60}
                                value={editing.time}
                                onChange={(event) =>
                                  setEditing({
                                    ...editing,
                                    time: event.target.value,
                                  })
                                }
                                className="mt-1 w-full sm:w-auto rounded-lg border border-[--color-control-line] bg-white min-h-11 px-3 py-2 text-base"
                                required
                              />
                            </span>
                            <span>
                              <label
                                htmlFor={`edit-value-${entry.id}`}
                                className="block text-sm font-medium text-stone-800"
                              >
                                Value (optional)
                              </label>
                              <input
                                id={`edit-value-${entry.id}`}
                                type="text"
                                maxLength={64}
                                value={editing.value}
                                onChange={(event) =>
                                  setEditing({
                                    ...editing,
                                    value: event.target.value,
                                  })
                                }
                                className="mt-1 w-full sm:w-40 rounded-lg border border-[--color-control-line] bg-white min-h-11 px-3 py-2 text-base"
                              />
                            </span>
                          </span>
                          <span>
                            <label
                              htmlFor={`edit-note-${entry.id}`}
                              className="block text-sm font-medium text-stone-800"
                            >
                              Note (optional, not medical advice)
                            </label>
                            <textarea
                              id={`edit-note-${entry.id}`}
                              maxLength={500}
                              rows={2}
                              value={editing.note}
                              onChange={(event) =>
                                setEditing({
                                  ...editing,
                                  note: event.target.value,
                                })
                              }
                              className="mt-1 w-full rounded-lg border border-[--color-control-line] bg-white min-h-11 px-3 py-2 text-base"
                            />
                          </span>
                          <span className="flex gap-2">
                            <button
                              type="submit"
                              disabled={pendingKey !== null}
                              className="rounded-lg bg-ui-green min-h-11 px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-60"
                            >
                              Save entry
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditing(null)}
                              className="rounded-lg border border-[--color-control-line] min-h-11 px-4 py-2 text-sm font-medium text-stone-700 hover:bg-stone-50"
                            >
                              Cancel
                            </button>
                          </span>
                        </form>
                      ) : (
                        <>
                          <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm text-stone-800">
                            <span className="font-semibold">
                              {entry.occurredTime}
                            </span>
                            {entry.value && <span>{entry.value}</span>}
                            {entry.note && (
                              <span className="text-stone-600">
                                Note: {entry.note}
                              </span>
                            )}
                          </span>
                          <span className="flex gap-3 text-sm">
                            <button
                              type="button"
                              onClick={() => openEdit(entry)}
                              className="inline-flex min-h-11 min-w-11 items-center justify-center px-2 font-medium text-ui-green underline-offset-2 hover:underline"
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              onClick={() => onDeleteEntry(entry)}
                              disabled={pendingKey !== null}
                              className="inline-flex min-h-11 min-w-11 items-center justify-center px-2 font-medium text-red-700 underline-offset-2 hover:underline disabled:opacity-60"
                            >
                              Delete
                            </button>
                          </span>
                        </>
                      )}
                    </li>
                  ))}
                </ul>
              )}

              <form
                onSubmit={(event) => onAddEntry(event, index)}
                className="flex flex-col gap-3 border-t border-dashed border-[--color-control-line] pt-3 sm:flex-row sm:flex-wrap sm:items-end"
              >
                <span>
                  <label
                    htmlFor={`add-time-${index}`}
                    className="block text-sm font-medium text-stone-800"
                  >
                    Add at time
                  </label>
                  <input
                    id={`add-time-${index}`}
                    type="time"
                    step={60}
                    value={form.time}
                    onChange={(event) =>
                      patchAddForm(index, { time: event.target.value })
                    }
                    className="mt-1 w-full sm:w-auto rounded-lg border border-[--color-control-line] bg-white min-h-11 px-3 py-2 text-base"
                    required
                  />
                </span>
                <span>
                  <label
                    htmlFor={`add-value-${index}`}
                    className="block text-sm font-medium text-stone-800"
                  >
                    Value (optional)
                  </label>
                  <input
                    id={`add-value-${index}`}
                    type="text"
                    maxLength={64}
                    value={form.value}
                    onChange={(event) =>
                      patchAddForm(index, { value: event.target.value })
                    }
                    className="mt-1 w-full sm:w-40 rounded-lg border border-[--color-control-line] bg-white min-h-11 px-3 py-2 text-base"
                  />
                </span>
                <span className="min-w-0 sm:min-w-48 sm:flex-1">
                  <label
                    htmlFor={`add-note-${index}`}
                    className="block text-sm font-medium text-stone-800"
                  >
                    Note (optional, not medical advice)
                  </label>
                  <input
                    id={`add-note-${index}`}
                    type="text"
                    maxLength={500}
                    value={form.note}
                    onChange={(event) =>
                      patchAddForm(index, { note: event.target.value })
                    }
                    className="mt-1 w-full rounded-lg border border-[--color-control-line] bg-white min-h-11 px-3 py-2 text-base"
                  />
                </span>
                <button
                  type="submit"
                  disabled={pendingKey !== null}
                  className="rounded-lg border border-ui-green min-h-11 px-4 py-2 text-sm font-semibold text-ui-green hover:bg-[--color-active-wash] disabled:opacity-60"
                >
                  Add entry
                </button>
              </form>
            </section>
          );
        })}
      </div>

      <section
        aria-labelledby="delete-log-heading"
        className="flex flex-col gap-2"
      >
        <h2
          id="delete-log-heading"
          className="text-sm font-extrabold text-stone-900"
        >
          Delete this log
        </h2>
        {deletingLog ? (
          <form
            onSubmit={onDeleteLog}
            className="flex flex-col gap-2 rounded-lg border border-red-200 bg-red-50 p-3"
          >
            <p className="text-sm text-red-800">
              Delete the {log.logDate} log for {log.childNickname} and its{" "}
              {entries.length} {entries.length === 1 ? "entry" : "entries"}? An
              empty log can be created again afterwards. This cannot be undone.
            </p>
            <span className="flex gap-2">
              <button
                type="submit"
                disabled={pendingKey !== null}
                className="rounded-lg bg-red-700 min-h-11 px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-60"
              >
                Delete log
              </button>
              <button
                type="button"
                onClick={() => setDeletingLog(false)}
                className="rounded-lg border border-[--color-control-line] bg-white min-h-11 px-4 py-2 text-sm font-medium text-stone-700 hover:bg-stone-50"
              >
                Cancel
              </button>
            </span>
          </form>
        ) : (
          <button
            type="button"
            onClick={() => setDeletingLog(true)}
            className="inline-flex min-h-11 min-w-11 items-center justify-center px-2 self-start text-sm font-medium text-red-700 underline-offset-2 hover:underline"
          >
            Delete log…
          </button>
        )}
      </section>
    </div>
  );
}

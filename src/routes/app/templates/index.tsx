/**
 * /app/templates (issue #25; SPEC §Routes): the owner's template list and
 * the "new from defaults" entry (D9). Creating without a config stores the
 * domain default set server-side; limits (1–80 name, 50 templates) are
 * enforced by the server — the UI hints are convenience only (AC-1).
 * Owner scoping comes from the session (FR-22).
 */
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";

import type { TemplateListItem } from "../../../server/care/templates";
import {
  createTemplateFn,
  deleteTemplateFn,
  listTemplatesFn,
  updateTemplateFn,
} from "../../../server/care/templates-fns";
import { envelopeMessage } from "../../-auth-ui";

export const Route = createFileRoute("/app/templates/")({
  head: () => ({ meta: [{ title: "Sheet templates — Toddlebook" }] }),
  loader: () => listTemplatesFn(),
  component: TemplatesPage,
});

function TemplatesPage() {
  const initial = Route.useLoaderData();
  const [templates, setTemplates] = useState<TemplateListItem[]>(
    initial.ok ? initial.data : [],
  );
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(
    initial.ok ? null : initial.error.message,
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [renaming, setRenaming] = useState<{
    id: string;
    value: string;
  } | null>(null);
  const [deleting, setDeleting] = useState<TemplateListItem | null>(null);

  async function run<T>(
    action: () => Promise<T>,
    onOk: (result: T) => void,
  ): Promise<void> {
    setPending(true);
    setError(null);
    setNotice(null);
    try {
      await action().then(onOk);
    } catch (err) {
      setError(envelopeMessage(err, "Something went wrong. Try again."));
    } finally {
      setPending(false);
    }
  }

  async function onCreateFromDefaults(event: React.FormEvent) {
    event.preventDefault();
    await run(
      () => createTemplateFn({ data: { name } }),
      (result) => {
        if (result.ok) {
          // Land in the editor seeded with the stored default set (D9).
          window.location.assign(`/app/templates/${result.data.id}`);
        } else {
          setError(result.error.message);
        }
      },
    );
  }

  async function onRename(event: React.FormEvent) {
    event.preventDefault();
    if (!renaming) {
      return;
    }
    const id = renaming.id;
    await run(
      () => updateTemplateFn({ data: { id, name: renaming.value } }),
      (result) => {
        if (result.ok) {
          setTemplates((current) =>
            current.map((template) =>
              template.id === id
                ? {
                    ...template,
                    name: result.data.name,
                    updatedAt: result.data.updatedAt,
                  }
                : template,
            ),
          );
          setRenaming(null);
          setNotice("Template renamed.");
        } else {
          setError(result.error.message);
        }
      },
    );
  }

  async function onDelete(event: React.FormEvent) {
    event.preventDefault();
    if (!deleting) {
      return;
    }
    const id = deleting.id;
    await run(
      () => deleteTemplateFn({ data: { id } }),
      (result) => {
        if (result.ok) {
          setTemplates((current) => current.filter((t) => t.id !== id));
          setDeleting(null);
          setNotice("Template deleted. Existing logs keep their snapshots.");
        } else {
          setError(result.error.message);
        }
      },
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <section
        aria-labelledby="templates-heading"
        className="flex flex-col gap-4"
      >
        <div>
          <h1
            id="templates-heading"
            className="font-[family-name:var(--font-display)] text-xl font-extrabold text-stone-900"
          >
            Sheet templates
          </h1>
          <p className="text-sm text-stone-600">
            Reusable sheet layouts for daily logs. Editing or deleting a
            template never changes an existing log. Up to 50 templates.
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

        {templates.length === 0 ? (
          <p className="text-sm text-stone-600">
            No templates yet — start from the default sheet below.
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {templates.map((template) => (
              <li
                key={template.id}
                className="rounded-lg border border-[--color-line] bg-white px-4 py-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <span className="flex flex-col">
                    <a
                      href={`/app/templates/${template.id}`}
                      className="inline-flex min-h-11 items-center font-medium text-ui-green underline-offset-2 hover:underline"
                    >
                      {template.name}
                    </a>
                    <span className="text-xs text-ui-ink">
                      {template.itemCount}{" "}
                      {template.itemCount === 1 ? "item" : "items"} · updated{" "}
                      {template.updatedAt.slice(0, 10)}
                    </span>
                  </span>
                  <span className="flex gap-2 text-sm">
                    <a
                      href={`/app/templates/${template.id}`}
                      className="inline-flex min-h-11 min-w-11 items-center justify-center font-medium text-ui-green underline-offset-2 hover:underline"
                    >
                      Edit
                    </a>
                    <button
                      type="button"
                      onClick={() =>
                        setRenaming({ id: template.id, value: template.name })
                      }
                      className="inline-flex min-h-11 min-w-11 items-center justify-center px-2 font-medium text-ui-green underline-offset-2 hover:underline"
                    >
                      Rename
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeleting(template)}
                      className="inline-flex min-h-11 min-w-11 items-center justify-center px-2 font-medium text-red-700 underline-offset-2 hover:underline"
                    >
                      Delete
                    </button>
                  </span>
                </div>
                {renaming?.id === template.id && (
                  <form
                    onSubmit={onRename}
                    className="mt-3 flex flex-wrap items-end gap-2"
                  >
                    <div>
                      <label
                        htmlFor={`rename-${template.id}`}
                        className="block text-sm font-medium text-stone-800"
                      >
                        New name (1–80 characters)
                      </label>
                      <input
                        id={`rename-${template.id}`}
                        type="text"
                        value={renaming.value}
                        maxLength={80}
                        onChange={(event) =>
                          setRenaming({
                            id: template.id,
                            value: event.target.value,
                          })
                        }
                        className="mt-1 w-full sm:w-64 rounded-lg border border-[--color-control-line] bg-white min-h-11 px-3 py-2 text-base focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ui-green"
                        required
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={pending}
                      className="rounded-lg bg-ui-green min-h-11 px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-60"
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      onClick={() => setRenaming(null)}
                      className="rounded-lg border border-[--color-control-line] min-h-11 px-4 py-2 text-sm font-medium text-stone-700 hover:bg-stone-50"
                    >
                      Cancel
                    </button>
                  </form>
                )}
                {deleting?.id === template.id && (
                  <form
                    onSubmit={onDelete}
                    className="mt-3 flex flex-col gap-2 rounded-lg border border-red-200 bg-red-50 p-3"
                  >
                    <p className="text-sm text-red-800">
                      Delete <strong>{deleting.name}</strong>? Logs already
                      created from it keep their layout. This cannot be undone.
                    </p>
                    <span className="flex gap-2">
                      <button
                        type="submit"
                        disabled={pending}
                        className="rounded-lg bg-red-700 min-h-11 px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-60"
                      >
                        Delete template
                      </button>
                      <button
                        type="button"
                        onClick={() => setDeleting(null)}
                        className="rounded-lg border border-[--color-control-line] bg-white min-h-11 px-4 py-2 text-sm font-medium text-stone-700 hover:bg-stone-50"
                      >
                        Cancel
                      </button>
                    </span>
                  </form>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section
        aria-labelledby="new-template-heading"
        className="flex flex-col gap-3"
      >
        <h2
          id="new-template-heading"
          className="font-[family-name:var(--font-display)] text-lg font-extrabold text-stone-900"
        >
          New from the default sheet
        </h2>
        <p className="text-sm text-stone-600">
          Starts from the existing default item and language set: two days per
          page, English + 中文, and the five default items.
        </p>
        <form
          onSubmit={onCreateFromDefaults}
          className="flex flex-wrap items-end gap-2"
        >
          <div>
            <label
              htmlFor="new-template-name"
              className="block text-sm font-medium text-stone-800"
            >
              Template name (1–80 characters)
            </label>
            <input
              id="new-template-name"
              type="text"
              value={name}
              maxLength={80}
              onChange={(event) => setName(event.target.value)}
              placeholder="Default sheet"
              className="mt-1 w-full sm:w-64 rounded-lg border border-[--color-control-line] bg-white min-h-11 px-3 py-2 text-base focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ui-green"
              required
            />
          </div>
          <button
            type="submit"
            disabled={pending}
            className="rounded-lg bg-ui-green min-h-11 px-4 py-2 text-sm font-semibold text-white hover:opacity-90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ui-green disabled:opacity-60"
          >
            Create template
          </button>
        </form>
      </section>
    </div>
  );
}

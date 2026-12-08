/**
 * /app/templates/$id (issue #25; SPEC §Routes): the template editor. The
 * loader reads one OWNED, re-validated template (a foreign or malformed id
 * renders exactly like a missing one, FR-22). Editing starts from the
 * stored config — a template created from defaults shows the existing
 * default set (D9). The server revalidates everything; UI bounds are a
 * convenience only (AC-1).
 */
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";

import {
  ICON_KEYS,
  MAX_ITEMS,
  MAX_ITEMS_TWO_DAYS,
  MAX_LABEL_LENGTH,
  NO_ICON,
  SHEET_LANGUAGES,
  type IconKey,
  type TemplateConfigV1,
} from "../../../domain/sheet-config";
import {
  getTemplateFn,
  updateTemplateFn,
} from "../../../server/care/templates-fns";
import { envelopeMessage } from "../../-auth-ui";

export const Route = createFileRoute("/app/templates/$id")({
  head: () => ({ meta: [{ title: "Edit sheet template — Toddlebook" }] }),
  loader: ({ params }) => getTemplateFn({ data: { id: params.id } }),
  component: TemplateEditorPage,
});

function TemplateEditorPage() {
  const initial = Route.useLoaderData();
  if (!initial.ok) {
    return (
      <div className="flex flex-col gap-4">
        <p
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800"
        >
          {initial.error.code === "NOT_FOUND"
            ? "Template not found."
            : initial.error.message}
        </p>
        <a
          href="/app/templates"
          className="inline-flex min-h-11 min-w-11 items-center justify-center text-sm font-medium text-ui-green underline-offset-2 hover:underline"
        >
          ← All templates
        </a>
      </div>
    );
  }

  return (
    <TemplateEditor
      key={initial.data.id}
      id={initial.data.id}
      initialName={initial.data.name}
      initialConfig={initial.data.config}
    />
  );
}

function TemplateEditor({
  id,
  initialName,
  initialConfig,
}: {
  id: string;
  initialName: string;
  initialConfig: TemplateConfigV1;
}) {
  const [name, setName] = useState(initialName);
  const [config, setConfig] = useState<TemplateConfigV1>(initialConfig);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [newLabel, setNewLabel] = useState("");
  const [newTranslation, setNewTranslation] = useState("");
  const [newIcon, setNewIcon] = useState<IconKey>("Check");

  const maxItems = config.daysPerPage === 2 ? MAX_ITEMS_TWO_DAYS : MAX_ITEMS;

  function patchConfig(patch: Partial<TemplateConfigV1>): void {
    setConfig((current) => ({ ...current, ...patch }));
  }

  function updateItem(
    index: number,
    patch: Partial<TemplateConfigV1["items"][number]>,
  ): void {
    setConfig((current) => ({
      ...current,
      items: current.items.map((item, i) =>
        i === index ? { ...item, ...patch } : item,
      ),
    }));
  }

  function removeItem(index: number): void {
    setConfig((current) => ({
      ...current,
      items: current.items.filter((_, i) => i !== index),
    }));
  }

  function addItem(): void {
    const label = newLabel.trim();
    if (!label || config.items.length >= maxItems) {
      return;
    }
    setConfig((current) => ({
      ...current,
      items: [
        ...current.items,
        {
          label,
          translation: newTranslation.trim() || null,
          icon: newIcon,
        },
      ],
    }));
    setNewLabel("");
    setNewTranslation("");
    setNewIcon("Check");
  }

  async function onSave(event: React.FormEvent) {
    event.preventDefault();
    setPending(true);
    setError(null);
    setFieldErrors([]);
    setNotice(null);
    try {
      const result = await updateTemplateFn({
        data: { id, name, config },
      });
      if (result.ok) {
        setName(result.data.name);
        setConfig(result.data.config);
        setNotice("Saved.");
      } else {
        setError(result.error.message);
        setFieldErrors(Object.values(result.error.fields ?? {}));
      }
    } catch (err) {
      setError(envelopeMessage(err, "Could not save the template."));
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={onSave} className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="font-[family-name:var(--font-display)] text-xl font-extrabold text-stone-900">
          Edit template
        </h1>
        <a
          href="/app/templates"
          className="inline-flex min-h-11 min-w-11 items-center justify-center text-sm font-medium text-ui-green underline-offset-2 hover:underline"
        >
          ← All templates
        </a>
      </div>

      {error && (
        <p
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800"
        >
          {error}
          {fieldErrors.length > 0 && <> {fieldErrors.join(" ")}</>}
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

      <div className="flex flex-wrap items-end gap-4">
        <div>
          <label
            htmlFor="template-name"
            className="block text-sm font-medium text-stone-800"
          >
            Name (1–80 characters)
          </label>
          <input
            id="template-name"
            type="text"
            value={name}
            maxLength={80}
            onChange={(event) => setName(event.target.value)}
            className="mt-1 w-full sm:w-72 rounded-lg border border-[--color-control-line] bg-white min-h-11 px-3 py-2 text-base focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ui-green"
            required
          />
        </div>
        <div>
          <label
            htmlFor="template-days"
            className="block text-sm font-medium text-stone-800"
          >
            Days per page
          </label>
          <select
            id="template-days"
            value={config.daysPerPage}
            onChange={(event) =>
              patchConfig({
                daysPerPage: Number(event.target.value) === 1 ? 1 : 2,
              })
            }
            className="mt-1 rounded-lg border border-[--color-control-line] bg-white min-h-11 px-3 py-2 text-base"
          >
            <option value={1}>1 day per page (up to 16 items)</option>
            <option value={2}>2 days per page (up to 7 items)</option>
          </select>
        </div>
        <div>
          <label
            htmlFor="template-main-language"
            className="block text-sm font-medium text-stone-800"
          >
            Main language
          </label>
          <select
            id="template-main-language"
            value={config.mainLanguage}
            onChange={(event) =>
              patchConfig({
                mainLanguage: event.target
                  .value as TemplateConfigV1["mainLanguage"],
              })
            }
            className="mt-1 rounded-lg border border-[--color-control-line] bg-white min-h-11 px-3 py-2 text-base"
          >
            {SHEET_LANGUAGES.map((language) => (
              <option key={language} value={language}>
                {language}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label
            htmlFor="template-sub-language"
            className="block text-sm font-medium text-stone-800"
          >
            Sub language
          </label>
          <select
            id="template-sub-language"
            value={config.subLanguage ?? ""}
            onChange={(event) =>
              patchConfig({
                subLanguage:
                  event.target.value === ""
                    ? null
                    : (event.target.value as TemplateConfigV1["subLanguage"]),
              })
            }
            className="mt-1 rounded-lg border border-[--color-control-line] bg-white min-h-11 px-3 py-2 text-base"
          >
            <option value="">None</option>
            {SHEET_LANGUAGES.map((language) => (
              <option key={language} value={language}>
                {language}
              </option>
            ))}
          </select>
        </div>
      </div>

      <section
        aria-labelledby="template-items-heading"
        className="flex flex-col gap-3"
      >
        <h2
          id="template-items-heading"
          className="text-lg font-extrabold text-stone-900"
        >
          Items ({config.items.length} of max {maxItems})
        </h2>
        <ul className="flex flex-col gap-2">
          {config.items.map((item, index) => (
            <li
              key={`${item.label}-${index}`}
              className="flex flex-wrap items-end gap-2 rounded-lg border border-[--color-line] bg-white px-3 py-2"
            >
              <div>
                <label
                  htmlFor={`item-label-${index}`}
                  className="block text-sm font-medium text-stone-800"
                >
                  Label (1–40)
                </label>
                <input
                  id={`item-label-${index}`}
                  type="text"
                  value={item.label}
                  maxLength={40}
                  onChange={(event) =>
                    updateItem(index, { label: event.target.value })
                  }
                  className="mt-1 w-full sm:w-44 rounded-lg border border-[--color-control-line] bg-white min-h-11 px-3 py-2 text-base"
                  required
                />
              </div>
              {config.subLanguage !== null && (
                <div>
                  <label
                    htmlFor={`item-translation-${index}`}
                    className="block text-sm font-medium text-stone-800"
                  >
                    {config.subLanguage} translation (optional)
                  </label>
                  <input
                    id={`item-translation-${index}`}
                    type="text"
                    value={item.translation ?? ""}
                    onChange={(event) =>
                      updateItem(index, {
                        translation: event.target.value.trim() || null,
                      })
                    }
                    className="mt-1 w-full sm:w-44 rounded-lg border border-[--color-control-line] bg-white min-h-11 px-3 py-2 text-base"
                  />
                </div>
              )}
              <div>
                <label
                  htmlFor={`item-icon-${index}`}
                  className="block text-sm font-medium text-stone-800"
                >
                  Icon
                </label>
                <select
                  id={`item-icon-${index}`}
                  value={item.icon}
                  onChange={(event) =>
                    updateItem(index, { icon: event.target.value as IconKey })
                  }
                  className="mt-1 rounded-lg border border-[--color-control-line] bg-white min-h-11 px-3 py-2 text-base"
                >
                  <option value={NO_ICON}>None (initials)</option>
                  {ICON_KEYS.map((icon) => (
                    <option key={icon} value={icon}>
                      {icon}
                    </option>
                  ))}
                </select>
              </div>
              <button
                type="button"
                onClick={() => removeItem(index)}
                className="rounded-lg border border-red-200 min-h-11 px-4 py-2 text-sm font-medium text-red-700 hover:bg-red-50"
              >
                Remove
              </button>
            </li>
          ))}
        </ul>

        {config.items.length < maxItems && (
          <div className="flex flex-wrap items-end gap-2 rounded-lg border border-dashed border-[--color-control-line] px-3 py-3">
            <div>
              <label
                htmlFor="new-item-label"
                className="block text-sm font-medium text-stone-800"
              >
                Add item — label
              </label>
              <input
                id="new-item-label"
                type="text"
                value={newLabel}
                maxLength={40}
                onChange={(event) => setNewLabel(event.target.value)}
                className="mt-1 w-full sm:w-44 rounded-lg border border-[--color-control-line] bg-white min-h-11 px-3 py-2 text-base"
              />
            </div>
            {config.subLanguage !== null && (
              <div>
                <label
                  htmlFor="new-item-translation"
                  className="block text-sm font-medium text-stone-800"
                >
                  {config.subLanguage} translation
                </label>
                <input
                  id="new-item-translation"
                  type="text"
                  value={newTranslation}
                  onChange={(event) => setNewTranslation(event.target.value)}
                  className="mt-1 w-full sm:w-44 rounded-lg border border-[--color-control-line] bg-white min-h-11 px-3 py-2 text-base"
                />
              </div>
            )}
            <div>
              <label
                htmlFor="new-item-icon"
                className="block text-sm font-medium text-stone-800"
              >
                Icon
              </label>
              <select
                id="new-item-icon"
                value={newIcon}
                onChange={(event) => setNewIcon(event.target.value as IconKey)}
                className="mt-1 rounded-lg border border-[--color-control-line] bg-white min-h-11 px-3 py-2 text-base"
              >
                <option value={NO_ICON}>None (initials)</option>
                {ICON_KEYS.map((icon) => (
                  <option key={icon} value={icon}>
                    {icon}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="button"
              onClick={addItem}
              disabled={!newLabel.trim()}
              className="rounded-lg border border-[--color-control-line] min-h-11 px-4 py-2 text-sm font-medium text-stone-700 hover:bg-stone-50 disabled:opacity-50"
            >
              Add item
            </button>
          </div>
        )}
        {config.items.length === 0 && (
          <p className="text-sm text-stone-600">Add at least one item.</p>
        )}
      </section>

      <div>
        <button
          type="submit"
          disabled={pending}
          className="rounded-lg bg-ui-green min-h-11 px-4 py-2 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-60"
        >
          Save template
        </button>
      </div>
    </form>
  );
}

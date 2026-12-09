/**
 * Sheet-configuration domain (issue #25; FR-04, FR-14; ARCH-002 canonical
 * module `src/domain/sheet-config`).
 *
 * Pure shared constants, types and the strict hand-written `TemplateConfigV1`
 * validator for the printable sheet configuration. Both the free `/` route
 * and the server care service import this module, so it imports NOTHING:
 * no server module, no node built-in (`TextEncoder` is a global in every
 * supported runtime).
 *
 * FR-04 boundary: only non-class constants and types live here. The Lucide
 * COMPONENT map, all sheet JSX and every class string stay in
 * `src/routes/index.tsx` (parity-guarded, ADR-001).
 *
 * Validation follows the tech-lead decisions D1–D4 for issue #25:
 * - exactly the v1 key set at the root and on every item (unknown keys and
 *   missing required keys are rejected — SPEC §Contracts);
 * - languages are the existing `/` list; `subLanguage` is `null` (the
 *   existing "None") or a member of that set; no main≠sub rule is invented;
 * - icon keys are the existing picker keys plus the `"None"` sentinel;
 * - 1–16 items, at most 7 when `daysPerPage` is 2; labels trimmed 1–40 and
 *   unique case-insensitively (`toLocaleLowerCase()` after trim);
 *   translation `null` or a non-empty trimmed string (no invented length
 *   rule — the serialized-size bound is the limit);
 * - the serialized config must be ≤ 16 KB (TR-12).
 */

/** The existing `/` language list (D2). */
export const SHEET_LANGUAGES = [
  "English",
  "中文",
  "Bahasa Melayu",
  "தமிழ்",
  "日本語",
  "한국어",
  "Español",
  "Français",
] as const;

export type SheetLanguage = (typeof SHEET_LANGUAGES)[number];

/** The existing "no icon / show initials" sentinel (the UI's "None"). */
export const NO_ICON = "None";

/** The existing icon-picker KEY set (D3). Components stay in index.tsx. */
export const ICON_KEYS = [
  "Check",
  "Heart",
  "Milk",
  "Package",
  "Baby",
  "Droplets",
  "Thermometer",
  "Moon",
  "Toilet",
  "Soup",
  "Syringe",
  "Pill",
  "Star",
  "BookOpen",
  "Bed",
  "Clock3",
] as const;

/** An icon key as stored in a config: a picker key or the sentinel. */
export type IconKey = (typeof ICON_KEYS)[number] | typeof NO_ICON;

/**
 * The existing `/` default label→icon resolution, keyed by the lowercased
 * item label (moved verbatim from `src/routes/index.tsx`).
 */
export const DEFAULT_ITEM_ICONS: Record<string, IconKey> = {
  diaper: "Baby",
  pee: "Droplets",
  formula: "Package",
  breastfeeding: "Milk",
  poop: "Toilet",
  temperature: "Thermometer",
  medicine: "Syringe",
  food: "Soup",
  sleep: "Moon",
};

/** SPEC §Contracts `TemplateConfigV1` (stored in `sheet_template.config`). */
export type TemplateItemV1 = {
  label: string;
  translation: string | null;
  icon: IconKey;
};

export type TemplateConfigV1 = {
  version: 1;
  mainLanguage: SheetLanguage;
  subLanguage: SheetLanguage | null;
  daysPerPage: 1 | 2;
  items: TemplateItemV1[];
};

/** The existing `/` default item set (D9), with their default icons. */
const DEFAULT_ITEM_LABELS = [
  "Diaper",
  "Formula",
  "Poop",
  "Breastfeeding",
  "Temperature",
] as const;

/**
 * The existing `/` default configuration (D9): two days per page,
 * English + 中文, the five default items with their default icons and no
 * per-item translations (the free page's default state). Consumers must
 * treat this as read-only; `validateTemplateConfig` always returns a fresh
 * object, so persisting defaults never aliases this constant.
 */
export const DEFAULT_TEMPLATE_CONFIG: TemplateConfigV1 = {
  version: 1,
  mainLanguage: "English",
  subLanguage: "中文",
  daysPerPage: 2,
  items: DEFAULT_ITEM_LABELS.map((label) => ({
    label,
    translation: null,
    /* v8 ignore next -- every default label has an icon (tests/unit/sheet-config.test.ts) */
    icon: DEFAULT_ITEM_ICONS[label.toLowerCase()] ?? NO_ICON,
  })),
};

/** TR-12: template config JSON ≤ 16 KB. */
export const MAX_CONFIG_BYTES = 16 * 1024;

/** D4 item rules: 1–16 items; at most 7 when two days share a page. */
export const MAX_ITEMS = 16;
export const MAX_ITEMS_TWO_DAYS = 7;

export const MIN_LABEL_LENGTH = 1;
export const MAX_LABEL_LENGTH = 40;

export type ConfigProblems = Record<string, string>;

export type ValidatedConfig =
  { config: TemplateConfigV1 } | { problems: ConfigProblems };

const ROOT_KEYS = [
  "version",
  "mainLanguage",
  "subLanguage",
  "daysPerPage",
  "items",
] as const;

const ITEM_KEYS = ["label", "translation", "icon"] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isKnownLanguage(value: unknown): value is SheetLanguage {
  return (
    typeof value === "string" &&
    (SHEET_LANGUAGES as readonly string[]).includes(value)
  );
}

function isKnownIconKey(value: unknown): value is IconKey {
  return (
    typeof value === "string" &&
    (value === NO_ICON || (ICON_KEYS as readonly string[]).includes(value))
  );
}

/**
 * Strictly validates one `TemplateConfigV1`. Returns a fresh, plain-JSON
 * `config` (trimmed strings, exact v1 key set — never the input object, so
 * validated values share no reference with untrusted input) or per-field
 * `problems` for the error envelope (D1: VALIDATION with per-field
 * messages).
 */
export function validateTemplateConfig(raw: unknown): ValidatedConfig {
  if (!isPlainObject(raw)) {
    return { problems: { config: "Template must be an object." } };
  }

  const problems: ConfigProblems = {};

  // Unknown root keys AND missing required keys (D1).
  for (const key of Object.keys(raw)) {
    if (!(ROOT_KEYS as readonly string[]).includes(key)) {
      problems[key] = "Unknown field.";
    }
  }
  for (const key of ROOT_KEYS) {
    if (!(key in raw)) {
      problems[key] = "This field is required.";
    }
  }

  if (raw.version !== 1) {
    problems.version = "Template version must be 1.";
  }
  if (!isKnownLanguage(raw.mainLanguage)) {
    problems.mainLanguage = "Choose a known language.";
  }
  if (raw.subLanguage !== null && !isKnownLanguage(raw.subLanguage)) {
    problems.subLanguage = "Choose a known language or none.";
  }
  if (raw.daysPerPage !== 1 && raw.daysPerPage !== 2) {
    problems.daysPerPage = "Days per page must be 1 or 2.";
  }

  const items = raw.items;
  if (!Array.isArray(items)) {
    problems.items = "Items must be a list.";
  } else {
    if (items.length < 1) {
      problems.items = "Add at least one item.";
    }
    if (items.length > MAX_ITEMS) {
      problems.items = `Use at most ${MAX_ITEMS} items.`;
    } else if (raw.daysPerPage === 2 && items.length > MAX_ITEMS_TWO_DAYS) {
      problems.items = `Use at most ${MAX_ITEMS_TWO_DAYS} items when two days share a page.`;
    }

    const seenLabels = new Set<string>();
    items.forEach((item, index) => {
      const field = `items.${index}`;
      if (!isPlainObject(item)) {
        problems[field] = "Each item must be an object.";
        return;
      }
      for (const key of Object.keys(item)) {
        if (!(ITEM_KEYS as readonly string[]).includes(key)) {
          problems[`${field}.${key}`] = "Unknown field.";
        }
      }
      for (const key of ITEM_KEYS) {
        if (!(key in item)) {
          problems[`${field}.${key}`] = "This field is required.";
        }
      }

      if (typeof item.label !== "string") {
        problems[`${field}.label`] = "Label must be text.";
      } else {
        const label = item.label.trim();
        if (label.length < MIN_LABEL_LENGTH) {
          problems[`${field}.label`] = "Label must be at least 1 character.";
        } else if (label.length > MAX_LABEL_LENGTH) {
          problems[`${field}.label`] =
            `Label must be at most ${MAX_LABEL_LENGTH} characters.`;
        } else {
          const fold = label.toLocaleLowerCase();
          if (seenLabels.has(fold)) {
            problems[`${field}.label`] =
              "Item labels must be unique (ignoring case).";
          } else {
            seenLabels.add(fold);
          }
        }
      }

      if (
        item.translation !== null &&
        (typeof item.translation !== "string" ||
          item.translation.trim().length < 1)
      ) {
        problems[`${field}.translation`] = "Translation must be text or empty.";
      }

      if (!isKnownIconKey(item.icon)) {
        problems[`${field}.icon`] = "Choose a known icon or none.";
      }
    });
  }

  if (Object.keys(problems).length > 0) {
    return { problems };
  }

  // Every check passed: assemble the canonical plain-JSON config. The
  // casts below are guarded by the validations above.
  const config: TemplateConfigV1 = {
    version: 1,
    mainLanguage: raw.mainLanguage as SheetLanguage,
    subLanguage:
      raw.subLanguage === null ? null : (raw.subLanguage as SheetLanguage),
    daysPerPage: raw.daysPerPage as 1 | 2,
    items: (items as unknown[]).map((item) => {
      const entry = item as Record<string, unknown>;
      return {
        label: (entry.label as string).trim(),
        translation:
          entry.translation === null
            ? null
            : (entry.translation as string).trim(),
        icon: entry.icon as IconKey,
      };
    }),
  };

  const bytes = new TextEncoder().encode(JSON.stringify(config)).length;
  if (bytes > MAX_CONFIG_BYTES) {
    return {
      problems: {
        config: `Template must be ${MAX_CONFIG_BYTES / 1024} KB or smaller.`,
      },
    };
  }

  return { config };
}

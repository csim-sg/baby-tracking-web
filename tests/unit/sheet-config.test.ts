// Unit tests for the sheet-configuration domain (issue #25; FR-14, TR-12;
// AC-2/AC-3). One test per invalid config class from the issue's AC-2
// list, plus the `snapshotTemplateConfig` contract (D7): invalid input
// rejected, deep plain-JSON copy that shares no reference, and v1-only
// keys. The validator is the same hand-written style as the auth
// validators — no schema library (D10).
import { describe, expect, it } from "vitest";

import {
  DEFAULT_ITEM_ICONS,
  DEFAULT_TEMPLATE_CONFIG,
  ICON_KEYS,
  MAX_CONFIG_BYTES,
  NO_ICON,
  SHEET_LANGUAGES,
  validateTemplateConfig,
} from "../../src/domain/sheet-config";
import { snapshotTemplateConfig } from "../../src/server/care/templates";

/** A minimal valid config to mutate per invalid class. */
function validConfig(
  overrides: Partial<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    version: 1,
    mainLanguage: "English",
    subLanguage: null,
    daysPerPage: 1,
    items: [{ label: "Diaper", translation: null, icon: "Baby" }],
    ...overrides,
  };
}

function item(
  overrides: Partial<Record<string, unknown>> = {},
): Record<string, unknown> {
  return { label: "Feed", translation: null, icon: "Milk", ...overrides };
}

describe("validateTemplateConfig — valid configs", () => {
  it("accepts the domain default set unchanged", () => {
    const result = validateTemplateConfig(DEFAULT_TEMPLATE_CONFIG);
    expect(result).toEqual({ config: DEFAULT_TEMPLATE_CONFIG });
  });

  it("trims labels and translations, and forbids empty translations", () => {
    const result = validateTemplateConfig(
      validConfig({
        subLanguage: "中文",
        items: [item({ label: "  Diaper  ", translation: "  换尿布  " })],
      }),
    );
    expect(result).toEqual({
      config: {
        version: 1,
        mainLanguage: "English",
        subLanguage: "中文",
        daysPerPage: 1,
        items: [{ label: "Diaper", translation: "换尿布", icon: "Milk" }],
      },
    });
  });

  it("accepts 16 items with one day per page and 7 with two", () => {
    const sixteen = Array.from({ length: 16 }, (_, i) =>
      item({ label: `Item ${i + 1}` }),
    );
    expect(
      validateTemplateConfig(validConfig({ daysPerPage: 1, items: sixteen })),
    ).toHaveProperty("config");
    const seven = sixteen.slice(0, 7);
    expect(
      validateTemplateConfig(validConfig({ daysPerPage: 2, items: seven })),
    ).toHaveProperty("config");
  });

  it("accepts the icon sentinel and every known icon key", () => {
    const icons: unknown[] = [NO_ICON, ...ICON_KEYS];
    for (const icon of icons) {
      expect(
        validateTemplateConfig(validConfig({ items: [item({ icon })] })),
      ).toHaveProperty("config");
    }
  });

  it("accepts subLanguage null and every known language", () => {
    for (const language of SHEET_LANGUAGES) {
      expect(
        validateTemplateConfig(
          validConfig({ mainLanguage: language, subLanguage: language }),
        ),
      ).toHaveProperty("config");
    }
    expect(validateTemplateConfig(validConfig())).toHaveProperty("config");
  });
});

describe("validateTemplateConfig — AC-2 invalid classes", () => {
  it("rejects duplicate labels that differ only by case", () => {
    const result = validateTemplateConfig(
      validConfig({
        items: [item({ label: "Diaper" }), item({ label: "  DIAPER  " })],
      }),
    );
    expect(result).toHaveProperty("problems");
    if ("problems" in result) {
      expect(result.problems["items.1.label"]).toMatch(/unique/i);
    }
  });

  it("rejects a non-text label and a label that is blank after trimming", () => {
    const result = validateTemplateConfig(
      validConfig({ items: [item({ label: 7 }), item({ label: "   " })] }),
    );
    expect(result).toHaveProperty("problems");
    if ("problems" in result) {
      expect(result.problems["items.0.label"]).toMatch(/text/i);
      expect(result.problems["items.1.label"]).toMatch(/at least 1/i);
    }
  });

  it("rejects an unknown root key", () => {
    const result = validateTemplateConfig(validConfig({ sneaky: true }));
    expect(result).toHaveProperty("problems");
    if ("problems" in result) {
      expect(result.problems.sneaky).toMatch(/unknown/i);
    }
  });

  it("rejects an unknown item key", () => {
    const result = validateTemplateConfig(
      validConfig({ items: [item({ dose: "5ml" })] }),
    );
    expect(result).toHaveProperty("problems");
    if ("problems" in result) {
      expect(result.problems["items.0.dose"]).toMatch(/unknown/i);
    }
  });

  it("rejects a missing required key at the root and on an item", () => {
    const missingRoot = validConfig();
    delete (missingRoot as Record<string, unknown>).daysPerPage;
    expect(validateTemplateConfig(missingRoot)).toHaveProperty("problems");
    const missingItem = validConfig({
      items: [{ label: "Diaper", icon: "Baby" }],
    });
    const result = validateTemplateConfig(missingItem);
    expect(result).toHaveProperty("problems");
    if ("problems" in result) {
      expect(result.problems["items.0.translation"]).toBeTruthy();
    }
  });

  it("rejects an unknown icon key", () => {
    const result = validateTemplateConfig(
      validConfig({ items: [item({ icon: "Rocket" })] }),
    );
    expect(result).toHaveProperty("problems");
    if ("problems" in result) {
      expect(result.problems["items.0.icon"]).toMatch(/icon/i);
    }
  });

  it("rejects an unknown language", () => {
    const main = validateTemplateConfig(
      validConfig({ mainLanguage: "Klingon" }),
    );
    expect(main).toHaveProperty("problems");
    if ("problems" in main) {
      expect(main.problems.mainLanguage).toBeTruthy();
    }
    const sub = validateTemplateConfig(validConfig({ subLanguage: "Elvish" }));
    expect(sub).toHaveProperty("problems");
    if ("problems" in sub) {
      expect(sub.problems.subLanguage).toBeTruthy();
    }
  });

  it("rejects a label over 40 characters (after trimming)", () => {
    const result = validateTemplateConfig(
      validConfig({ items: [item({ label: "x".repeat(41) })] }),
    );
    expect(result).toHaveProperty("problems");
    if ("problems" in result) {
      expect(result.problems["items.0.label"]).toMatch(/40/);
    }
    expect(
      validateTemplateConfig(
        validConfig({ items: [item({ label: `  ${"x".repeat(40)}  ` })] }),
      ),
    ).toHaveProperty("config");
  });

  it("rejects an empty item list", () => {
    const result = validateTemplateConfig(validConfig({ items: [] }));
    expect(result).toHaveProperty("problems");
    if ("problems" in result) {
      expect(result.problems.items).toMatch(/at least one/i);
    }
  });

  it("rejects more than 16 items", () => {
    const seventeen = Array.from({ length: 17 }, (_, i) =>
      item({ label: `Item ${i + 1}` }),
    );
    const result = validateTemplateConfig(
      validConfig({ daysPerPage: 1, items: seventeen }),
    );
    expect(result).toHaveProperty("problems");
    if ("problems" in result) {
      expect(result.problems.items).toMatch(/16/);
    }
  });

  it("rejects more than 7 items with daysPerPage 2", () => {
    const eight = Array.from({ length: 8 }, (_, i) =>
      item({ label: `Item ${i + 1}` }),
    );
    const result = validateTemplateConfig(
      validConfig({ daysPerPage: 2, items: eight }),
    );
    expect(result).toHaveProperty("problems");
    if ("problems" in result) {
      expect(result.problems.items).toMatch(/7/);
    }
  });

  it("rejects a config over 16 KB", () => {
    // Labels are bounded at 40, so the size bound bites through the
    // unbounded (but non-empty) translation strings (D4).
    const result = validateTemplateConfig(
      validConfig({
        items: [item({ translation: "x".repeat(MAX_CONFIG_BYTES) })],
      }),
    );
    expect(result).toHaveProperty("problems");
    if ("problems" in result) {
      expect(result.problems.config).toMatch(/16 KB/i);
    }
  });

  it("rejects version !== 1", () => {
    for (const version of [2, 0, "1", null]) {
      const result = validateTemplateConfig(validConfig({ version }));
      expect(result).toHaveProperty("problems");
      if ("problems" in result) {
        expect(result.problems.version).toMatch(/1/);
      }
    }
  });

  it("rejects daysPerPage outside {1, 2}", () => {
    for (const daysPerPage of [0, 3, "2", null]) {
      const result = validateTemplateConfig(validConfig({ daysPerPage }));
      expect(result).toHaveProperty("problems");
      if ("problems" in result) {
        expect(result.problems.daysPerPage).toMatch(/1 or 2/);
      }
    }
  });

  it("rejects non-object configs and non-object items", () => {
    for (const raw of [null, "config", 42, [validConfig()]]) {
      expect(validateTemplateConfig(raw)).toHaveProperty("problems");
    }
    expect(
      validateTemplateConfig(validConfig({ items: ["Diaper"] })),
    ).toHaveProperty("problems");
  });
});

describe("snapshotTemplateConfig — D7 snapshot contract", () => {
  it("rejects invalid input with per-field problems", () => {
    const result = snapshotTemplateConfig({ version: 2 });
    expect(result).toHaveProperty("problems");
  });

  it("returns a distinct object that shares no reference with the input", () => {
    const raw = {
      version: 1,
      mainLanguage: "English",
      subLanguage: null,
      daysPerPage: 1,
      items: [{ label: "Diaper", translation: null, icon: "Baby" }],
    };
    const result = snapshotTemplateConfig(raw);
    expect(result).toHaveProperty("snapshot");
    if ("snapshot" in result) {
      expect(result.snapshot.config).not.toBe(raw);
      expect(result.snapshot.config.items).not.toBe(raw.items);
      expect(result.snapshot.config.items[0]).not.toBe(raw.items[0]);
      expect(result.snapshot.configVersion).toBe(1);
      // Values identical to the validated input.
      expect(result.snapshot.config).toEqual(raw);
    }
  });

  it("mutating the snapshot does not affect the input and vice versa", () => {
    const raw = {
      version: 1,
      mainLanguage: "English",
      subLanguage: null,
      daysPerPage: 2,
      items: [
        { label: "Diaper", translation: null, icon: "Baby" },
        { label: "Formula", translation: "奶粉", icon: "Package" },
      ],
    };
    const result = snapshotTemplateConfig(raw);
    expect(result).toHaveProperty("snapshot");
    if (!("snapshot" in result)) throw new Error("expected snapshot");
    const snapshot = result.snapshot;

    // Mutate the snapshot; input unchanged.
    snapshot.config.items[0]!.label = "MUTATED";
    snapshot.config.mainLanguage = "中文";
    expect(raw.items[0]).toEqual({
      label: "Diaper",
      translation: null,
      icon: "Baby",
    });
    expect(raw.mainLanguage).toBe("English");

    // Mutate the input; snapshot unchanged.
    (raw.items[1] as Record<string, unknown>).label = "CHANGED";
    raw.items.push({ label: "Extra", translation: null, icon: "Moon" });
    expect(snapshot.config.items[1]).toEqual({
      label: "Formula",
      translation: "奶粉",
      icon: "Package",
    });
    expect(snapshot.config.items).toHaveLength(2);
  });

  it("contains only the v1 keys (root and items)", () => {
    const result = snapshotTemplateConfig(DEFAULT_TEMPLATE_CONFIG);
    expect(result).toHaveProperty("snapshot");
    if ("snapshot" in result) {
      expect(Object.keys(result.snapshot.config).sort()).toEqual([
        "daysPerPage",
        "items",
        "mainLanguage",
        "subLanguage",
        "version",
      ]);
      for (const entry of result.snapshot.config.items) {
        expect(Object.keys(entry).sort()).toEqual([
          "icon",
          "label",
          "translation",
        ]);
      }
    }
  });

  it("matches the default item/icon resolution of `/`", () => {
    expect(DEFAULT_TEMPLATE_CONFIG.items.map((entry) => entry.label)).toEqual([
      "Diaper",
      "Formula",
      "Poop",
      "Breastfeeding",
      "Temperature",
    ]);
    expect(DEFAULT_TEMPLATE_CONFIG.items.map((entry) => entry.icon)).toEqual([
      DEFAULT_ITEM_ICONS.diaper,
      DEFAULT_ITEM_ICONS.formula,
      DEFAULT_ITEM_ICONS.poop,
      DEFAULT_ITEM_ICONS.breastfeeding,
      DEFAULT_ITEM_ICONS.temperature,
    ]);
    expect(DEFAULT_TEMPLATE_CONFIG.items.map((entry) => entry.icon)).not.toContain(NO_ICON);
    expect(DEFAULT_TEMPLATE_CONFIG.daysPerPage).toBe(2);
    expect(DEFAULT_TEMPLATE_CONFIG.mainLanguage).toBe("English");
    expect(DEFAULT_TEMPLATE_CONFIG.subLanguage).toBe("中文");
  });
});

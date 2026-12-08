// Runtime image asset guardrail (issue #37; FR-09/FR-41/FR-42): the operator
// commands run from the runtime image under --experimental-strip-types, which
// loads their relative `.ts` imports from the source tree at run time. The
// runtime stage copies those files one by one, so a new import that is not
// copied only fails inside the container. This test resolves each command's
// relative import graph and checks the runtime stage copies every file.
import { describe, expect, it } from "vitest";

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

const OPERATOR_COMMANDS = [
  "scripts/migrate.mjs",
  "scripts/reset-password.mjs",
  "scripts/purge-locked-accounts.mjs",
] as const;

function runtimeStageCopySources(dockerfile: string): string[] {
  const runtimeStage = dockerfile.split(/^FROM .* AS runtime$/m)[1];
  if (runtimeStage === undefined) {
    throw new Error("Dockerfile has no runtime stage");
  }
  const sources: string[] = [];
  for (const match of runtimeStage.matchAll(
    /^COPY --from=build(?: --chown=\S+)? \/app\/(\S+) \S+$/gm,
  )) {
    sources.push(normalize(match[1] as string));
  }
  return sources;
}

/** Relative runtime imports; type-only imports are erased before loading. */
function relativeRuntimeImports(source: string): string[] {
  const specifiers: string[] = [];
  const pattern = /^\s*import\s+(type\s+)?(?:[^"';]*?\s+from\s+)?["'](\.{1,2}\/[^"']+)["']/gm;
  for (const match of source.matchAll(pattern)) {
    if (match[1] === undefined) {
      specifiers.push(match[2] as string);
    }
  }
  return specifiers;
}

function importGraph(entry: string): string[] {
  const seen = new Set<string>();
  const pending = [normalize(entry)];
  while (pending.length > 0) {
    const file = pending.pop() as string;
    if (seen.has(file)) {
      continue;
    }
    seen.add(file);
    for (const specifier of relativeRuntimeImports(readFileSync(file, "utf8"))) {
      pending.push(normalize(join(dirname(file), specifier)));
    }
  }
  return [...seen];
}

function isCopied(file: string, sources: readonly string[]): boolean {
  return sources.some(
    (source) => file === source || file.startsWith(`${source}/`),
  );
}

describe("runtime image carries the operator commands (issue #37)", () => {
  const sources = runtimeStageCopySources(readFileSync("Dockerfile", "utf8"));

  for (const command of OPERATOR_COMMANDS) {
    it(`${command} and every relative module it loads are copied`, () => {
      const graph = importGraph(command);
      for (const file of graph) {
        expect(existsSync(file), `${file} exists`).toBe(true);
      }
      expect(graph.filter((file) => !isCopied(file, sources))).toEqual([]);
    });
  }

  it("the committed SQL migrations are copied", () => {
    expect(isCopied("src/server/db/migrations/0001_initial_schema.sql", sources)).toBe(
      true,
    );
  });

  it("the shipped notices directory is copied", () => {
    expect(sources).toContain("licenses");
  });

  it("LICENSE, NOTICE, and THIRD-PARTY-LICENSES.md exist for the licenses copy", () => {
    // Dockerfile copies each of these into /app/licenses when present (#37 R1;
    // #41 OD-08). Absence here would silently ship an empty notices set.
    for (const notice of [
      "LICENSE",
      "NOTICE",
      "THIRD-PARTY-LICENSES.md",
    ] as const) {
      expect(existsSync(notice), `${notice} exists at repo root`).toBe(true);
    }
    const dockerfile = readFileSync("Dockerfile", "utf8");
    expect(dockerfile).toMatch(
      /for notice in LICENSE NOTICE THIRD-PARTY-LICENSES\.md/,
    );
  });
});

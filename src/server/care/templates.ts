/**
 * Owner-scoped sheet-template service (issue #25; FR-13–FR-16, FR-22;
 * AC-04/AC-05; ARCH-002 canonical model `sheet_template`, care service
 * `src/server/care`).
 *
 * Plain server-side functions over the #23 schema via Drizzle, mirroring
 * `children.ts`. The OWNER always comes from the session (never from
 * input); every query filters by `user_id`; a foreign id is
 * indistinguishable from a missing one — NOT_FOUND (FR-22; the SPEC error
 * envelope never returns a distinguishable forbidden response).
 *
 * Rules enforced here:
 * - name trimmed 1–80 characters (FR-13);
 * - maximum 50 templates per account (FR-13) — the count and the insert
 *   run in ONE transaction serialized by a per-owner advisory lock (the
 *   #24 10-child-cap mechanism), so concurrent creates cannot race the cap;
 * - template config is UNTRUSTED JSON (SPEC §Data Model): validated with
 *   the strict domain validator on every write AND re-validated on every
 *   read before it leaves the server (D6). A stored row that fails
 *   re-validation returns a generic INTERNAL — never unvalidated JSON and
 *   never a silent row omission;
 * - writes are transactional per request (TR-08); `update` bumps
 *   `updated_at`; `delete` never rewrites history — the #23
 *   `on delete set null (template_id)` FK preserves log snapshots once
 *   #26 lands;
 * - `snapshotTemplateConfig` is the D7 contract for #26: a validated deep
 *   plain-JSON copy plus `configVersion` sharing no reference with its
 *   input, so later template edits/deletes cannot mutate a taken snapshot.
 *
 * This module imports no Stripe, no billing, and no deployment mode
 * (ARCH-002 care-service boundary).
 */

import { and, desc, eq, sql } from "drizzle-orm";
import {
  DEFAULT_TEMPLATE_CONFIG,
  validateTemplateConfig,
  type ConfigProblems,
  type TemplateConfigV1,
} from "../../domain/sheet-config";
import { getDb } from "../db/client";
import { sheetTemplates } from "../db/schema";
import {
  internalError,
  limitError,
  notFoundError,
  validationError,
  type Envelope,
} from "../envelope";

/** FR-13: maximum 50 templates per account. */
export const MAX_TEMPLATES = 50;

/** The only config version this slice reads or writes. */
export const CONFIG_VERSION = 1;

export type TemplateListItem = {
  id: string;
  name: string;
  itemCount: number;
  updatedAt: string;
};

export type TemplateView = {
  id: string;
  name: string;
  config: TemplateConfigV1;
  configVersion: number;
  createdAt: string;
  updatedAt: string;
};

/** D7 snapshot: the validated config copy plus its config version. */
export type TemplateSnapshot = {
  config: TemplateConfigV1;
  configVersion: typeof CONFIG_VERSION;
};

/** Name rule (FR-13): 1–80 characters after trimming. */
export function validateTemplateName(
  raw: unknown,
): { name: string } | { problem: string } {
  if (typeof raw !== "string") {
    return { problem: "Name is required." };
  }
  const name = raw.trim();
  if (name.length < 1) {
    return { problem: "Name must be at least 1 character." };
  }
  if (name.length > 80) {
    return { problem: "Name must be at most 80 characters." };
  }
  return { name };
}

/**
 * D7 snapshot contract for #26: validates the untrusted input and returns
 * a DEEP PLAIN-JSON copy of the validated config plus `configVersion`.
 * The copy shares no reference with the input (and never with a stored
 * `jsonb` value), so later template edits or deletion cannot mutate a
 * snapshot already taken into a day log (FR-15).
 */
export function snapshotTemplateConfig(
  raw: unknown,
): { snapshot: TemplateSnapshot } | { problems: ConfigProblems } {
  const validated = validateTemplateConfig(raw);
  if ("problems" in validated) {
    return validated;
  }
  // Validated configs contain only strings, nulls, numbers, arrays and
  // plain objects, so the JSON round trip is lossless and produces a fully
  // disjoint object tree.
  const copy = JSON.parse(JSON.stringify(validated.config)) as TemplateConfigV1;
  return { snapshot: { config: copy, configVersion: CONFIG_VERSION } };
}

type TemplateRow = typeof sheetTemplates.$inferSelect;

function toView(row: TemplateRow, config: TemplateConfigV1): TemplateView {
  return {
    id: row.id,
    name: row.name,
    config,
    configVersion: row.configVersion,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Revalidates one stored (untrusted) config. Returns null when the row is
 * corrupt — the caller must surface a generic INTERNAL (D6), never the
 * stored JSON.
 */
function revalidateStoredConfig(row: TemplateRow): TemplateConfigV1 | null {
  const validated = validateTemplateConfig(row.config);
  return "config" in validated ? validated.config : null;
}

/** `templates.list`: name, item count and updated_at, newest edit first. */
export async function listTemplates(
  ownerId: string,
): Promise<Envelope<TemplateListItem[]>> {
  const rows = await getDb()
    .select()
    .from(sheetTemplates)
    .where(eq(sheetTemplates.userId, ownerId))
    .orderBy(desc(sheetTemplates.updatedAt), desc(sheetTemplates.id))
    .limit(MAX_TEMPLATES);
  const items: TemplateListItem[] = [];
  for (const row of rows) {
    const config = revalidateStoredConfig(row);
    if (!config) {
      return internalError();
    }
    items.push({
      id: row.id,
      name: row.name,
      itemCount: config.items.length,
      updatedAt: row.updatedAt.toISOString(),
    });
  }
  return { ok: true, data: items };
}

/** `templates.get`: one OWNED, re-validated template; foreign id → 404. */
export async function getTemplate(
  ownerId: string,
  templateId: string,
): Promise<Envelope<TemplateView>> {
  const rows = await getDb()
    .select()
    .from(sheetTemplates)
    .where(
      and(
        eq(sheetTemplates.id, templateId),
        eq(sheetTemplates.userId, ownerId),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (!row) {
    return notFoundError();
  }
  const config = revalidateStoredConfig(row);
  if (!config) {
    return internalError();
  }
  return { ok: true, data: toView(row, config) };
}

/**
 * `templates.create` (write): name 1–80, optional config defaulting to the
 * domain default set (D8/D9). LIMIT at 50 (FR-13) — count + insert in one
 * advisory-locked transaction (TR-08).
 */
export async function createTemplate(
  ownerId: string,
  rawName: unknown,
  rawConfig?: unknown,
): Promise<Envelope<TemplateView>> {
  const validatedName = validateTemplateName(rawName);
  if ("problem" in validatedName) {
    return validationError({ name: validatedName.problem });
  }
  // JSON cannot express `undefined`; an explicit null means "not
  // provided" too — both select the domain default set.
  const provided = rawConfig !== undefined && rawConfig !== null;
  const validatedConfig = validateTemplateConfig(
    provided ? rawConfig : DEFAULT_TEMPLATE_CONFIG,
  );
  if ("problems" in validatedConfig) {
    return validationError(validatedConfig.problems);
  }
  const config = validatedConfig.config;
  const db = getDb();
  return db.transaction(async (tx) => {
    // Serialize the count+insert per owner so two concurrent creates
    // cannot both pass the cap (PostgreSQL advisory lock, released with
    // the transaction — same mechanism as the #24 child cap).
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended('toddlebook:template_limit:' || ${ownerId}, 42))`,
    );
    const counted = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(sheetTemplates)
      .where(eq(sheetTemplates.userId, ownerId));
    if ((counted[0]?.total ?? 0) >= MAX_TEMPLATES) {
      return limitError(`You can keep up to ${MAX_TEMPLATES} templates.`);
    }
    const inserted = await tx
      .insert(sheetTemplates)
      .values({
        userId: ownerId,
        name: validatedName.name,
        config,
        configVersion: CONFIG_VERSION,
      })
      .returning();
    const row = inserted[0];
    if (!row) {
      return internalError();
    }
    return { ok: true as const, data: toView(row, config) };
  });
}

/**
 * `templates.update` (write): owned id, optional new name and/or new
 * validated config; bumps `updated_at` (D8). A foreign/unknown id is 404
 * (`unique (id, user_id)` is the database-level second barrier).
 */
export async function updateTemplate(
  ownerId: string,
  templateId: string,
  rawName?: unknown,
  rawConfig?: unknown,
): Promise<Envelope<TemplateView>> {
  const hasName = rawName !== undefined && rawName !== null;
  const hasConfig = rawConfig !== undefined && rawConfig !== null;
  if (!hasName && !hasConfig) {
    return validationError({
      config: "Provide a new name or template changes to save.",
    });
  }
  let name: string | undefined;
  if (hasName) {
    const validatedName = validateTemplateName(rawName);
    if ("problem" in validatedName) {
      return validationError({ name: validatedName.problem });
    }
    name = validatedName.name;
  }
  let config: TemplateConfigV1 | undefined;
  if (hasConfig) {
    const validatedConfig = validateTemplateConfig(rawConfig);
    if ("problems" in validatedConfig) {
      return validationError(validatedConfig.problems);
    }
    config = validatedConfig.config;
  }
  const patch: Partial<typeof sheetTemplates.$inferInsert> = {
    updatedAt: new Date(),
  };
  if (name !== undefined) {
    patch.name = name;
  }
  if (config !== undefined) {
    patch.config = config;
  }
  const updated = await getDb()
    .update(sheetTemplates)
    .set(patch)
    .where(
      and(
        eq(sheetTemplates.id, templateId),
        eq(sheetTemplates.userId, ownerId),
      ),
    )
    .returning();
  const row = updated[0];
  if (!row) {
    return notFoundError();
  }
  // D6: revalidate what is actually stored (covers the jsonb round trip).
  const stored = revalidateStoredConfig(row);
  if (!stored) {
    return internalError();
  }
  return { ok: true, data: toView(row, stored) };
}

/**
 * `templates.delete` (delete): removes the OWNED template. History is
 * untouched: existing logs keep their snapshots and only the provenance
 * column is nulled by the database (FR-15; #26 acceptance).
 */
export async function deleteTemplate(
  ownerId: string,
  templateId: string,
): Promise<Envelope<{ deleted: true }>> {
  const deleted = await getDb()
    .delete(sheetTemplates)
    .where(
      and(
        eq(sheetTemplates.id, templateId),
        eq(sheetTemplates.userId, ownerId),
      ),
    )
    .returning({ id: sheetTemplates.id });
  if (deleted.length === 0) {
    return notFoundError();
  }
  return { ok: true, data: { deleted: true } };
}

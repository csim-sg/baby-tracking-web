/**
 * Sheet-template server functions (issue #25; SPEC §Server operations
 * `templates.*`; FR-22 owner scoping; AC-04).
 *
 * Composition order (ARCH-002): readiness gate → session → owner → care
 * service with `ownerId`. The owner is ALWAYS the session's user id — a
 * template id never selects the owner, and a malformed or foreign id reads
 * exactly like a missing one (NOT_FOUND). Reads run
 * `throwUnlessSurfaceReady("app")`; mutations run `guardMutation("app")`
 * (readiness → same-origin → 64 KB body bound) before anything else,
 * mirroring `children-fns.ts`.
 */

import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { guardMutation, throwUnlessSurfaceReady } from "../auth/guard";
import { requireCareAccess } from "../billing/entitlement";
import { getAuthInstance } from "../auth/instance";
import {
  createTemplate,
  deleteTemplate,
  getTemplate,
  listTemplates,
  updateTemplate,
  type TemplateListItem,
  type TemplateView,
} from "./templates";
import {
  notFoundError,
  unauthenticatedError,
  type Envelope,
} from "../envelope";

async function currentUserId(): Promise<string | null> {
  const headers = new Headers(getRequest()?.headers ?? new Headers());
  try {
    const session = await getAuthInstance().api.getSession({ headers });
    return session?.user.id ?? null;
  } catch {
    return null;
  }
}

/**
 * A well-formed template id: the canonical 8-4-4-4-12 hex UUID shape that
 * PostgreSQL's `uuid` type accepts. Anything else — including a 36-character
 * hex string without separators, which the previous length/charset check
 * admitted — reads as missing (NOT_FOUND) instead of reaching the uuid
 * column comparison, where PostgreSQL would throw.
 */
export function isTemplateId(raw: unknown): raw is string {
  return (
    typeof raw === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)
  );
}

/** `templates.list` (read): the owner's templates, newest edit first. */
export const listTemplatesFn = createServerFn({ method: "GET" }).handler(
  async (): Promise<Envelope<TemplateListItem[]>> => {
    await throwUnlessSurfaceReady("app");
    const userId = await currentUserId();
    if (!userId) {
      return unauthenticatedError();
    }
    const denial = await requireCareAccess(userId);
    if (denial) {
      return denial;
    }
    return listTemplates(userId);
  },
);

/** `templates.get` (read): one OWNED, re-validated template. */
export const getTemplateFn = createServerFn({ method: "GET" })
  .validator((d: unknown) => d as { id?: string })
  .handler(async ({ data }): Promise<Envelope<TemplateView>> => {
    await throwUnlessSurfaceReady("app");
    const userId = await currentUserId();
    if (!userId) {
      return unauthenticatedError();
    }
    const denial = await requireCareAccess(userId);
    if (denial) {
      return denial;
    }
    if (!isTemplateId(data.id)) {
      return notFoundError();
    }
    return getTemplate(userId, data.id);
  });

/** `templates.create` (write): name 1–80; config defaults to the defaults. */
export const createTemplateFn = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { name?: string; config?: unknown })
  .handler(async ({ data }): Promise<Envelope<TemplateView>> => {
    await guardMutation("app");
    const userId = await currentUserId();
    if (!userId) {
      return unauthenticatedError();
    }
    const denial = await requireCareAccess(userId);
    if (denial) {
      return denial;
    }
    return createTemplate(userId, data.name, data.config);
  });

/** `templates.update` (write): owned id, optional new name and/or config. */
export const updateTemplateFn = createServerFn({ method: "POST" })
  .validator(
    (d: unknown) => d as { id?: string; name?: string; config?: unknown },
  )
  .handler(async ({ data }): Promise<Envelope<TemplateView>> => {
    await guardMutation("app");
    const userId = await currentUserId();
    if (!userId) {
      return unauthenticatedError();
    }
    const denial = await requireCareAccess(userId);
    if (denial) {
      return denial;
    }
    if (!isTemplateId(data.id)) {
      return notFoundError();
    }
    return updateTemplate(userId, data.id, data.name, data.config);
  });

/** `templates.delete` (delete): owned id; logs keep their snapshots. */
export const deleteTemplateFn = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { id?: string })
  .handler(async ({ data }): Promise<Envelope<{ deleted: true }>> => {
    await guardMutation("app");
    const userId = await currentUserId();
    if (!userId) {
      return unauthenticatedError();
    }
    const denial = await requireCareAccess(userId);
    if (denial) {
      return denial;
    }
    if (!isTemplateId(data.id)) {
      return notFoundError();
    }
    return deleteTemplate(userId, data.id);
  });

/**
 * Child-profile server functions (issue #24; SPEC §Server operations
 * `children.*`; FR-22 owner scoping; AC-04).
 *
 * Composition order (ARCH-002; #29): readiness gate → session →
 * ENTITLEMENT → care service with `ownerId`. The owner is ALWAYS the
 * session's user id — child ids never select the owner. Mutations run
 * `guardMutation("app")` (readiness → same-origin → body bound) before
 * anything else. Entitlement (issue #29; FR-27/FR-33): `billing_only`
 * (never subscribed) and `locked` (access ended) accounts receive the
 * SPEC envelope error and NO care data — on reads and writes alike; the
 * composition stays at this boundary (the care service imports no
 * Stripe, subscription state or mode).
 *
 * Delete requires an explicit confirmation input: the caller must retype
 * the profile's exact nickname (FR-36 "MUST warn … and MUST require
 * explicit confirmation"; the UI warns that logs and entries will be
 * deleted and the server rejects a non-matching confirmation).
 *
 * Issue #34 (the two #25/#26 carry-forwards recorded on that issue):
 * - a child id is gated by the CANONICAL 8-4-4-4-12 hex UUID shape (the
 *   same guard logs/entries/templates use — `isUuidShape`, which #31 also
 *   adopted for this module). The previous loose 36-character check
 *   admitted a hyphen-less hex string, which reached PostgreSQL's `uuid`
 *   comparison, threw, and sent the raw database error (statement text and
 *   bound parameters) to the client;
 * - every payload is gated by the shared `payloadRejection` BEFORE any
 *   property access (a null/array/primitive/absent/unknown-key payload
 *   from a direct RPC call answers VALIDATION, never a TypeError) — one
 *   gate for `children.delete` too, where #31 had a hand-rolled copy;
 * - every handler runs inside `withErrorBoundary`.
 */

import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import {
  isRecordPayload,
  isUuidShape,
  payloadRejection,
} from "../../domain/care-values";
import {
  guardMutation,
  throwUnlessSurfaceReady,
  withErrorBoundary,
} from "../auth/guard";
import { getAuthInstance } from "../auth/instance";
import { requireCareAccess } from "../billing/entitlement";
import {
  createChild,
  deleteChildConfirmed,
  listChildren,
  updateChild,
  type ChildProfileView,
} from "./children";
import {
  notFoundError,
  unauthenticatedError,
  validationError,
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

/** `children.list` (read): the owner's profiles. */
export const listChildrenFn = createServerFn({ method: "GET" }).handler(
  withErrorBoundary(async (): Promise<Envelope<ChildProfileView[]>> => {
    await throwUnlessSurfaceReady("app");
    const userId = await currentUserId();
    if (!userId) {
      return unauthenticatedError();
    }
    const denial = await requireCareAccess(userId);
    if (denial) {
      return denial;
    }
    return { ok: true, data: await listChildren(userId) };
  }),
);

/** `children.create` (write): nickname 1–40; cap 10. */
export const createChildFn = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { nickname?: string })
  .handler(
    withErrorBoundary(async ({ data }): Promise<Envelope<ChildProfileView>> => {
      await guardMutation("app");
      const userId = await currentUserId();
      if (!userId) {
        return unauthenticatedError();
      }
      const denial = await requireCareAccess(userId);
      if (denial) {
        return denial;
      }
      const rejection = payloadRejection(data, ["nickname"]);
      if (rejection) {
        return validationError({ [rejection.field]: rejection.problem });
      }
      return createChild(userId, data.nickname);
    }),
  );

/** `children.update` (write): owned id + nickname; foreign id → 404. */
export const updateChildFn = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { id?: string; nickname?: string })
  .handler(
    withErrorBoundary(async ({ data }): Promise<Envelope<ChildProfileView>> => {
      await guardMutation("app");
      const userId = await currentUserId();
      if (!userId) {
        return unauthenticatedError();
      }
      const denial = await requireCareAccess(userId);
      if (denial) {
        return denial;
      }
      const rejection = payloadRejection(data, ["id", "nickname"]);
      if (rejection) {
        return validationError({ [rejection.field]: rejection.problem });
      }
      // A well-formed id is the canonical UUID shape; anything else reads
      // as missing (NOT_FOUND) and never reaches the uuid column.
      if (!isUuidShape(data.id)) {
        return notFoundError();
      }
      return updateChild(userId, data.id, data.nickname);
    }),
  );

/**
 * `children.delete` (delete): owned id + explicit confirmation (the exact
 * nickname); rejects unknown fields; foreign id → 404 even when a matching
 * nickname is supplied. The confirmation and the cascade run in ONE
 * transaction (#31's `deleteChildConfirmed`).
 */
export const deleteChildFn = createServerFn({ method: "POST" })
  // #31 kept the payload `unknown` here on purpose: a typed cast would
  // promise a shape the wire never checks. The shared gate below is what
  // makes the record safe to read.
  .validator((d: unknown) => d)
  .handler(
    withErrorBoundary(
      async ({ data }): Promise<Envelope<{ deleted: true }>> => {
        await guardMutation("app");
        const userId = await currentUserId();
        if (!userId) {
          return unauthenticatedError();
        }
        const denial = await requireCareAccess(userId);
        if (denial) {
          return denial;
        }
        // One gate for both of #31's checks, in its order: a non-record
        // payload, then the first unknown key.
        const rejection = payloadRejection(data, ["id", "confirm"]);
        if (rejection) {
          return validationError({ [rejection.field]: rejection.problem });
        }
        if (!isRecordPayload(data) || !isUuidShape(data.id)) {
          return notFoundError();
        }
        return deleteChildConfirmed(userId, data.id, data.confirm);
      },
    ),
  );

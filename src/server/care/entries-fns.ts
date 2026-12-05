/**
 * Care-entry server functions (issue #26; SPEC §Server operations
 * `entries.*`; FR-18/FR-19/FR-22; D6, D9, D11, D13, D14, D15).
 *
 * Composition order (mirrors `logs-fns.ts` and the auth functions'
 * validate-then-limit precedent): readiness/origin/body guard → session →
 * input validation (payload record shape + unknown keys, id shapes, field
 * rules) → `entry-write` rate limit → care service. Malformed requests
 * are rejected BEFORE the limiter so a typo never consumes a family's
 * budget; well-formed writes always pass the limiter (fail-closed) before
 * touching data. `payloadRejection` gates property access, so a null/
 * array/primitive direct RPC payload returns VALIDATION instead of
 * throwing (D14; TR-12).
 *
 * D13 (ADR-002 §1 control 2; SPEC §Security): entry writes have an
 * independent limit through the existing PostgreSQL-backed limiter — one
 * `entry-write` policy, per-IP + per-identifier, no new table, no new
 * dependency. No policy is invented for log or template writes.
 *
 * Issue #34: every handler runs inside `withErrorBoundary` — an unexpected
 * exception (a database failure) answers the typed INTERNAL /
 * DEPENDENCY_UNAVAILABLE envelope, never the raw error.
 */

import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import {
  isUuidShape,
  payloadRejection,
  validateEntryNote,
  validateEntryValue,
  validateOccurredTime,
} from "../../domain/care-values";
import {
  enforceRateLimits,
  guardMutation,
  withErrorBoundary,
} from "../auth/guard";
import { requireCareAccess } from "../billing/entitlement";
import { getAuthInstance } from "../auth/instance";
import {
  notFoundError,
  unauthenticatedError,
  validationError,
  type Envelope,
} from "../envelope";
import { createEntry, deleteEntry, updateEntry } from "./entries";
import type { EntryView } from "./logs";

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
 * `entries.create` (write): idempotent by the client-generated UUID
 * (`clientKey`). A retry with the same key and matching content returns
 * the existing entry (FR-19); different content conflicts (409); the
 * 300-per-log cap is a LIMIT 422.
 */
export const createEntryFn = createServerFn({ method: "POST" })
  .validator(
    (d: unknown) =>
      d as {
        dayLogId?: string;
        itemIndex?: number;
        occurredTime?: string;
        value?: string | null;
        note?: string | null;
        clientKey?: string;
      },
  )
  .handler(
    withErrorBoundary(async ({ data }): Promise<Envelope<EntryView>> => {
      await guardMutation("app");
      const userId = await currentUserId();
      if (!userId) {
        return unauthenticatedError();
      }
      const denial = await requireCareAccess(userId);
      if (denial) {
        return denial;
      }
      const rejection = payloadRejection(data, [
        "dayLogId",
        "itemIndex",
        "occurredTime",
        "value",
        "note",
        "clientKey",
      ]);
      if (rejection) {
        return validationError({ [rejection.field]: rejection.problem });
      }
      if (!isUuidShape(data.dayLogId)) {
        return notFoundError();
      }
      if (!isUuidShape(data.clientKey)) {
        return validationError({ clientKey: "A client key is required." });
      }
      const itemIndex = data.itemIndex;
      if (
        typeof itemIndex !== "number" ||
        !Number.isInteger(itemIndex) ||
        itemIndex < 0
      ) {
        return validationError({
          itemIndex: "Choose an item from this log's sheet.",
        });
      }
      const time = validateOccurredTime(data.occurredTime);
      if ("problem" in time) {
        return validationError({ occurredTime: time.problem });
      }
      const value = validateEntryValue(data.value);
      if ("problem" in value) {
        return validationError({ value: value.problem });
      }
      const note = validateEntryNote(data.note);
      if ("problem" in note) {
        return validationError({ note: note.problem });
      }
      // D13: independent entry-write limit (per IP + per user), fail-closed.
      await enforceRateLimits("entry-write", userId);
      return createEntry(userId, data.dayLogId, {
        itemIndex,
        occurredTime: time.value,
        value: value.value,
        note: note.value,
        clientKey: data.clientKey,
      });
    }),
  );

/**
 * `entries.update` (write): optimistic concurrency with the lossless
 * `updatedAt` token (D11). A well-formed stale token is CONFLICT 409 —
 * never silent last-write-wins (FR-19).
 */
export const updateEntryFn = createServerFn({ method: "POST" })
  .validator(
    (d: unknown) =>
      d as {
        id?: string;
        updatedAt?: string;
        itemIndex?: number;
        occurredTime?: string;
        value?: string | null;
        note?: string | null;
      },
  )
  .handler(
    withErrorBoundary(async ({ data }): Promise<Envelope<EntryView>> => {
      await guardMutation("app");
      const userId = await currentUserId();
      if (!userId) {
        return unauthenticatedError();
      }
      const denial = await requireCareAccess(userId);
      if (denial) {
        return denial;
      }
      const rejection = payloadRejection(data, [
        "id",
        "updatedAt",
        "itemIndex",
        "occurredTime",
        "value",
        "note",
      ]);
      if (rejection) {
        return validationError({ [rejection.field]: rejection.problem });
      }
      if (!isUuidShape(data.id)) {
        return notFoundError();
      }
      // Field-level validation for the provided patch (the service enforces
      // the token predicate and the snapshot-derived label).
      if (data.occurredTime !== undefined) {
        const time = validateOccurredTime(data.occurredTime);
        if ("problem" in time) {
          return validationError({ occurredTime: time.problem });
        }
      }
      if (data.value !== undefined) {
        const value = validateEntryValue(data.value);
        if ("problem" in value) {
          return validationError({ value: value.problem });
        }
      }
      if (data.note !== undefined) {
        const note = validateEntryNote(data.note);
        if ("problem" in note) {
          return validationError({ note: note.problem });
        }
      }
      if (data.itemIndex !== undefined) {
        const itemIndex = data.itemIndex;
        if (
          typeof itemIndex !== "number" ||
          !Number.isInteger(itemIndex) ||
          itemIndex < 0
        ) {
          return validationError({
            itemIndex: "Choose an item from this log's sheet.",
          });
        }
      }
      await enforceRateLimits("entry-write", userId);
      return updateEntry(userId, data.id, data.updatedAt, {
        itemIndex: data.itemIndex,
        occurredTime: data.occurredTime,
        value: data.value,
        note: data.note,
      });
    }),
  );

/** `entries.delete` (delete): owned id; the parent log's activity time moves. */
export const deleteEntryFn = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { id?: string })
  .handler(
    withErrorBoundary(async ({ data }): Promise<Envelope<{ deleted: true }>> => {
      await guardMutation("app");
      const userId = await currentUserId();
      if (!userId) {
        return unauthenticatedError();
      }
      const denial = await requireCareAccess(userId);
      if (denial) {
        return denial;
      }
      const rejection = payloadRejection(data, ["id"]);
      if (rejection) {
        return validationError({ [rejection.field]: rejection.problem });
      }
      if (!isUuidShape(data.id)) {
        return notFoundError();
      }
      await enforceRateLimits("entry-write", userId);
      return deleteEntry(userId, data.id);
    }),
  );

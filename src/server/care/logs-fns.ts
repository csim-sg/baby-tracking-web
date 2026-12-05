/**
 * Day-log server functions (issue #26; SPEC §Server operations `logs.*`;
 * FR-16/FR-17/FR-20/FR-22; D1–D3, D6, D14).
 *
 * Composition order (ARCH-002; mirrors `templates-fns.ts`): readiness gate
 * → session → owner → care service with `ownerId`. The owner is ALWAYS the
 * session's user id. Reads run `throwUnlessSurfaceReady("app")`; mutations
 * run `guardMutation("app")` (readiness → same-origin → 64 KB body bound).
 *
 * There is deliberately NO `logs.update`: date and layout are immutable
 * (FR-17; D3) — nothing may write `log_date` or `config_snapshot` after
 * insert. Log writes carry NO rate-limit policy: ADR-002 §1 control 2
 * names entry writes, not log writes (D13) — inventing one would exceed
 * the recorded decisions.
 *
 * Per D6/D14, every payload is accepted only as a RECORD with no keys
 * outside the operation's set (`payloadRejection` gates property access,
 * so a malformed direct RPC call returns VALIDATION instead of throwing);
 * malformed resource ids read as NOT_FOUND — never reaching a PostgreSQL
 * `uuid` comparison (canonical 8-4-4-4-12 shape from the shared guard).
 *
 * Issue #34: every handler runs inside `withErrorBoundary` — an unexpected
 * exception (a database failure) answers the typed INTERNAL /
 * DEPENDENCY_UNAVAILABLE envelope, never the raw error.
 */

import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import {
  isUuidShape,
  parseHistoryCursor,
  payloadRejection,
  validateLogDate,
} from "../../domain/care-values";
import {
  guardMutation,
  throwUnlessSurfaceReady,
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
import {
  createLog,
  deleteLog,
  getLog,
  listLogs,
  type HistoryPage,
  type LogView,
} from "./logs";

async function currentUserId(): Promise<string | null> {
  const headers = new Headers(getRequest()?.headers ?? new Headers());
  try {
    const session = await getAuthInstance().api.getSession({ headers });
    return session?.user.id ?? null;
  } catch {
    return null;
  }
}

/** `logs.list` (read): newest first, 30 per page, optional child filter. */
export const listLogsFn = createServerFn({ method: "GET" })
  .validator((d: unknown) => d as { cursor?: string; childId?: string })
  .handler(
    withErrorBoundary(async ({ data }): Promise<Envelope<HistoryPage>> => {
      await throwUnlessSurfaceReady("app");
      const userId = await currentUserId();
      if (!userId) {
        return unauthenticatedError();
      }
      const denial = await requireCareAccess(userId);
      if (denial) {
        return denial;
      }
      const rejection = payloadRejection(data, ["cursor", "childId"]);
      if (rejection) {
        return validationError({ [rejection.field]: rejection.problem });
      }
      let cursor: { date: string; id: string } | undefined;
      if (data.cursor !== undefined) {
        const parsed = parseHistoryCursor(data.cursor);
        if (!parsed) {
          return validationError({ cursor: "This page link is not valid." });
        }
        cursor = parsed;
      }
      if (data.childId !== undefined && !isUuidShape(data.childId)) {
        // A filter is an input, not a resource reference: a malformed filter
        // is VALIDATION; a well-formed foreign child simply yields an empty
        // page (D12).
        return validationError({ childId: "Choose a child profile." });
      }
      return listLogs(userId, { cursor, childId: data.childId });
    }),
  );

/**
 * `logs.get` (read): by log id, or by `(childId, date)` for the editor
 * route (SPEC operation table). Foreign/absent/malformed ids read as the
 * same NOT_FOUND (D6); a malformed date is input validation.
 */
export const getLogFn = createServerFn({ method: "GET" })
  .validator(
    (d: unknown) => d as { id?: string; childId?: string; date?: string },
  )
  .handler(
    withErrorBoundary(async ({ data }): Promise<Envelope<LogView>> => {
      await throwUnlessSurfaceReady("app");
      const userId = await currentUserId();
      if (!userId) {
        return unauthenticatedError();
      }
      const denial = await requireCareAccess(userId);
      if (denial) {
        return denial;
      }
      const rejection = payloadRejection(data, ["id", "childId", "date"]);
      if (rejection) {
        return validationError({ [rejection.field]: rejection.problem });
      }
      if (data.id !== undefined) {
        if (!isUuidShape(data.id)) {
          return notFoundError();
        }
        return getLog(userId, { logId: data.id });
      }
      if (data.childId !== undefined && data.date !== undefined) {
        if (!isUuidShape(data.childId)) {
          return notFoundError();
        }
        const date = validateLogDate(data.date);
        if ("problem" in date) {
          return validationError({ date: date.problem });
        }
        return getLog(userId, { childId: data.childId, logDate: date.value });
      }
      return validationError({
        id: "Provide a log id, or a child and a date.",
      });
    }),
  );

/**
 * `logs.create` (write): child + date + owned template. Duplicate
 * child/date returns CONFLICT 409 carrying the existing log id
 * (`fields.existingLogId`) so the UI opens it instead of overwriting
 * (FR-16; issue guardrail).
 */
export const createLogFn = createServerFn({ method: "POST" })
  .validator(
    (d: unknown) =>
      d as { childId?: string; date?: string; templateId?: string },
  )
  .handler(
    withErrorBoundary(async ({ data }): Promise<Envelope<LogView>> => {
      await guardMutation("app");
      const userId = await currentUserId();
      if (!userId) {
        return unauthenticatedError();
      }
      const denial = await requireCareAccess(userId);
      if (denial) {
        return denial;
      }
      const rejection = payloadRejection(data, ["childId", "date", "templateId"]);
      if (rejection) {
        return validationError({ [rejection.field]: rejection.problem });
      }
      return createLog(userId, data.childId, data.date, data.templateId);
    }),
  );

/**
 * `logs.delete` (delete): owned id plus the explicit confirmation flag
 * (SPEC operation table: "id, confirmation"). The UI warns that the log
 * and its entries are deleted; the server requires `confirm: true`.
 */
export const deleteLogFn = createServerFn({ method: "POST" })
  .validator((d: unknown) => d as { id?: string; confirm?: boolean })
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
      const rejection = payloadRejection(data, ["id", "confirm"]);
      if (rejection) {
        return validationError({ [rejection.field]: rejection.problem });
      }
      if (!isUuidShape(data.id)) {
        return notFoundError();
      }
      if (data.confirm !== true) {
        return validationError({
          confirm: "Confirm that this log and its entries should be deleted.",
        });
      }
      return deleteLog(userId, data.id);
    }),
  );

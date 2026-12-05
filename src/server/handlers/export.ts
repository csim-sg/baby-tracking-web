/**
 * GET /app/settings/export — the `account.export` HTTP endpoint (issue #28;
 * FR-35; SPEC §Routes `/app/settings`; §Server operations `account.export`;
 * §Error Handling "Export too large or generation failure"; AC-14; #29
 * entitlement).
 *
 * D1: a REAL nitro handler, not a server function — the contract is a real
 * JSON attachment with `Cache-Control: no-store` and a real 413 over cap,
 * which an RPC envelope would wrap in `{ok,data}` with a client-managed
 * status and a multi-megabyte string through RPC serialization. Registered
 * in vite.config.ts; the digital gate middleware admits exactly this path
 * with a bounded matcher and performs the session-boundary 302 for
 * unauthenticated requests (`/sign-in?return=%2Fapp%2Fsettings%2Fexport`).
 *
 * Operation class: READ (SPEC operation table); account-settings surface
 * (FR-11). Since #29 the entitlement composes here at the boundary: the
 * export stays reachable for a `full` account and for the never-subscribed
 * billing-only onboarding (settings remain available while the user has
 * login access, FR-11), and is DENIED for a locked/non-paying account
 * after access ends — there is no read-only lapse state and no settings
 * exception (FR-25/FR-27/FR-33; OD-01). No Stripe or subscription state is
 * imported (the serializer stays billing-free; the entitlement decision
 * comes from the boundary module). No rate-limit policy (D10). GET only;
 * no request body is read; no origin guard (non-GET guard rules do not
 * apply).
 *
 * Defense in depth (FR-13): the handler re-checks readiness and the
 * session itself — the middleware gate is not the only check. Not
 * ready → the exact #22 gate body/status (503 naming the failure);
 * launch-disabled → 404; no session → the 401 envelope; locked → the 403
 * envelope; serialization or database failure → 503 (never a partial
 * file). The middleware normally serves the first three before the
 * handler is reached.
 *
 * D11: the 200 response is `application/json; charset=utf-8`,
 * `content-disposition: attachment; filename="toddlebook-export-<date>.json"`
 * (no child/user data in the name), `cache-control: no-store`, plus the
 * TR-14 `nosniff` / `referrer-policy: strict-origin-when-cross-origin` /
 * `x-frame-options: DENY` headers the `/app/**` route rules carry.
 * `Cache-Control: no-store` is set explicitly on EVERY outcome
 * (200/401/405/413/503) so no cache can retain any response.
 *
 * Failure bodies never contain child data (FR-38), and the 413 message is
 * honest about the support path without inventing an address (#40 owns the
 * real contact). The serializer's byte-limit test seam is never exposed
 * over HTTP.
 *
 * Observability (issue #33): each outcome that is not already visible in
 * the request line's status is one structured event — `export.created` on
 * the 200, `export.too_large` on the 413 (a user needs the support path)
 * and `export.failed` (stable code `GENERATION_FAILED`) on the 503. An
 * export log carries no owner, child, size or content: the event is the
 * counter, and the `request_id` correlates it with the request line.
 */
import { defineEventHandler } from "nitro/h3";

import { getAuthInstance } from "../auth/instance";
import {
  EXPORT_BYTE_LIMIT,
  EXPORT_TOO_LARGE_MESSAGE,
  serializeOwnerExport,
} from "../care/export";
import { gateResponseFor } from "../digital-gate";
import { logEvent } from "../observability/logger";
import { getDigitalReadiness } from "../readiness";

/** Every outcome of this endpoint carries these (D11/D12: no-store always). */
export const EXPORT_JSON_HEADERS: Record<string, string> = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "DENY",
};

/** D11: the 200 attachment headers (disposition added to the base set). */
export function exportDownloadHeaders(
  filename: string,
): Record<string, string> {
  return {
    ...EXPORT_JSON_HEADERS,
    "content-disposition": `attachment; filename="${filename}"`,
  };
}

/** 405: GET only (D12). The method check needs no readiness or database. */
export function methodNotAllowedResponse(): Response {
  return new Response(
    JSON.stringify({
      error: "method_not_allowed",
      detail: "Use GET to download your export.",
    }),
    { status: 405, headers: EXPORT_JSON_HEADERS },
  );
}

/** 413 over cap: complete, honest, never a truncated file (D7). */
export function tooLargeResponse(): Response {
  return new Response(
    JSON.stringify({
      error: "export_too_large",
      detail: EXPORT_TOO_LARGE_MESSAGE,
      limit_bytes: EXPORT_BYTE_LIMIT,
    }),
    { status: 413, headers: EXPORT_JSON_HEADERS },
  );
}

/** 503: serialization/database failure — never a partial file. */
export function exportFailureResponse(): Response {
  return new Response(
    JSON.stringify({
      error: "export_failed",
      detail: "The export could not be generated. Try again.",
    }),
    { status: 503, headers: EXPORT_JSON_HEADERS },
  );
}

/** 401 envelope (D12) if the handler is reached without a session. */
export function unauthenticatedResponse(): Response {
  return new Response(
    JSON.stringify({
      ok: false,
      error: { code: "UNAUTHENTICATED", message: "Sign in to continue." },
    }),
    { status: 401, headers: EXPORT_JSON_HEADERS },
  );
}

/** 403 envelope: locked/non-paying accounts have no settings exception. */
export function lockedResponse(): Response {
  return new Response(
    JSON.stringify({
      ok: false,
      error: {
        code: "FORBIDDEN",
        message: "This account no longer has subscription access.",
      },
    }),
    { status: 403, headers: EXPORT_JSON_HEADERS },
  );
}

/**
 * The request core, factored out of the nitro event so tests can drive the
 * real statuses/headers/bodies in-process (the handler wiring is proven by
 * the built-server smoke/E2E).
 */
export async function handleExportRequest(
  method: string,
  headers: Headers,
): Promise<Response> {
  if (method !== "GET") {
    return methodNotAllowedResponse();
  }
  try {
    // Defense in depth: the same fail-closed gate the middleware applies.
    const readiness = await getDigitalReadiness();
    if (!readiness.ready || readiness.launchDisabled) {
      const { status, body } = gateResponseFor("app", readiness);
      return new Response(JSON.stringify(body), {
        status,
        headers: EXPORT_JSON_HEADERS,
      });
    }
    // FR-13: the owner ALWAYS comes from the session, server-side.
    const session = await getAuthInstance().api.getSession({ headers });
    if (!session?.user) {
      return unauthenticatedResponse();
    }
    // #29 entitlement at the boundary (FR-11/FR-25/FR-27/FR-33): settings
    // stay reachable for billing-only onboarding, denied after access ends.
    const { requireSettingsAccess } = await import("../billing/entitlement");
    const denial = await requireSettingsAccess(session.user.id);
    if (denial) {
      return lockedResponse();
    }
    // D8/D6: owner id and account email both come from the session.
    const outcome = await serializeOwnerExport(
      session.user.id,
      session.user.email,
    );
    if (!outcome.ok) {
      logEvent("export.too_large", {});
      return tooLargeResponse();
    }
    logEvent("export.created", {});
    return new Response(outcome.body, {
      status: 200,
      headers: exportDownloadHeaders(outcome.filename),
    });
  } catch {
    logEvent("export.failed", { code: "GENERATION_FAILED" });
    return exportFailureResponse();
  }
}

export default defineEventHandler((event) =>
  handleExportRequest(event.req.method ?? "GET", event.req.headers),
);

// Request-logging middleware (issue #33; AC-16; FR-38; SPEC-002
// §Observability "Logs", "Metrics" and "Tracing").
//
// Registered in vite.config.ts as the FIRST nitro middleware (route "/**"),
// ahead of the digital gate, so it wraps EVERY request — the free `/`
// included — and observes the status the gate, a nitro handler or the
// renderer finally produces (302/404/503 gate answers included). h3 hands a
// middleware `(event, next)`; calling `next()` here runs the rest of the
// chain INSIDE a request scope (AsyncLocalStorage), so every `logEvent`
// downstream — a nitro handler, a TanStack server function, a Better Auth
// callback — is correlated by the same `request_id` without passing
// anything along.
//
// What one request produces:
//
// - an `x-request-id` response header (the id, echoed to the client);
// - zero or more domain events while it is handled;
// - exactly one terminal `http.request` line (timestamp, level, request_id,
//   route_template, method, status, duration_ms — the log-derived counter
//   for 5xx responses and the request total).
//
// Observability can never change a response: if opening the scope throws,
// the request runs unlogged; if logging throws, the error is swallowed by
// the logger; the downstream result/error is always returned/rethrown as is.
// This module imports no database, auth, billing or care module — `/`
// stays free of digital imports (FR-01/FR-02).
import { defineMiddleware, getResponseStatus } from "nitro/h3";
import type { H3Event } from "nitro/h3";

import {
  runWithRequestContext,
  type RequestContext,
} from "../observability/logger";
import {
  beginRequest,
  logHttpRequest,
  REQUEST_ID_HEADER,
} from "../observability/request-log";
import { emitStartupEvent } from "../observability/signals";

// Server start: the boot line, once per process (idempotent on globalThis,
// so every bundled copy of this module shares it).
emitStartupEvent();

/**
 * Echoes the request id on every outcome. h3 keeps two header buckets: the
 * normal one is merged into plain bodies and responses below 400, the
 * error one into responses at or above 400 and into thrown-error responses.
 * Setting both covers every outcome without touching the `Response` a
 * handler returns.
 */
function echoRequestId(event: H3Event, requestId: string): void {
  event.res.headers.set(REQUEST_ID_HEADER, requestId);
  event.res.errHeaders.set(REQUEST_ID_HEADER, requestId);
}

/** The final status of an unhandled value (no route matched → h3's 404). */
function statusOfResponse(value: unknown, event: H3Event): number {
  if (value instanceof Response) {
    return value.status;
  }
  // `undefined` is h3's "unhandled" answer (404). The only other non-body
  // value is h3's `handled` marker for an already-sent response (200).
  if (value === undefined) {
    return 404;
  }
  if (typeof value === "symbol") {
    return 200;
  }
  return getResponseStatus(event);
}

/** The status a rejection will produce: an HTTPError keeps its own status. */
function statusOfError(error: unknown): number {
  if (error instanceof Response) {
    return error.status;
  }
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : 500;
}

// `defineMiddleware` (the identity at runtime) types the two-argument
// `(event, next)` form h3's middleware chain calls.
export default defineMiddleware((event, next) => {
  let context: RequestContext;
  try {
    context = beginRequest({
      method: event.req.method,
      pathname: event.url.pathname,
      inboundRequestId: event.req.headers.get(REQUEST_ID_HEADER),
    });
    echoRequestId(event, context.requestId);
  } catch {
    // Never break a request over logging: run it unlogged.
    return next();
  }

  const startedAt = performance.now();
  const record = (status: number): void => {
    logHttpRequest({
      context,
      status,
      durationMs: performance.now() - startedAt,
    });
  };

  return runWithRequestContext(context, () => {
    let result: unknown;
    try {
      result = next();
    } catch (error) {
      record(statusOfError(error));
      throw error;
    }
    return Promise.resolve(result).then(
      (value) => {
        record(statusOfResponse(value, event));
        return value;
      },
      (error) => {
        record(statusOfError(error));
        throw error;
      },
    );
  });
});

/**
 * Request logging core (issue #33; AC-16; FR-38; SPEC-002 §Observability
 * "Logs" / "Tracing"; §Metrics "5xx responses").
 *
 * Framework-agnostic and pure — the nitro wiring lives in
 * src/server/handlers/request-log-middleware.ts, which is the ONLY caller
 * in production; tests drive these functions directly.
 *
 * Request IDs ("Request IDs must be safe and not encode child data"):
 *
 * - the id is a random UUID generated server-side, never derived from any
 *   request or user data;
 * - an inbound `x-request-id` is honoured ONLY when it already is a
 *   canonical UUID (36 hex/dash characters, so it cannot carry a name, an
 *   email or free text); anything else — including a shorter, longer or
 *   merely UUID-looking string — is discarded and replaced, never logged.
 *
 * Route templates ("Labels are route template, status class, and mode;
 * never child/user identifiers"; FR-38 "URLs … MUST NOT contain care
 * records … identity, email, credentials, tokens"): the raw request path is
 * mapped to one closed-set template by string shape alone and is then
 * forgotten. Ids, dates, nicknames, emails or tokens placed in a path, a
 * query string or a header can therefore not reach a log line.
 */
import { randomUUID } from "node:crypto";

import {
  HTTP_METHODS,
  ROUTE_TEMPLATES,
  type HttpMethod,
  type LogLevel,
  type RouteTemplate,
  type StatusClass,
} from "./events.ts";
import {
  logEvent,
  runWithRequestContext,
  type RequestContext,
} from "./logger.ts";

/** Request/response header carrying the request id. */
export const REQUEST_ID_HEADER = "x-request-id";

/** A canonical UUID — the only inbound request id this server accepts. */
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Literal templates (no parameterised segment). */
const EXACT_TEMPLATES: ReadonlySet<string> = new Set(ROUTE_TEMPLATES);

/**
 * Resolves the request id for one request: the inbound header when it is a
 * canonical UUID (normalised to lower case), otherwise a fresh random UUID.
 */
export function resolveRequestId(inbound: string | null | undefined): string {
  return typeof inbound === "string" && UUID_PATTERN.test(inbound)
    ? inbound.toLowerCase()
    : randomUUID();
}

/** A known method by name; anything else reads as `OTHER`. */
export function methodLabel(method: string): HttpMethod {
  const upper = method.toUpperCase();
  return (HTTP_METHODS as readonly string[]).includes(upper)
    ? (upper as HttpMethod)
    : "OTHER";
}

/** The single path segment after `prefix`, or null when there is not exactly one. */
function segmentAfter(pathname: string, prefix: string): string | null {
  if (!pathname.startsWith(prefix)) {
    return null;
  }
  const rest = pathname.slice(prefix.length);
  return rest.length > 0 && !rest.includes("/") ? rest : null;
}

/**
 * Maps a raw pathname to its route template. Never throws, never decodes,
 * and never echoes the input: anything not exactly one of the known shapes
 * is `other`.
 */
export function routeTemplateFor(pathname: string): RouteTemplate {
  const exact = pathname as RouteTemplate;
  if (EXACT_TEMPLATES.has(exact)) {
    return exact;
  }
  if (segmentAfter(pathname, "/app/templates/") !== null) {
    return "/app/templates/$id";
  }
  if (pathname.startsWith("/app/logs/")) {
    const rest = pathname.slice("/app/logs/".length);
    // `/app/logs/<one segment>/print` (the #27 matcher's exact shape);
    // `/app/logs/print` is a `$date` value, not the print route.
    const date = rest.endsWith("/print")
      ? rest.slice(0, -"/print".length)
      : rest;
    if (date.length > 0 && !date.includes("/")) {
      return rest === date ? "/app/logs/$date" : "/app/logs/$date/print";
    }
  }
  if (pathname.startsWith("/_serverFn/")) {
    return "/_serverFn/$id";
  }
  if (pathname === "/api/auth" || pathname.startsWith("/api/auth/")) {
    return "/api/auth/*";
  }
  if (pathname.startsWith("/assets/")) {
    return "/assets/*";
  }
  return "other";
}

/** The status class label (SPEC §Metrics label). */
export function statusClassOf(status: number): StatusClass {
  if (status >= 500 && status <= 599) {
    return "5xx";
  }
  if (status >= 400 && status <= 499) {
    return "4xx";
  }
  if (status >= 300 && status <= 399) {
    return "3xx";
  }
  if (status >= 200 && status <= 299) {
    return "2xx";
  }
  return "other";
}

/** 5xx is an error, 4xx a warning (expected client outcomes), else info. */
export function levelForStatus(status: number): LogLevel {
  if (status >= 500) {
    return "error";
  }
  return status >= 400 ? "warn" : "info";
}

/**
 * Opens the request scope for one incoming request. `inboundRequestId` is
 * the raw inbound header value (or null).
 */
export function beginRequest(input: {
  readonly method: string;
  readonly pathname: string;
  readonly inboundRequestId: string | null;
}): RequestContext {
  return {
    requestId: resolveRequestId(input.inboundRequestId),
    routeTemplate: routeTemplateFor(input.pathname),
    method: methodLabel(input.method),
  };
}

/**
 * One terminal `http.request` line per request. Successful static build
 * assets never reach here at all — nitro's public-asset handler answers
 * `GET/HEAD /assets/<file>` before any application middleware — so a page
 * load is one line, not fifteen, and the 5xx-rate denominator stays honest.
 */
export function logHttpRequest(input: {
  readonly context: RequestContext;
  readonly status: number;
  readonly durationMs: number;
}): void {
  const status = Number.isInteger(input.status)
    ? Math.min(599, Math.max(100, input.status))
    : 500;
  // Entered explicitly, so the terminal line always reflects THIS request's
  // scope (its request id) regardless of the async context it is called in.
  runWithRequestContext(input.context, () => {
    logEvent(
      "http.request",
      {
        route_template: input.context.routeTemplate,
        method: input.context.method,
        status,
        status_class: statusClassOf(status),
        duration_ms: Math.max(0, Math.round(input.durationMs)),
      },
      { level: levelForStatus(status) },
    );
  });
}

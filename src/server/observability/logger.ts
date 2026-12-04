/**
 * The structured logger (issue #33; AC-16; FR-38; SPEC-002 §Observability).
 *
 * ONE line of JSON per event to stdout — nothing else is ever written by
 * application code, and nothing is ever sent anywhere: there is no telemetry
 * vendor, no error-reporting SDK and no network sink, in either mode (a
 * self-host instance's stdout belongs to its operator).
 *
 * Every record carries the SPEC field set in a fixed key order:
 *
 *   timestamp, level, event, request_id, mode,
 *   route_template, method, status, duration_ms, <event fields…>
 *
 * `request_id` / `route_template` / `method` come from the request scope
 * (see `runWithRequestContext`); `status` and `duration_ms` are known only
 * once the response is determined and are therefore carried by the terminal
 * `http.request` record that shares the `request_id`. Keys absent for an
 * event are explicit `null`, so every line has the same shape.
 *
 * Redaction is two layers (./events.ts validates every field against its
 * declared shape; ./redact.ts scrubs what survives) plus this rule: the
 * logger NEVER throws and never alters control flow. A failure while
 * assembling a record writes one fixed `log.serialization_failed` line
 * instead; a failing sink is swallowed.
 *
 * `mode` is the only value derived from the environment, as a LABEL
 * (`cloud` / `selfhost` / `unknown`) — no environment value is ever logged.
 *
 * Erasable TypeScript only; relative imports carry explicit `.ts`
 * extensions because `scripts/migrate.mjs` loads this module under Node's
 * `--experimental-strip-types`.
 */
import { AsyncLocalStorage } from "node:async_hooks";

import { parseRuntimeConfig } from "../runtime-config.ts";
import {
  EVENT_SPECS,
  validateEventFields,
  type EventSpec,
  type FieldValue,
  type HttpMethod,
  type LogEventFields,
  type LogEventName,
  type LogLevel,
  type ModeLabel,
  type RouteTemplate,
} from "./events.ts";

/** Receives one complete JSON line (without the trailing newline). */
export type LogSink = (line: string) => void;

/** The per-request scope every event of that request is correlated by. */
export type RequestContext = {
  /** A UUID — generated here, or an inbound one that already had this shape. */
  readonly requestId: string;
  readonly routeTemplate: RouteTemplate;
  readonly method: HttpMethod;
};

type ObservabilityState = {
  sink: LogSink;
  requestContext: AsyncLocalStorage<RequestContext>;
};

type GlobalWithObservability = typeof globalThis & {
  /**
   * Process-wide logger state, shared by every bundled copy of this module.
   * Shared server modules can be emitted into more than one server graph
   * (main bundle and SSR bundle); a per-copy sink or request scope would
   * lose events or request ids (the #22/#23/#24 registry/pool/instance
   * pattern).
   */
  __toddlebook_observability__?: ObservabilityState;
};

/** The production sink: one line to stdout, in both modes. */
function stdoutSink(line: string): void {
  process.stdout.write(line + "\n");
}

function state(): ObservabilityState {
  const store = globalThis as GlobalWithObservability;
  const existing = store.__toddlebook_observability__;
  if (existing) {
    return existing;
  }
  const created: ObservabilityState = {
    sink: stdoutSink,
    requestContext: new AsyncLocalStorage<RequestContext>(),
  };
  store.__toddlebook_observability__ = created;
  return created;
}

/** Replaces the sink (tests, evidence capture). */
export function setLogSink(sink: LogSink): void {
  state().sink = sink;
}

/** Restores the stdout sink. */
export function resetLogSink(): void {
  state().sink = stdoutSink;
}

/** The request scope of the current async context, if any. */
export function currentRequestContext(): RequestContext | undefined {
  return state().requestContext.getStore();
}

/** Runs `fn` inside a request scope; everything it awaits sees the scope. */
export function runWithRequestContext<T>(
  context: RequestContext,
  fn: () => T,
): T {
  return state().requestContext.run(context, fn);
}

/** `DEPLOYMENT_MODE` as a label; an unknown or missing mode is `unknown`. */
export function modeLabel(
  env: Record<string, string | undefined> = process.env,
): ModeLabel {
  const mode = parseRuntimeConfig(env).mode;
  return mode.known ? mode.value : "unknown";
}

export type LogEventOptions = {
  /** Level override; ignored unless the catalog allows it for the event. */
  readonly level?: LogLevel;
};

/** The record skeleton: the SPEC field set, event fields appended later. */
function baseRecord(
  level: LogLevel,
  event: string,
): Record<string, FieldValue | null> {
  const context = currentRequestContext();
  return {
    timestamp: new Date().toISOString(),
    level,
    event,
    request_id: context ? context.requestId : null,
    mode: modeLabel(),
    route_template: context ? context.routeTemplate : null,
    method: context ? context.method : null,
    status: null,
    duration_ms: null,
  };
}

/**
 * Writes one structured event. Typed by the catalog: `name` must be a
 * catalog event and `fields` must match its declared fields. At runtime the
 * fields are validated again (unknown keys dropped, off-shape values
 * replaced by `"[invalid]"`), so a caller bug cannot put anything but a
 * scrubbed scalar on a line.
 */
export function logEvent<K extends LogEventName>(
  name: K,
  fields: LogEventFields[K],
  options: LogEventOptions = {},
): void {
  try {
    // The declared type: a generic lookup would otherwise narrow `levels`.
    const spec: EventSpec = EVENT_SPECS[name];
    const level =
      options.level && spec.levels.includes(options.level)
        ? options.level
        : spec.defaultLevel;
    const record = baseRecord(level, name);
    const validated = validateEventFields(name, fields);
    for (const key of Object.keys(validated)) {
      record[key] = validated[key] as FieldValue;
    }
    state().sink(JSON.stringify(record));
  } catch {
    // Logging must never affect the request. One fixed, field-less line.
    try {
      state().sink(
        JSON.stringify(baseRecord("error", "log.serialization_failed")),
      );
    } catch {
      // The sink itself is broken: nothing more can be done.
    }
  }
}

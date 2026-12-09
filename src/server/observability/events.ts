/**
 * The structured log-event catalog (issue #33; AC-16; FR-38; SPEC-002
 * §Observability "Logs" and "Metrics").
 *
 * Every line the application writes to stdout is ONE event from this catalog.
 * The catalog is both the compile-time contract (`LogEventFields` types what
 * `logEvent` accepts) and the runtime contract (`EVENT_SPECS` validates every
 * field against its declared shape before anything reaches the sink):
 *
 * - `enum`   — the value must be one of the listed tokens;
 * - `shape`  — the value must fully match the pattern (a Stripe event id, a
 *              committed migration file name, …), then it is still passed
 *              through the redactor (./redact.ts);
 * - `int`    — an integer inside the inclusive bounds;
 * - `bool`   — a boolean;
 * - `list`   — an array (capped at `maxLength`) whose items each follow
 *              `item`;
 * - wrapped in `optional` — the field may be omitted.
 *
 * There is deliberately NO free-text field anywhere. A field — or list item
 * — whose value fails validation is written as `"[invalid]"` so the anomaly
 * is visible without revealing the rejected value. An absent optional field
 * is simply omitted.
 *
 * Which fields are safe to log, per family:
 *
 * - Auth: a failure REASON CODE only — never the submitted password, and
 *   never anything that says whether the email exists. `invalid_credentials`
 *   is the uniform reason for an unknown email and a wrong password. The
 *   auth library's own log calls are reduced the same way (`auth.library_log`
 *   carries a code, never the library's text or its error objects).
 * - Webhook: event ID, event type and outcome ONLY (SPEC). Event id/type are
 *   logged only after the signature verified. Never the payload, customer,
 *   subscription, card or email.
 * - Hosted Checkout and Billing Portal: the event NAME alone, written once
 *   per hosted session Stripe returned and the server is handing to the
 *   user. Never a session, customer, subscription or price id, a URL, a
 *   return path or a user id — the records have no field for any of them. A
 *   refused attempt writes no session event; a configured Price that is not
 *   the advertised plan writes `billing.plan_rejected` with a fixed reason
 *   name instead.
 * - Requests: the route TEMPLATE (closed set — a raw path, id, date, query
 *   string or token never reaches a log), the method, the status.
 * - Server functions: the envelope CODE the error boundary answered with
 *   (`server_function.failed`, issue #34) — never the exception's class,
 *   message, SQLSTATE or stack.
 * - Deletion: the event NAME alone. `account.deleted` is written by #31's
 *   user-initiated flow, once its deletion has COMMITTED and inside the
 *   request that asked for it — never a user id or an email, and never for
 *   a refusal or a rolled-back attempt. The retention purge, #31's other
 *   flow, is an unattended operator command and reports its deletions as
 *   the count in its own single output record instead: a line with no
 *   identifier could not tell one deleted account from another, so a
 *   thousand of them would say only what that count already says.
 * - No user identifier of any kind is logged: request IDs correlate a
 *   request's events, which is all an operator needs to investigate a report.
 *
 * Events with NO emitter yet (reserved names, so a later slice cannot invent
 * a variant): `backup.completed` / `backup.failed` (the backup work owned by
 * #37/#38/#39/#42 — no backup code exists in the repository yet).
 *
 * Pure module: imports a type only. Erasable TypeScript only — it is on the
 * import path of `scripts/migrate.mjs` under Node's type stripping.
 */
import { redactString, type LogScalar } from "./redact.ts";

export type LogLevel = "info" | "warn" | "error";

/** `DEPLOYMENT_MODE` as a log label; `unknown` for a missing/unknown mode. */
export type ModeLabel = "cloud" | "selfhost" | "unknown";

export type StatusClass = "2xx" | "3xx" | "4xx" | "5xx" | "other";

/**
 * The closed set of route templates (SPEC §Metrics: "Labels are route
 * template, status class, and mode"). A request path is mapped to one of
 * these by ./request-log.ts; anything unrecognised is `other`. The raw path
 * is never logged.
 */
export const ROUTE_TEMPLATES = [
  "/",
  "/app",
  "/app/billing",
  "/app/settings",
  "/app/settings/export",
  "/app/logs",
  "/app/logs/$date",
  "/app/logs/$date/print",
  "/app/templates",
  "/app/templates/$id",
  "/sign-in",
  "/sign-up",
  "/forgot-password",
  "/reset-password",
  "/verify-email",
  "/marketing/withdraw",
  "/api/stripe/webhook",
  "/api/auth/*",
  "/healthz",
  "/readyz",
  "/_serverFn/$id",
  "/assets/*",
  "other",
] as const;

export type RouteTemplate = (typeof ROUTE_TEMPLATES)[number];

/** The methods that are logged by name; anything else is `OTHER`. */
export const HTTP_METHODS = [
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "TRACE",
] as const;

export type HttpMethod = (typeof HTTP_METHODS)[number] | "OTHER";

/** The readiness dependency names (mirrors `DependencyName` in readiness.ts). */
export const DEPENDENCY_NAMES = ["database", "auth", "smtp", "stripe"] as const;

/**
 * Why a sign-in did not succeed. `invalid_credentials` covers BOTH an
 * unknown email and a wrong password, exactly like the uniform response —
 * the log never states whether an account exists.
 */
export const SIGN_IN_FAILURE_REASONS = [
  "invalid_credentials",
  "email_not_verified",
  "rate_limited",
  "error",
] as const;

/**
 * Why a webhook delivery did not process. `surface_not_ready` and
 * `transient_failure` are the 5xx outcomes Stripe retries (error level);
 * the others are permanent rejections (warn level).
 */
export const WEBHOOK_FAILURE_REASONS = [
  "invalid_signature",
  "payload_too_large",
  "surface_not_ready",
  "transient_failure",
] as const;

/**
 * Recorded processing outcomes. Mirrors `WebhookOutcome` in
 * src/server/billing/webhook-core.ts (short data-free tokens) plus
 * `duplicate` for an already-processed delivery acknowledged without
 * reprocessing.
 */
export const WEBHOOK_OUTCOMES = [
  "applied",
  "canceled_applied",
  "paid",
  "payment_failed",
  "ignored",
  "invalid_payload",
  "unknown_customer",
  "unknown_subscription",
  "checkout_missing_user",
  "duplicate_subscription_rejected",
  "duplicate",
] as const;

/** The boundary that refused access. */
export const ENTITLEMENT_SURFACES = [
  "sign_in",
  "app",
  "care",
  "settings",
] as const;

/** The access kind the boundary refused for. */
export const ENTITLEMENT_ACCESS = ["billing_only", "locked"] as const;

/**
 * Why the configured Stripe Price is not the advertised plan. A fixed reason
 * name only — neither a value nor a Stripe identifier (FR-38). It is the set
 * of `PlanPriceProblem` in src/server/billing/checkout-portal.ts: that type
 * is what the emitter passes, so a reason the service can produce but this
 * list lacks does not compile at the `logEvent` call.
 */
export const PLAN_PRICE_PROBLEMS = [
  "malformed",
  "missing",
  "inactive",
  "not_recurring",
  "currency",
  "unit_amount",
  "interval",
  "interval_count",
  "quantity_transform",
] as const;

/** Stable failure codes of the one-shot migration command. */
export const MIGRATION_FAILURE_CODES = [
  "DATABASE_URL_NOT_SET",
  "NO_MIGRATION_FILES",
  "AUTH_RUNNER_FAILED",
  "CONNECT_FAILED",
  "APPLICATION_MIGRATION_FAILED",
] as const;

/**
 * What a Better Auth log call was about. The library's message text and
 * arguments never reach the log — a raw error object can quote a recipient
 * address — so each call is reduced to one of these (see
 * src/server/auth/library-log.ts). `sign_in_rejected` deliberately covers
 * an unknown email AND a wrong password: the library's own texts differ,
 * and the log must not.
 */
export const LIBRARY_LOG_CODES = [
  "config_warning",
  "sign_in_rejected",
  "mail_send_failed",
  "other",
] as const;

/**
 * What a server function's error boundary answered an unexpected exception
 * with (issue #34; SPEC §Error Handling "Save failure … log a sanitized
 * error"): the envelope code the client received, and nothing else. The
 * exception's class, message, SQLSTATE and stack never reach the log — a
 * database error's message carries the statement and its bound parameters.
 * `request_id` is what ties the line to its request and route template.
 */
export const SERVER_FUNCTION_FAILURE_CODES = [
  "INTERNAL",
  "DEPENDENCY_UNAVAILABLE",
] as const;

export type SignInFailureReason = (typeof SIGN_IN_FAILURE_REASONS)[number];
export type WebhookFailureReason = (typeof WEBHOOK_FAILURE_REASONS)[number];
export type WebhookOutcomeToken = (typeof WEBHOOK_OUTCOMES)[number];
export type EntitlementSurface = (typeof ENTITLEMENT_SURFACES)[number];
export type EntitlementAccess = (typeof ENTITLEMENT_ACCESS)[number];
export type PlanPriceProblemToken = (typeof PLAN_PRICE_PROBLEMS)[number];
export type MigrationFailureCode = (typeof MIGRATION_FAILURE_CODES)[number];
export type LibraryLogCode = (typeof LIBRARY_LOG_CODES)[number];
export type ServerFunctionFailureCode =
  (typeof SERVER_FUNCTION_FAILURE_CODES)[number];
export type DependencyNameToken = (typeof DEPENDENCY_NAMES)[number];

/**
 * The fields each event accepts. `logEvent(name, fields)` is typed against
 * this, so an unknown event name or an unexpected field is a compile error.
 */
export interface LogEventFields {
  /** One line per HTTP request, written when the response is determined. */
  "http.request": {
    route_template: RouteTemplate;
    method: HttpMethod;
    status: number;
    status_class: StatusClass;
    duration_ms: number;
  };
  /**
   * Boot line: the configuration-derived state, once per process. The mode
   * itself is the record's base `mode` label — not a field here.
   */
  "app.started": {
    digital_enabled: boolean;
    launch_disabled: boolean;
    config_problems: string[];
  };
  /** A `/readyz` evaluation whose outcome differs from the previous one. */
  "readiness.changed": {
    ready: boolean;
    failed_checks: DependencyNameToken[];
    problem_variables: string[];
  };
  "auth.signup": Record<never, never>;
  "auth.signin_failed": { reason: SignInFailureReason };
  "auth.verification_sent": Record<never, never>;
  "auth.reset_completed": Record<never, never>;
  /**
   * One line per log call made by the Better Auth library, at the library's
   * own level (warn or error). The text and arguments are dropped.
   */
  "auth.library_log": { code: LibraryLogCode };
  /**
   * Written once per hosted session Stripe returned that the server accepted
   * and is handing to the user — the event name is the whole record. Never
   * for a refusal, a duplicate-active conflict or a URL the server rejected.
   */
  "billing.checkout_created": Record<never, never>;
  "billing.portal_created": Record<never, never>;
  "billing.webhook_processed": {
    event_id: string;
    event_type: string;
    outcome: WebhookOutcomeToken;
  };
  "billing.webhook_failed": {
    reason: WebhookFailureReason;
    event_id?: string;
    event_type?: string;
  };
  /**
   * The configured Price is not the advertised plan, so Checkout was refused
   * before any session was created. `problem` is the reason name only.
   */
  "billing.plan_rejected": { problem: PlanPriceProblemToken };
  "entitlement.denied": {
    surface: EntitlementSurface;
    access: EntitlementAccess;
  };
  "export.created": Record<never, never>;
  "export.too_large": Record<never, never>;
  "export.failed": { code: "GENERATION_FAILED" };
  /**
   * A server function's error boundary answered an unexpected exception with
   * a typed, generic result (issue #34). A handler's own handled outcomes —
   * a VALIDATION or NOT_FOUND envelope — are not failures and write nothing;
   * this is the sanitized error line the SPEC's save-failure row asks for.
   */
  "server_function.failed": { code: ServerFunctionFailureCode };
  "account.deleted": Record<never, never>;
  "migration.completed": { migrations: number; latest: string };
  "migration.failed": { code: MigrationFailureCode; file?: string };
  "backup.completed": Record<never, never>;
  "backup.failed": Record<never, never>;
  /** Boot line replacing #29's plain-text "[billing-clock]" notice. */
  "billing_clock.pinned": Record<never, never>;
  "billing_clock.wall_clock": Record<never, never>;
  /** Last-resort line written when assembling a record threw. */
  "log.serialization_failed": Record<never, never>;
}

export type LogEventName = keyof LogEventFields;

export type FieldRule =
  | { readonly kind: "enum"; readonly values: readonly string[] }
  | { readonly kind: "shape"; readonly pattern: RegExp }
  | {
      readonly kind: "int";
      readonly min: number;
      readonly max: number;
    }
  | { readonly kind: "bool" }
  | {
      readonly kind: "list";
      readonly item: FieldRule;
      readonly maxLength: number;
    }
  | { readonly kind: "optional"; readonly rule: FieldRule };

export type EventSpec = {
  /** Level used unless the caller passes an allowed override. */
  readonly defaultLevel: LogLevel;
  /** Every level this event may legally be written at. */
  readonly levels: readonly LogLevel[];
  readonly fields: Readonly<Record<string, FieldRule>>;
};

// -- Field rules ---------------------------------------------------------- //

/**
 * Stripe event ids (`evt_…`, then letters, digits and underscores) —
 * nothing else may occupy the field: not a customer or subscription id,
 * not a JWT (dots), not an opaque token.
 */
const STRIPE_EVENT_ID = /^evt_[A-Za-z0-9_]{1,80}$/;
/** Stripe event types: lowercase dotted tokens (`customer.subscription.created`). */
const STRIPE_EVENT_TYPE = /^[a-z]+(?:\.[a-z_]+){1,5}$/;
/** Committed application migration file names (`0004_subscription_access_end`). */
const MIGRATION_FILE = /^\d{4}_[a-z0-9_]{1,100}$/;
/** A configuration variable name (`DATABASE_URL`) — never its value. */
const VARIABLE_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;
/** A `VARIABLE_NAME: detail` configuration problem (detail is static text). */
const CONFIG_PROBLEM = /^[A-Z][A-Z0-9_]{1,63}: [^\u0000-\u001F]{1,200}$/;

const enumRule = (values: readonly string[]): FieldRule => ({
  kind: "enum",
  values,
});
const intRule = (min: number, max: number): FieldRule => ({
  kind: "int",
  min,
  max,
});
const boolRule: FieldRule = { kind: "bool" };
const noFields: Readonly<Record<string, FieldRule>> = {};

/**
 * The runtime catalog. `satisfies` keeps every event and field in lockstep
 * with `LogEventFields`.
 */
export const EVENT_SPECS = {
  "http.request": {
    defaultLevel: "info",
    levels: ["info", "warn", "error"],
    fields: {
      route_template: enumRule(ROUTE_TEMPLATES),
      // `OTHER` is the label an unrecognised method is logged under.
      method: enumRule([...HTTP_METHODS, "OTHER"]),
      status: intRule(100, 599),
      status_class: enumRule(["2xx", "3xx", "4xx", "5xx", "other"]),
      duration_ms: intRule(0, 86_400_000),
    },
  },
  "app.started": {
    defaultLevel: "info",
    levels: ["info"],
    fields: {
      digital_enabled: boolRule,
      launch_disabled: boolRule,
      config_problems: {
        kind: "list",
        item: { kind: "shape", pattern: CONFIG_PROBLEM },
        maxLength: 32,
      },
    },
  },
  "readiness.changed": {
    defaultLevel: "info",
    levels: ["info", "warn"],
    fields: {
      ready: boolRule,
      failed_checks: {
        kind: "list",
        item: enumRule(DEPENDENCY_NAMES),
        maxLength: 8,
      },
      problem_variables: {
        kind: "list",
        item: { kind: "shape", pattern: VARIABLE_NAME },
        maxLength: 32,
      },
    },
  },
  "auth.signup": { defaultLevel: "info", levels: ["info"], fields: noFields },
  "auth.signin_failed": {
    defaultLevel: "warn",
    levels: ["warn"],
    fields: { reason: enumRule(SIGN_IN_FAILURE_REASONS) },
  },
  "auth.verification_sent": {
    defaultLevel: "info",
    levels: ["info"],
    fields: noFields,
  },
  "auth.reset_completed": {
    defaultLevel: "info",
    levels: ["info"],
    fields: noFields,
  },
  "auth.library_log": {
    defaultLevel: "warn",
    // The level is the library's own, passed through by the forwarder.
    levels: ["info", "warn", "error"],
    fields: { code: enumRule(LIBRARY_LOG_CODES) },
  },
  "billing.checkout_created": {
    defaultLevel: "info",
    levels: ["info"],
    fields: noFields,
  },
  "billing.portal_created": {
    defaultLevel: "info",
    levels: ["info"],
    fields: noFields,
  },
  "billing.webhook_processed": {
    defaultLevel: "info",
    levels: ["info"],
    fields: {
      event_id: { kind: "shape", pattern: STRIPE_EVENT_ID },
      event_type: { kind: "shape", pattern: STRIPE_EVENT_TYPE },
      outcome: enumRule(WEBHOOK_OUTCOMES),
    },
  },
  "billing.webhook_failed": {
    defaultLevel: "warn",
    levels: ["warn", "error"],
    fields: {
      reason: enumRule(WEBHOOK_FAILURE_REASONS),
      event_id: {
        kind: "optional",
        rule: { kind: "shape", pattern: STRIPE_EVENT_ID },
      },
      event_type: {
        kind: "optional",
        rule: { kind: "shape", pattern: STRIPE_EVENT_TYPE },
      },
    },
  },
  "billing.plan_rejected": {
    defaultLevel: "error",
    levels: ["error"],
    fields: { problem: enumRule(PLAN_PRICE_PROBLEMS) },
  },
  "entitlement.denied": {
    defaultLevel: "warn",
    levels: ["warn"],
    fields: {
      surface: enumRule(ENTITLEMENT_SURFACES),
      access: enumRule(ENTITLEMENT_ACCESS),
    },
  },
  "export.created": {
    defaultLevel: "info",
    levels: ["info"],
    fields: noFields,
  },
  "export.too_large": {
    defaultLevel: "warn",
    levels: ["warn"],
    fields: noFields,
  },
  "export.failed": {
    defaultLevel: "error",
    levels: ["error"],
    fields: { code: enumRule(["GENERATION_FAILED"]) },
  },
  "server_function.failed": {
    defaultLevel: "error",
    levels: ["error"],
    fields: { code: enumRule(SERVER_FUNCTION_FAILURE_CODES) },
  },
  "account.deleted": {
    defaultLevel: "info",
    levels: ["info"],
    fields: noFields,
  },
  "migration.completed": {
    defaultLevel: "info",
    levels: ["info"],
    fields: {
      migrations: intRule(0, 10_000),
      latest: { kind: "shape", pattern: MIGRATION_FILE },
    },
  },
  "migration.failed": {
    defaultLevel: "error",
    levels: ["error"],
    fields: {
      code: enumRule(MIGRATION_FAILURE_CODES),
      file: {
        kind: "optional",
        rule: { kind: "shape", pattern: MIGRATION_FILE },
      },
    },
  },
  "backup.completed": {
    defaultLevel: "info",
    levels: ["info"],
    fields: noFields,
  },
  "backup.failed": {
    defaultLevel: "error",
    levels: ["error"],
    fields: noFields,
  },
  "billing_clock.pinned": {
    defaultLevel: "info",
    levels: ["info"],
    fields: noFields,
  },
  "billing_clock.wall_clock": {
    defaultLevel: "info",
    levels: ["info"],
    fields: noFields,
  },
  "log.serialization_failed": {
    defaultLevel: "error",
    levels: ["error"],
    fields: noFields,
  },
} satisfies Record<LogEventName, EventSpec>;

/** A validated field value: a scalar, or a list of scalars. */
export type FieldValue = LogScalar | LogScalar[];

/** Written in place of a required field whose value failed validation. */
export const INVALID_FIELD = "[invalid]";

/**
 * Validates one raw input against a rule. Returns `undefined` only for an
 * absent optional field; anything else is a scrubbed scalar, a list, or
 * `INVALID_FIELD`.
 */
function validate(rule: FieldRule, raw: unknown): FieldValue | undefined {
  switch (rule.kind) {
    case "optional":
      return raw === undefined ? undefined : validate(rule.rule, raw);
    case "enum":
      return typeof raw === "string" && rule.values.includes(raw)
        ? raw
        : INVALID_FIELD;
    case "shape":
      // A shape-proven string still passes the redactor (capped, scrubbed).
      return typeof raw === "string" && rule.pattern.test(raw)
        ? redactString(raw)
        : INVALID_FIELD;
    case "int":
      return typeof raw === "number" &&
        Number.isInteger(raw) &&
        raw >= rule.min &&
        raw <= rule.max
        ? raw
        : INVALID_FIELD;
    case "bool":
      return typeof raw === "boolean" ? raw : INVALID_FIELD;
    case "list": {
      if (!Array.isArray(raw)) {
        return INVALID_FIELD;
      }
      const items: LogScalar[] = [];
      for (const item of raw.slice(0, rule.maxLength)) {
        const value = validate(rule.item, item);
        if (
          typeof value !== "string" &&
          typeof value !== "number" &&
          typeof value !== "boolean"
        ) {
          continue;
        }
        items.push(value);
      }
      return items;
    }
  }
}

/**
 * The validated view of one event's fields: catalog order, unknown keys
 * dropped, every surviving value a scrubbed scalar.
 */
export function validateEventFields<K extends LogEventName>(
  name: K,
  input: unknown,
): Record<string, FieldValue> {
  const fields: Record<string, FieldValue> = {};
  const source =
    typeof input === "object" && input !== null
      ? (input as Record<string, unknown>)
      : {};
  for (const [key, rule] of Object.entries(EVENT_SPECS[name].fields)) {
    const value = validate(rule, source[key]);
    if (value !== undefined) {
      fields[key] = value;
    }
  }
  return fields;
}

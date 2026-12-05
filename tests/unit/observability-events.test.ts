// The structured log-event catalog (issue #33; AC-16; FR-38; SPEC-002
// §Observability "Logs"/"Metrics"). The catalog is the first redaction
// layer: a field is written only if it is declared AND matches its declared
// shape. These tests pin the contract the emitters rely on — the SPEC event
// names, "no free-text field anywhere", and what validation does to a value
// that is off-shape or unknown.
import { describe, expect, it } from "vitest";

import {
  DEPENDENCY_NAMES,
  EVENT_SPECS,
  INVALID_FIELD,
  PLAN_PRICE_PROBLEMS,
  ROUTE_TEMPLATES,
  validateEventFields,
  type FieldRule,
  type LogEventName,
} from "../../src/server/observability/events";

/** The event names SPEC-002 §Observability "Logs" enumerates, with fields. */
const SPEC_EVENTS = [
  "auth.signup",
  "auth.signin_failed",
  "auth.verification_sent",
  "auth.reset_completed",
  "billing.checkout_created",
  "billing.portal_created",
  "billing.webhook_processed",
  "billing.webhook_failed",
  "entitlement.denied",
  "export.created",
  "account.deleted",
  "migration.completed",
  "migration.failed",
] as const satisfies readonly LogEventName[];

/** The fixed keys every record starts from (logger.ts `baseRecord`). */
const BASE_KEYS = [
  "timestamp",
  "level",
  "event",
  "request_id",
  "mode",
  "route_template",
  "method",
  "status",
  "duration_ms",
];

/** Every rule kind used anywhere in the catalog, nested ones included. */
function allRuleKinds(rule: FieldRule, into = new Set<string>()): Set<string> {
  into.add(rule.kind);
  if (rule.kind === "list") {
    allRuleKinds(rule.item, into);
  }
  if (rule.kind === "optional") {
    allRuleKinds(rule.rule, into);
  }
  return into;
}

describe("event catalog", () => {
  it("contains every event SPEC-002 names, under its exact name", () => {
    for (const name of SPEC_EVENTS) {
      expect(EVENT_SPECS, name).toHaveProperty(name);
    }
  });

  it("reserves the names whose emitters belong to later slices", () => {
    // `account.deleted` left this list when #31's deletion flows landed and
    // were wired to the catalog; `billing.checkout_created` and
    // `billing.portal_created` left it when #33 wired them to #30's merged
    // Checkout and Portal services. Which SPEC names are emitted where is
    // guarded by tests/unit/observability-boundaries.test.ts.
    for (const name of ["backup.completed", "backup.failed"] as const) {
      expect(EVENT_SPECS, name).toHaveProperty(name);
    }
  });

  it("has no free-text field: every field is an enum, a shape, a bounded int, a bool or a list of those", () => {
    const kinds = new Set<string>();
    for (const spec of Object.values(EVENT_SPECS)) {
      for (const rule of Object.values(spec.fields)) {
        allRuleKinds(rule, kinds);
      }
    }
    expect([...kinds].sort()).toEqual([
      "bool",
      "enum",
      "int",
      "list",
      "optional",
      "shape",
    ]);
  });

  it("auth, deletion, checkout, portal and backup events carry NO field at all", () => {
    for (const name of [
      "auth.signup",
      "auth.verification_sent",
      "auth.reset_completed",
      "account.deleted",
      "billing.checkout_created",
      "billing.portal_created",
      "backup.completed",
      "backup.failed",
    ] as const) {
      expect(Object.keys(EVENT_SPECS[name].fields), name).toEqual([]);
    }
  });

  it("the hosted-session events are info-only: one line per session the server hands to the user, and nothing else", () => {
    for (const name of [
      "billing.checkout_created",
      "billing.portal_created",
    ] as const) {
      expect(EVENT_SPECS[name], name).toEqual({
        defaultLevel: "info",
        levels: ["info"],
        fields: {},
      });
    }
  });

  it("a refused plan Price is error-only, with the reason name as its one field", () => {
    expect(EVENT_SPECS["billing.plan_rejected"]).toEqual({
      defaultLevel: "error",
      levels: ["error"],
      fields: { problem: { kind: "enum", values: PLAN_PRICE_PROBLEMS } },
    });
    // Exactly the reasons the billing service can report (`PlanPriceProblem`
    // in src/server/billing/checkout-portal.ts), which it passes to
    // `logEvent` — a token missing here fails that call to compile.
    expect([...PLAN_PRICE_PROBLEMS]).toEqual([
      "malformed",
      "missing",
      "inactive",
      "not_recurring",
      "currency",
      "unit_amount",
      "interval",
      "interval_count",
      "quantity_transform",
    ]);
  });

  it("no event field can overwrite a record's base keys — except the four http.request owns", () => {
    for (const [name, spec] of Object.entries(EVENT_SPECS)) {
      const owned =
        name === "http.request"
          ? ["route_template", "method", "status", "duration_ms"]
          : [];
      const collisions = Object.keys(spec.fields).filter(
        (key) => BASE_KEYS.includes(key) && !owned.includes(key),
      );
      expect(collisions, name).toEqual([]);
    }
  });

  it("declares the default level inside its own allowed levels", () => {
    for (const spec of Object.values(EVENT_SPECS)) {
      expect(spec.levels).toContain(spec.defaultLevel);
    }
  });

  it("uses the dependency names of the readiness registry", () => {
    expect([...DEPENDENCY_NAMES]).toEqual([
      "database",
      "auth",
      "smtp",
      "stripe",
    ]);
  });
});

describe("validateEventFields", () => {
  it("passes declared, well-shaped fields through in catalog order", () => {
    expect(
      validateEventFields("billing.webhook_processed", {
        event_type: "customer.subscription.created",
        event_id: "evt_1Uh3ynFwXsRznfxfc99WiNbe",
        outcome: "applied",
      }),
    ).toEqual({
      event_id: "evt_1Uh3ynFwXsRznfxfc99WiNbe",
      event_type: "customer.subscription.created",
      outcome: "applied",
    });
  });

  it("drops keys the catalog does not declare — even when they look harmless", () => {
    expect(
      validateEventFields("auth.signup", {
        email: "alice.smith@example.com",
        user_id: "usr_123",
        nickname: "BabyAda",
        note: "fed 120ml at 3am",
        0: "indexed",
      } as never),
    ).toEqual({});
  });

  it("writes [invalid] for a required field whose value is off its enum", () => {
    expect(
      validateEventFields("auth.signin_failed", {
        reason: "alice.smith@example.com",
      } as never),
    ).toEqual({ reason: INVALID_FIELD });
    expect(
      validateEventFields("auth.signin_failed", {
        reason: "unknown_email",
      } as never).reason,
    ).toBe(INVALID_FIELD);
  });

  it("never stringifies a value that is not a scalar: an Error, an object, a Headers instance, a URL, a symbol, a bigint", () => {
    const dropped: unknown[] = [
      new Error("connect ECONNREFUSED postgresql://u:pw@db.internal/app"),
      { email: "alice.smith@example.com", password: "pw" },
      ["alice.smith@example.com"],
      new Headers({ authorization: "Bearer abc" }),
      new URL("https://u:pw@example.com/"),
      Symbol("s"),
      () => "x",
      10n,
      null,
    ];
    for (const value of dropped) {
      const out = validateEventFields("http.request", {
        route_template: value,
        method: value,
        status: value,
        status_class: value,
        duration_ms: value,
      });
      expect(Object.values(out), String(typeof value)).toEqual(
        Array(5).fill(INVALID_FIELD),
      );
    }
  });

  it("accepts a plan-rejection reason only from the fixed set — never a value or a Stripe identifier", () => {
    const problem = (raw: unknown) =>
      validateEventFields("billing.plan_rejected", { problem: raw }).problem;
    for (const token of PLAN_PRICE_PROBLEMS) {
      expect(problem(token), token).toBe(token);
    }
    for (const raw of [
      "usd", // the rejected currency
      "5000", // the rejected amount
      "price_test_monthly_sgd5",
      "cus_1Uh3ynFwXsRznfx",
      "alice.smith@example.com",
      "Currency", // a token in another case
      "currency ",
      "",
      null,
      undefined,
      42,
      { currency: "usd" },
    ]) {
      expect(problem(raw), String(raw)).toBe(INVALID_FIELD);
    }
  });

  it("accepts a sign-in failure reason only from the closed, non-disclosing set", () => {
    for (const reason of [
      "invalid_credentials",
      "email_not_verified",
      "rate_limited",
      "error",
    ]) {
      expect(
        validateEventFields("auth.signin_failed", { reason }).reason,
        reason,
      ).toBe(reason);
    }
    for (const reason of [
      "unknown_email",
      "wrong_password",
      "account_locked",
      "password=hunter2",
    ]) {
      expect(
        validateEventFields("auth.signin_failed", { reason } as never).reason,
        reason,
      ).toBe(INVALID_FIELD);
    }
  });

  it("accepts an event id only in the Stripe `evt_` shape — a token or email never passes", () => {
    const base = {
      event_type: "invoice.paid",
      outcome: "paid",
    };
    const bad = [
      "Kq0zX9abcdefghijklmnopqrstuvwxyz", // an opaque verification token
      "alice.smith@example.com",
      "cus_1Uh3ynFwXsRznfx", // a customer id is not an event id
      "evt_", // empty body
      "evt_1Uh3yn failed",
      "evt_1Uh3yn\nforged",
      "",
    ];
    for (const event_id of bad) {
      expect(
        validateEventFields("billing.webhook_processed", { event_id, ...base })
          .event_id,
        JSON.stringify(event_id),
      ).toBe(INVALID_FIELD);
    }
    expect(
      validateEventFields("billing.webhook_processed", {
        event_id: "evt_1Uh3ynFwXsRznfxfc99WiNbe",
        ...base,
      }).event_id,
    ).toBe("evt_1Uh3ynFwXsRznfxfc99WiNbe");
    // Locally signed fixtures name events with underscores; the shape must
    // not discard them (found by the integration log-capture run).
    expect(
      validateEventFields("billing.webhook_processed", {
        event_id: "evt_created_f4d9baa2",
        ...base,
      }).event_id,
    ).toBe("evt_created_f4d9baa2");
  });

  it("accepts an event type only as lowercase dotted tokens", () => {
    const valid = (event_type: string) =>
      validateEventFields("billing.webhook_processed", {
        event_id: "evt_1",
        event_type,
        outcome: "paid",
      }).event_type;
    expect(valid("customer.subscription.deleted")).toBe(
      "customer.subscription.deleted",
    );
    for (const event_type of [
      "customer.subscription.created customer.updated",
      "Customer.Subscription.Created",
      '{"object":{}}',
      "customer@internal",
    ]) {
      expect(valid(event_type), event_type).toBe(INVALID_FIELD);
    }
  });

  it("still scrubs a shape-proven string (the redactor runs behind the shape)", () => {
    // The CONFIG_PROBLEM shape admits static detail text; a detail that
    // somehow carried an address still loses it.
    const out = validateEventFields("app.started", {
      digital_enabled: true,
      launch_disabled: false,
      config_problems: [
        "DATABASE_URL: not set",
        "SMTP_HOST: unreachable, contact ops@example.com",
      ],
    });
    expect(out.config_problems).toEqual([
      "DATABASE_URL: not set",
      "SMTP_HOST: unreachable, contact [redacted-email]",
    ]);
  });

  it("rejects a variable name that is not one (a value never occupies the field)", () => {
    const out = validateEventFields("readiness.changed", {
      ready: false,
      failed_checks: ["database"],
      problem_variables: [
        "DATABASE_URL",
        "postgres://app:pw@db.internal/toddlebook",
      ],
    });
    expect(out.problem_variables).toEqual(["DATABASE_URL", INVALID_FIELD]);
  });

  it("bounds integers and rejects non-integers, NaN and non-numbers", () => {
    const one = (status: unknown) =>
      validateEventFields("http.request", {
        route_template: "/",
        method: "GET",
        status,
        status_class: "2xx",
        duration_ms: 1,
      }).status;
    expect(one(200)).toBe(200);
    expect(one(599)).toBe(599);
    for (const status of [99, 600, 200.5, Number.NaN, "200", null]) {
      expect(one(status), String(status)).toBe(INVALID_FIELD);
    }
  });

  it("marks the invalid items of a list and caps its length", () => {
    const out = validateEventFields("readiness.changed", {
      ready: false,
      failed_checks: ["database", "stripe", "email", "", "auth"],
      problem_variables: Array.from({ length: 50 }, (_, i) => `VAR_${i}`),
    });
    expect(out.failed_checks).toEqual([
      "database",
      "stripe",
      INVALID_FIELD,
      INVALID_FIELD,
      "auth",
    ]);
    expect((out.problem_variables as unknown[]).length).toBe(32);
    expect(
      validateEventFields("readiness.changed", {
        ready: false,
        failed_checks: "database",
        problem_variables: [],
      }).failed_checks,
    ).toEqual(INVALID_FIELD);
  });

  it("omits an absent optional field and marks a present-but-invalid one", () => {
    expect(
      validateEventFields("billing.webhook_failed", {
        reason: "invalid_signature",
      }),
    ).toEqual({ reason: "invalid_signature" });
    expect(
      validateEventFields("billing.webhook_failed", {
        reason: "invalid_signature",
        event_id: undefined,
      }),
    ).toEqual({ reason: "invalid_signature" });
    expect(
      validateEventFields("billing.webhook_failed", {
        reason: "invalid_signature",
        event_id: "Bearer abc.def.ghi",
      }),
    ).toEqual({ reason: "invalid_signature", event_id: INVALID_FIELD });
  });

  it("treats a non-object input as every required field missing its shape", () => {
    for (const input of [null, undefined, "x", 42, new Error("pw=leak")]) {
      expect(validateEventFields("entitlement.denied", input)).toEqual({
        surface: INVALID_FIELD,
        access: INVALID_FIELD,
      });
    }
  });

  it("only knows the closed route-template set", () => {
    expect(ROUTE_TEMPLATES).toContain("other");
    expect(ROUTE_TEMPLATES).toContain("/app/billing");
    expect(ROUTE_TEMPLATES).not.toContain("/reset-password/*");
    const template = (route_template: unknown) =>
      validateEventFields("http.request", {
        route_template,
        method: "GET",
        status: 200,
        status_class: "2xx",
        duration_ms: 1,
      }).route_template;
    expect(template("/app/logs/$date")).toBe("/app/logs/$date");
    expect(template("/app/logs/2026-12-04")).toBe(INVALID_FIELD);
    expect(
      template("/reset-password?token=Kq0zX9abcdefghijklmnopqrstuvwxyz"),
    ).toBe(INVALID_FIELD);
  });
});

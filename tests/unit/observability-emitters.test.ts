// Structured events at the emitters that need no database (issue #33;
// AC-16; FR-38; FR-40/FR-43; SPEC §Observability "Logs"). The deep paths
// that need a real account/subscription (sign-up hook, verification mail,
// a processed webhook, an export body) are driven against a disposable
// PostgreSQL by tests/integration/observability.test.ts; what is provable
// without one is pinned here:
//
// - the ONE classification behind both the sign-in envelope and its log
//   reason code (a failed sign-in never states whether the email exists);
// - the boot line and the readiness-transition line;
// - the webhook and export handlers' gate outcomes: which ones are events,
//   and that a self-host instance writes no billing event even when probed.
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { classifyAuthFailure } from "../../src/server/auth/auth-failure";
import {
  resetLogSink,
  setLogSink,
} from "../../src/server/observability/logger";
import {
  emitStartupEvent,
  logReadinessChange,
} from "../../src/server/observability/signals";
import type { CheckResult, DigitalReadiness } from "../../src/server/readiness";

// Server-start registration parity with the production handler graphs.
import "../../src/server/db/register-database-check";
import "../../src/server/auth/register-checks";
import "../../src/server/billing/register-checks";

// The two handlers load the billing clock, whose `billing_clock.*` boot
// event fires on import — before any beforeEach runs. A sink has to be in
// place first, or that one line goes to the real stdout.
setLogSink(() => {});
const { handleExportRequest } =
  await import("../../src/server/handlers/export");
const { handleStripeWebhookRequest } =
  await import("../../src/server/handlers/stripe-webhook");

let lines: string[];
const parsed = () =>
  lines.map((line) => JSON.parse(line) as Record<string, unknown>);
const events = () =>
  parsed().filter((record) => record.event !== "http.request");

beforeEach(() => {
  lines = [];
  setLogSink((line) => {
    lines.push(line);
  });
});

afterEach(() => {
  resetLogSink();
  for (const name of [
    "DEPLOYMENT_MODE",
    "CLOUD_APP_ENABLED",
    "DATABASE_URL",
    "AUTH_SECRET",
    "APP_URL",
    "SMTP_HOST",
    "SMTP_PORT",
    "SMTP_USER",
    "SMTP_PASSWORD",
    "STRIPE_SECRET_KEY",
    "STRIPE_WEBHOOK_SECRET",
    "STRIPE_PRICE_ID",
  ]) {
    delete process.env[name];
  }
});

describe("sign-in failure classification (one mapping for envelope and log)", () => {
  it("maps an unknown email and a wrong password to the SAME class", () => {
    // Better Auth answers both with INVALID_EMAIL_OR_PASSWORD.
    expect(classifyAuthFailure("INVALID_EMAIL_OR_PASSWORD")).toBe(
      "invalid_credentials",
    );
    expect(classifyAuthFailure("UNAUTHORIZED")).toBe("invalid_credentials");
  });

  it("names only the unverified state and an unspecific error", () => {
    expect(classifyAuthFailure("EMAIL_NOT_VERIFIED")).toBe(
      "email_not_verified",
    );
    expect(classifyAuthFailure("FORBIDDEN")).toBe("email_not_verified");
    for (const statusName of [
      undefined,
      "INTERNAL_SERVER_ERROR",
      "USER_ALREADY_EXISTS",
      "alice.smith@example.com",
      "INVALID_EMAIL_OR_PASSWORD password=hunter2",
    ]) {
      expect(classifyAuthFailure(statusName), String(statusName)).toBe("error");
    }
    // A numeric HTTP status is never a symbolic name.
    expect(classifyAuthFailure(401 as unknown as string)).toBe("error");
  });

  it("exposes no class that could state account existence", () => {
    const classes = new Set(
      [
        "UNAUTHORIZED",
        "INVALID_EMAIL_OR_PASSWORD",
        "FORBIDDEN",
        "EMAIL_NOT_VERIFIED",
        "x",
      ].map(classifyAuthFailure),
    );
    expect([...classes].sort()).toEqual([
      "email_not_verified",
      "error",
      "invalid_credentials",
    ]);
  });
});

describe("boot line (app.started)", () => {
  it("names the mode, the launch flags and the configuration problems by VARIABLE name", () => {
    delete (globalThis as { __toddlebook_app_started__?: boolean })
      .__toddlebook_app_started__;
    Object.assign(process.env, {
      DEPLOYMENT_MODE: "cloud",
      CLOUD_APP_ENABLED: "true",
      AUTH_SECRET: "CANARY-auth-secret-value",
      APP_URL: "https://toddlebook.example",
    });
    emitStartupEvent();
    expect(lines).toHaveLength(1);
    expect(parsed()[0]).toMatchObject({
      level: "info",
      event: "app.started",
      mode: "cloud",
      request_id: null,
      digital_enabled: true,
      launch_disabled: false,
      config_problems: [
        "DATABASE_URL: not set",
        "SMTP_HOST: not set",
        "SMTP_PORT: not set",
        "SMTP_USER: not set",
        "SMTP_PASSWORD: not set",
        "STRIPE_SECRET_KEY: not set",
        "STRIPE_WEBHOOK_SECRET: not set",
        "STRIPE_PRICE_ID: not set",
      ],
    });
    // The one variable that IS set contributed its name — never its value.
    expect(lines[0]).not.toContain("CANARY");
    expect(lines[0]).not.toContain("toddlebook.example");
  });

  it("reads an unknown mode as unknown and never logs its raw value", () => {
    delete (globalThis as { __toddlebook_app_started__?: boolean })
      .__toddlebook_app_started__;
    process.env.DEPLOYMENT_MODE = "alice.smith@example.com";
    emitStartupEvent();
    expect(parsed()[0]).toMatchObject({
      mode: "unknown",
      digital_enabled: false,
      launch_disabled: false,
      config_problems: [
        'DEPLOYMENT_MODE: unknown value; must be "cloud" or "selfhost"; the digital surface is disabled',
      ],
    });
    expect(lines[0]).not.toContain("alice.smith");
  });

  it("is written once per process, whatever the environment becomes later", () => {
    delete (globalThis as { __toddlebook_app_started__?: boolean })
      .__toddlebook_app_started__;
    emitStartupEvent();
    process.env.DEPLOYMENT_MODE = "selfhost";
    emitStartupEvent();
    expect(lines).toHaveLength(1);
    expect(parsed()[0]).toMatchObject({ mode: "unknown" });
  });
});

describe("readiness transitions (readiness.changed)", () => {
  const check = (name: string, status: CheckResult["status"]): CheckResult => ({
    name,
    status,
    detail: `detail text for ${name} (never logged)`,
  });
  const state = (
    ready: boolean,
    checks: CheckResult[],
    variables: string[] = [],
    mode: DigitalReadiness["mode"] = "selfhost",
  ): DigitalReadiness => ({
    mode,
    digitalEnabled: mode !== null,
    launchDisabled: false,
    configValid: ready,
    ready,
    problems: variables.map((variable) => ({ variable, detail: "not set" })),
    checks,
  });
  const healthy = [check("database", "ok"), check("auth", "ok")];

  it("writes the first evaluation, then only changes", () => {
    logReadinessChange(state(true, healthy));
    expect(parsed()).toHaveLength(1);
    expect(parsed()[0]).toMatchObject({
      level: "info",
      event: "readiness.changed",
      ready: true,
      failed_checks: [],
      problem_variables: [],
    });
    // The same outcome again: silent — even if a detail text changed.
    const same = state(true, [
      { ...healthy[0]!, detail: "a different detail text" },
      healthy[1]!,
    ]);
    logReadinessChange(same);
    logReadinessChange(same);
    expect(parsed()).toHaveLength(1);
  });

  it("names the failed checks and the offending variables on a 200 → 503 flip", () => {
    logReadinessChange(state(true, healthy));
    logReadinessChange(
      state(
        false,
        [check("database", "fail"), check("auth", "uninitialized")],
        ["DATABASE_URL"],
      ),
    );
    expect(parsed().at(-1)).toMatchObject({
      level: "warn",
      ready: false,
      failed_checks: ["database", "auth"],
      problem_variables: ["DATABASE_URL"],
    });
    expect(lines.join()).not.toContain("detail text");
  });

  it("reports a new failure reason as a change even when it stayed not ready", () => {
    logReadinessChange(state(false, [check("database", "fail")]));
    logReadinessChange(state(false, [check("database", "fail")]));
    logReadinessChange(
      state(
        false,
        [check("database", "fail"), check("stripe", "fail")],
        [],
        "cloud",
      ),
    );
    expect(parsed().map((record) => record.failed_checks)).toEqual([
      ["database"],
      ["database", "stripe"],
    ]);
  });
});

describe("webhook endpoint outcomes (no database)", () => {
  it("405 is not a webhook failure event", async () => {
    const response = await handleStripeWebhookRequest({
      method: "GET",
      headers: new Headers(),
      rawBody: "",
    });
    expect(response.status).toBe(405);
    expect(events()).toEqual([]);
  });

  it("self-host answers 404 and writes NO billing event, even when probed with a payload", async () => {
    process.env.DEPLOYMENT_MODE = "selfhost";
    const response = await handleStripeWebhookRequest({
      method: "POST",
      headers: new Headers({ "stripe-signature": "t=1,v1=deadbeef" }),
      rawBody: JSON.stringify({
        id: "evt_probe",
        type: "customer.subscription.created",
        data: { object: { customer_email: "alice.smith@example.com" } },
      }),
    });
    expect(response.status).toBe(404);
    expect(events()).toEqual([]);
    expect(lines.join()).not.toContain("alice.smith");
  });

  it("launch-disabled cloud answers 404 without a billing event", async () => {
    process.env.DEPLOYMENT_MODE = "cloud";
    const response = await handleStripeWebhookRequest({
      method: "POST",
      headers: new Headers(),
      rawBody: "{}",
    });
    expect(response.status).toBe(404);
    expect(events()).toEqual([]);
  });

  it("a launch-enabled cloud that is not ready answers 503 — the retryable failure the alert counts", async () => {
    Object.assign(process.env, {
      DEPLOYMENT_MODE: "cloud",
      CLOUD_APP_ENABLED: "true",
      AUTH_SECRET: "CANARY-auth-secret-value",
      APP_URL: "https://toddlebook.example",
      SMTP_HOST: "smtp.internal.example",
      SMTP_PORT: "587",
      SMTP_USER: "CANARY-smtp-user",
      SMTP_PASSWORD: "CANARY-smtp-password",
      STRIPE_SECRET_KEY: "sk_test_CANARYstripekey",
      STRIPE_WEBHOOK_SECRET: "whsec_CANARYwebhooksecret",
      STRIPE_PRICE_ID: "price_CANARYprice",
      // DATABASE_URL deliberately absent: the database check fails.
    });
    const response = await handleStripeWebhookRequest({
      method: "POST",
      headers: new Headers({ "stripe-signature": "t=1,v1=deadbeef" }),
      rawBody: JSON.stringify({
        id: "evt_probe",
        type: "invoice.payment_failed",
        data: { object: { customer: "cus_CANARYcustomer", card: "4242" } },
      }),
    });
    expect(response.status).toBe(503);
    expect(events()).toEqual([
      {
        timestamp: expect.any(String),
        level: "error",
        event: "billing.webhook_failed",
        request_id: null,
        mode: "cloud",
        route_template: null,
        method: null,
        status: null,
        duration_ms: null,
        reason: "surface_not_ready",
      },
    ]);
    // Neither a configuration value nor a payload value reaches the line.
    for (const canary of [
      "CANARY",
      "smtp.internal",
      "toddlebook.example",
      "evt_probe",
      "invoice.payment_failed",
      "cus_",
      "4242",
    ]) {
      expect(lines.join(), canary).not.toContain(canary);
    }
  });
});

describe("export endpoint outcomes (no database)", () => {
  it("405, the 503 gate and the 404 gate are request statuses, not export events", async () => {
    expect((await handleExportRequest("POST", new Headers())).status).toBe(405);
    expect((await handleExportRequest("GET", new Headers())).status).toBe(503);
    process.env.DEPLOYMENT_MODE = "cloud";
    expect((await handleExportRequest("GET", new Headers())).status).toBe(404);
    expect(events()).toEqual([]);
  });
});

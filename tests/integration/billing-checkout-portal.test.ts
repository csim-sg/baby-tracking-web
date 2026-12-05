// Integration tests for cloud Checkout, Billing Portal, return verification,
// duplicate-active Portal routing, the fail-closed plan Price gate, and
// self-host 404 isolation (issue #30; AC-09, AC-10, AC-11, AC-12; FR-06,
// FR-26, FR-28, FR-29, FR-31, FR-32, FR-34).
//
// Skipped unless TEST_DATABASE_URL points at a disposable PostgreSQL 16 with
// the migrated schema. Exercises the REAL `stripe@23.2.0` SDK over local HTTP
// against a mock Stripe API server via `STRIPE_API_BASE` — zero Stripe SDK
// stubs, zero external network calls, full wire-level request assertions.
//
// The services' structured log lines (issue #33; FR-38) are captured from the
// sink: one `billing.checkout_created` / `billing.portal_created` per hosted
// session the server hands over, inside the scope of the request that asked;
// a refused plan Price as one `billing.plan_rejected`; and no line at all for
// a refusal, a conflict or a session Stripe created but the server rejected.
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

import type { BillingStripeGateway } from "../../src/server/billing/checkout-portal";
import { CLOUD_PLAN_PRICE } from "../../src/server/billing/plan-contract";
import {
  resetLogSink,
  runWithRequestContext,
  setLogSink,
} from "../../src/server/observability/logger";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const describeDb = TEST_DATABASE_URL ? describe : describe.skip;

const SERVER_PRICE_ID = "price_test_monthly_sgd5";
const APP_ORIGIN = "https://127.0.0.1:4173";

/** A Stripe Price object exactly matching the plan contract. */
function planPrice(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: SERVER_PRICE_ID,
    object: "price",
    active: true,
    billing_scheme: "per_unit",
    currency: CLOUD_PLAN_PRICE.currency,
    product: "prod_test_cloud_plan",
    recurring: {
      interval: CLOUD_PLAN_PRICE.interval,
      interval_count: CLOUD_PLAN_PRICE.intervalCount,
      usage_type: "licensed",
      trial_period_days: null,
    },
    tiers_mode: null,
    transform_quantity: null,
    type: "recurring",
    unit_amount: CLOUD_PLAN_PRICE.unitAmount,
    unit_amount_decimal: String(CLOUD_PLAN_PRICE.unitAmount),
    ...overrides,
  };
}

type RecordedRequest = {
  method: string;
  path: string;
  body: string;
  params: URLSearchParams;
};

type MockStripeState = {
  requests: RecordedRequest[];
  prices: Map<string, Record<string, unknown>>;
  checkoutSessions: Map<string, Record<string, unknown>>;
  subscriptions: Map<string, Record<string, unknown>>;
  portalConfigs: Array<Record<string, unknown>>;
  nextSessionSeq: number;
  nextPortalSeq: number;
  nextConfigSeq: number;
  failNextPriceRetrieve: boolean;
  failNextCheckoutCreate: boolean;
  failNextPortalCreate: boolean;
  failNextRetrieve: boolean;
};

function createMockStripeState(): MockStripeState {
  return {
    requests: [],
    prices: new Map([[SERVER_PRICE_ID, planPrice()]]),
    checkoutSessions: new Map(),
    subscriptions: new Map(),
    portalConfigs: [],
    nextSessionSeq: 1,
    nextPortalSeq: 1,
    nextConfigSeq: 1,
    failNextPriceRetrieve: false,
    failNextCheckoutCreate: false,
    failNextPortalCreate: false,
    failNextRetrieve: false,
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function startMockStripeServer(state: MockStripeState): Promise<{
  server: Server;
  baseUrl: string;
}> {
  return new Promise((resolve) => {
    let baseUrl = "";
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", baseUrl || "http://127.0.0.1");
      const method = req.method ?? "GET";
      const body = await readBody(req);
      const params = new URLSearchParams(body);
      state.requests.push({ method, path: url.pathname, body, params });

      const json = (status: number, payload: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };

      // POST /v1/checkout/sessions
      if (method === "POST" && url.pathname === "/v1/checkout/sessions") {
        if (state.failNextCheckoutCreate) {
          state.failNextCheckoutCreate = false;
          return json(503, { error: { message: "Stripe unavailable" } });
        }
        const suffix = `${String(state.nextSessionSeq++).padStart(4, "0")}_${randomUUID().slice(0, 8)}`;
        const id = `cs_test_mock_${suffix}`;
        const customer = params.get("customer") ?? `cus_mock_${suffix}`;
        const subId = `sub_mock_${suffix}`;
        const price = params.get("line_items[0][price]") ?? SERVER_PRICE_ID;
        const periodEnd = Math.floor(Date.now() / 1000) + 30 * 86400;
        const subObj = {
          id: subId,
          object: "subscription",
          customer,
          status: "active",
          cancel_at_period_end: false,
          items: {
            data: [{ current_period_end: periodEnd, price: { id: price } }],
          },
        };
        const sessionObj = {
          id,
          object: "checkout.session",
          mode: params.get("mode"),
          status: "complete",
          payment_status: "paid",
          customer,
          client_reference_id: params.get("client_reference_id"),
          metadata: {
            ...(params.get("metadata[userId]")
              ? { userId: params.get("metadata[userId]") }
              : {}),
          },
          subscription: subObj,
          url: `${baseUrl}/hosted/checkout/${id}`,
        };
        state.subscriptions.set(subId, subObj);
        state.checkoutSessions.set(id, sessionObj);
        return json(200, sessionObj);
      }

      // GET /v1/checkout/sessions/:id
      const sessionMatch = url.pathname.match(/^\/v1\/checkout\/sessions\/(.+)$/);
      if (method === "GET" && sessionMatch) {
        if (state.failNextRetrieve) {
          state.failNextRetrieve = false;
          return json(503, { error: { message: "Stripe unavailable" } });
        }
        const id = decodeURIComponent(sessionMatch[1] as string);
        const found = state.checkoutSessions.get(id);
        if (!found) {
          return json(404, {
            error: {
              type: "invalid_request_error",
              code: "resource_missing",
              message: `No such checkout.session: '${id}'`,
            },
          });
        }
        return json(200, found);
      }

      // GET /v1/prices/:id
      const priceMatch = url.pathname.match(/^\/v1\/prices\/(.+)$/);
      if (method === "GET" && priceMatch) {
        if (state.failNextPriceRetrieve) {
          state.failNextPriceRetrieve = false;
          return json(503, { error: { message: "Stripe unavailable" } });
        }
        const id = decodeURIComponent(priceMatch[1] as string);
        const found = state.prices.get(id);
        if (!found) {
          return json(404, {
            error: {
              type: "invalid_request_error",
              code: "resource_missing",
              message: `No such price: '${id}'`,
            },
          });
        }
        return json(200, found);
      }

      // GET /v1/subscriptions/:id
      const subMatch = url.pathname.match(/^\/v1\/subscriptions\/(.+)$/);
      if (method === "GET" && subMatch) {
        const id = decodeURIComponent(subMatch[1] as string);
        const found = state.subscriptions.get(id);
        if (!found) {
          return json(404, {
            error: {
              type: "invalid_request_error",
              code: "resource_missing",
              message: `No such subscription: '${id}'`,
            },
          });
        }
        return json(200, found);
      }

      // GET /v1/billing_portal/configurations
      if (
        method === "GET" &&
        url.pathname === "/v1/billing_portal/configurations"
      ) {
        return json(200, {
          object: "list",
          data: state.portalConfigs,
          has_more: false,
        });
      }

      // POST /v1/billing_portal/configurations
      if (
        method === "POST" &&
        url.pathname === "/v1/billing_portal/configurations"
      ) {
        const id = `bpc_test_${state.nextConfigSeq++}`;
        const cfg = {
          id,
          object: "billing_portal.configuration",
          active: true,
          metadata: {
            toddlebook_portal_policy:
              params.get("metadata[toddlebook_portal_policy]") ?? "",
          },
          features: {
            invoice_history: {
              enabled:
                params.get("features[invoice_history][enabled]") === "true",
            },
            payment_method_update: {
              enabled:
                params.get("features[payment_method_update][enabled]") ===
                "true",
            },
            subscription_cancel: {
              enabled:
                params.get("features[subscription_cancel][enabled]") === "true",
              mode: params.get("features[subscription_cancel][mode]"),
              proration_behavior: params.get(
                "features[subscription_cancel][proration_behavior]",
              ),
            },
            subscription_update: {
              enabled:
                params.get("features[subscription_update][enabled]") === "true",
            },
            subscription_pause: {
              enabled:
                params.get("features[subscription_pause][enabled]") === "true",
            },
          },
        };
        state.portalConfigs.push(cfg);
        return json(200, cfg);
      }

      // POST /v1/billing_portal/sessions
      if (method === "POST" && url.pathname === "/v1/billing_portal/sessions") {
        if (state.failNextPortalCreate) {
          state.failNextPortalCreate = false;
          return json(503, { error: { message: "Stripe unavailable" } });
        }
        const id = `bps_test_${state.nextPortalSeq++}`;
        return json(200, {
          id,
          object: "billing_portal.session",
          customer: params.get("customer"),
          configuration: params.get("configuration"),
          return_url: params.get("return_url"),
          url: `${baseUrl}/hosted/portal/${id}`,
        });
      }

      return json(404, { error: { message: `Unhandled mock route ${method} ${url.pathname}` } });
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve({ server, baseUrl });
    });
  });
}

describeDb(
  "Cloud Checkout, Portal, ownership verification & self-host 404 (issue #30)",
  () => {
    let pool: Pool;
    let mockServer: Server;
    let mockBaseUrl: string;
    const mockState = createMockStripeState();

    // Dynamic imports after setting STRIPE_API_BASE to the local mock server.
    let getBillingStatusForUser: typeof import("../../src/server/billing/checkout-portal").getBillingStatusForUser;
    let createCheckoutSessionForUser: typeof import("../../src/server/billing/checkout-portal").createCheckoutSessionForUser;
    let createPortalSessionForUser: typeof import("../../src/server/billing/checkout-portal").createPortalSessionForUser;
    let verifyCheckoutReturnForUser: typeof import("../../src/server/billing/checkout-portal").verifyCheckoutReturnForUser;
    let requireCareAccess: typeof import("../../src/server/billing/entitlement").requireCareAccess;

    // -- the structured lines the services write (issue #33) ---------------- //
    //
    // Captured from the sink. The service is called directly, so a line is
    // outside any request scope (`request_id` null) unless a test opens one
    // with `runWithRequestContext`, as the middleware does in production.
    let lines: string[];
    const records = () =>
      lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const eventsOf = (name: string) =>
      records().filter((record) => record.event === name);
    /** A hosted session the server handed to the user — the only two events that say so. */
    const sessionEvents = () =>
      records().filter((record) =>
        ["billing.checkout_created", "billing.portal_created"].includes(
          String(record.event),
        ),
      );
    /** The fixed keys every record starts from, in order (logger.ts `baseRecord`). */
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
    /** A record as the logger writes it outside a request: the base keys, then `fields`. */
    const recordOf = (
      level: string,
      event: string,
      fields: Record<string, unknown> = {},
    ) => ({
      timestamp: expect.any(String),
      level,
      event,
      request_id: null,
      mode: "cloud",
      route_template: null,
      method: null,
      status: null,
      duration_ms: null,
      ...fields,
    });
    /** The scope the request-logging middleware opens for a POST server function. */
    const REQUEST = {
      requestId: "0f8a9b3c-5d2e-4f60-9a71-2b3c4d5e6f70",
      routeTemplate: "/_serverFn/$id",
      method: "POST",
    } as const;
    /** Every account this file creates, so no line can be shown to name one. */
    const accountIds: string[] = [];

    async function insertUser(
      label: string,
      emailVerified = true,
    ): Promise<{ id: string; email: string; emailVerified: boolean }> {
      const id = randomUUID();
      const email = `${label}.${randomUUID()}@checkout.test.example`;
      accountIds.push(id);
      await pool.query(
        `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, now(), now())`,
        [id, label, email, emailVerified],
      );
      return { id, email, emailVerified };
    }

    async function insertMirror(row: {
      userId: string;
      customerId: string;
      subscriptionId: string | null;
      status: string;
      periodEnd?: Date | null;
      cancelAtPeriodEnd?: boolean;
      paymentFailedAt?: Date | null;
      accessEndAt?: Date | null;
    }) {
      await pool.query(
        `INSERT INTO "subscription"
          ("user_id", "stripe_customer_id", "stripe_subscription_id", "price_id",
           "status", "current_period_end", "cancel_at_period_end",
           "payment_failed_at", "access_end_at", "created_at", "updated_at")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now(), now())`,
        [
          row.userId,
          row.customerId,
          row.subscriptionId,
          SERVER_PRICE_ID,
          row.status,
          row.periodEnd ?? new Date(Date.now() + 30 * 86400 * 1000),
          row.cancelAtPeriodEnd ?? false,
          row.paymentFailedAt ?? null,
          row.accessEndAt ?? null,
        ],
      );
    }

    beforeAll(async () => {
      // The service module loads the billing clock, whose boot event fires
      // on import — before any beforeEach. A sink has to be in place first,
      // or that one line goes to the real stdout.
      lines = [];
      setLogSink((line) => {
        lines.push(line);
      });

      const started = await startMockStripeServer(mockState);
      mockServer = started.server;
      mockBaseUrl = started.baseUrl;

      process.env.DATABASE_URL = TEST_DATABASE_URL;
      process.env.AUTH_SECRET =
        "integration-test-secret-not-a-real-secret-0123456789";
      process.env.APP_URL = APP_ORIGIN;
      process.env.DEPLOYMENT_MODE = "cloud";
      process.env.CLOUD_APP_ENABLED = "true";
      process.env.SMTP_HOST = "127.0.0.1";
      process.env.SMTP_PORT = "1025";
      process.env.SMTP_USER = "integration";
      process.env.SMTP_PASSWORD = "integration";
      process.env.STRIPE_SECRET_KEY = "sk_test_not_a_real_key_30";
      process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_local_30";
      process.env.STRIPE_PRICE_ID = SERVER_PRICE_ID;
      process.env.STRIPE_API_BASE = mockBaseUrl;
      delete process.env.STRIPE_PORTAL_CONFIGURATION_ID;

      // Clear any cached singleton Stripe client from earlier test files.
      delete (
        globalThis as typeof globalThis & {
          __toddlebook_stripe_client__?: unknown;
        }
      ).__toddlebook_stripe_client__;

      pool = new Pool({ connectionString: TEST_DATABASE_URL });
      const mod = await import("../../src/server/billing/checkout-portal");
      getBillingStatusForUser = mod.getBillingStatusForUser;
      createCheckoutSessionForUser = mod.createCheckoutSessionForUser;
      createPortalSessionForUser = mod.createPortalSessionForUser;
      verifyCheckoutReturnForUser = mod.verifyCheckoutReturnForUser;
      const ent = await import("../../src/server/billing/entitlement");
      requireCareAccess = ent.requireCareAccess;
    });

    beforeEach(() => {
      lines = [];
      mockState.requests.length = 0;
      mockState.prices.clear();
      mockState.prices.set(SERVER_PRICE_ID, planPrice());
      mockState.failNextPriceRetrieve = false;
      process.env.DEPLOYMENT_MODE = "cloud";
      process.env.CLOUD_APP_ENABLED = "true";
      process.env.STRIPE_PRICE_ID = SERVER_PRICE_ID;
      process.env.STRIPE_SECRET_KEY = "sk_test_not_a_real_key_30";
      process.env.STRIPE_API_BASE = mockBaseUrl;
    });

    afterEach(() => {
      // Whatever event a line is, it names no account, address, session,
      // customer, subscription, Price, Stripe event or configuration object,
      // and no hosted URL (FR-38). Swept after every test in this file.
      const text = lines.join("\n");
      expect(text).not.toMatch(
        /\b(cus|sub|cs|price|evt|prod|bpc|bps)_[A-Za-z0-9]/,
      );
      expect(text).not.toContain("@");
      expect(text).not.toContain("checkout.test.example");
      expect(text).not.toMatch(/hosted\/|127\.0\.0\.1|https?:/);
      for (const id of accountIds) {
        expect(text, `line names account ${id}`).not.toContain(id);
      }
    });

    afterAll(async () => {
      resetLogSink();
      await pool?.end();
      await new Promise<void>((resolve) => mockServer?.close(() => resolve()));
    });

    it("creates hosted Checkout with server SGD 5 price and user binding, rejects foreign session, activates owner on verified return (AC-09/AC-11; FR-28)", async () => {
      const userA = await insertUser("owner-a");
      const userB = await insertUser("owner-b");

      // Before Checkout: billing_only, care denied.
      const beforeStatus = await getBillingStatusForUser(userA);
      expect(beforeStatus.ok).toBe(true);
      if (beforeStatus.ok) {
        expect(beforeStatus.data.accessKind).toBe("billing_only");
        expect(beforeStatus.data.checkoutAvailable).toBe(true);
        expect(beforeStatus.data.portalAvailable).toBe(false);
      }
      const careBefore = await requireCareAccess(userA.id);
      expect(careBefore?.ok).toBe(false);
      if (careBefore && !careBefore.ok) {
        expect(careBefore.error.code).toBe("PAYMENT_REQUIRED");
      }

      // Forged client parameters are rejected before Stripe is ever called.
      const forged = await createCheckoutSessionForUser(userA, {
        priceId: "price_forged_1cent",
        amount: 1,
        currency: "usd",
        customer: "cus_victim",
      });
      expect(forged.ok).toBe(false);
      if (!forged.ok) expect(forged.error.code).toBe("VALIDATION");
      expect(mockState.requests).toHaveLength(0);

      // Legitimate Checkout creation hits real Stripe SDK → local mock server,
      // inside a request scope as it runs in production (the server function
      // is called while the request is open): the event must carry that
      // scope, so it reads with the request's `http.request` line.
      const created = await runWithRequestContext(REQUEST, () =>
        createCheckoutSessionForUser(userA, {}),
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      expect(created.data.url).toMatch(
        new RegExp(`^${mockBaseUrl}/hosted/checkout/cs_test_mock_`),
      );
      // Exactly one `billing.checkout_created`, and the event name is the
      // whole record: the nine base keys, in the request's scope — the same
      // request id the response carries as `x-request-id`. The status read
      // and the forged attempt before it wrote no session event.
      expect(sessionEvents()).toEqual([
        recordOf("info", "billing.checkout_created", {
          request_id: REQUEST.requestId,
          route_template: "/_serverFn/$id",
          method: "POST",
        }),
      ]);
      expect(Object.keys(sessionEvents()[0]!)).toEqual(BASE_KEYS);

      // Inspect actual wire traffic sent by the real Stripe SDK: the plan
      // Price is retrieved and verified FIRST, and only then is a Checkout
      // session requested (FR-28/FR-34).
      expect(mockState.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
        `GET /v1/prices/${SERVER_PRICE_ID}`,
        "POST /v1/checkout/sessions",
      ]);
      const wire = mockState.requests[1]!;
      expect(wire.method).toBe("POST");
      expect(wire.path).toBe("/v1/checkout/sessions");
      expect(wire.params.get("mode")).toBe("subscription");
      expect(wire.params.get("line_items[0][price]")).toBe(SERVER_PRICE_ID);
      expect(wire.params.get("line_items[0][quantity]")).toBe("1");
      expect(wire.params.get("client_reference_id")).toBe(userA.id);
      expect(wire.params.get("metadata[userId]")).toBe(userA.id);
      expect(wire.params.get("subscription_data[metadata][userId]")).toBe(
        userA.id,
      );
      expect(wire.params.get("automatic_tax[enabled]")).toBe("false");
      expect(wire.params.get("allow_promotion_codes")).toBe("false");
      expect(wire.params.get("adaptive_pricing[enabled]")).toBe("false");
      expect(wire.params.get("customer_email")).toBe(userA.email);
      expect(wire.params.get("success_url")).toBe(
        `${APP_ORIGIN}/app/billing?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      );
      expect(wire.params.get("cancel_url")).toBe(
        `${APP_ORIGIN}/app/billing?checkout=canceled`,
      );
      expect(wire.params.has("subscription_data[trial_period_days]")).toBe(
        false,
      );

      const sessionId = created.data.url.split("/").pop()!;

      // Foreign user B cannot claim user A's Checkout session (AC-11).
      const foreignVerify = await verifyCheckoutReturnForUser(userB, {
        sessionId,
      });
      expect(foreignVerify.ok).toBe(false);
      if (!foreignVerify.ok) {
        expect(foreignVerify.error.code).toBe("NOT_FOUND");
      }
      // User B still has no care access.
      const careB = await requireCareAccess(userB.id);
      expect(careB?.ok).toBe(false);

      // Nonexistent session returns the same uniform NOT_FOUND.
      const missingVerify = await verifyCheckoutReturnForUser(userA, {
        sessionId: "cs_test_does_not_exist_999",
      });
      expect(missingVerify.ok).toBe(false);
      if (!missingVerify.ok) {
        expect(missingVerify.error.code).toBe("NOT_FOUND");
      }

      // Wrong-price session owned by user A is rejected without granting access.
      const wrongPriceId = "cs_test_wrong_price_1234";
      mockState.checkoutSessions.set(wrongPriceId, {
        id: wrongPriceId,
        object: "checkout.session",
        mode: "subscription",
        status: "complete",
        customer: "cus_wrong_price",
        client_reference_id: userA.id,
        metadata: { userId: userA.id },
        subscription: {
          id: "sub_wrong_price",
          customer: "cus_wrong_price",
          status: "active",
          cancel_at_period_end: false,
          items: {
            data: [
              {
                current_period_end: Math.floor(Date.now() / 1000) + 86400,
                price: { id: "price_other_annual_999" },
              },
            ],
          },
        },
      });
      const wrongPriceVerify = await verifyCheckoutReturnForUser(userA, {
        sessionId: wrongPriceId,
      });
      expect(wrongPriceVerify.ok).toBe(false);
      if (!wrongPriceVerify.ok) {
        expect(wrongPriceVerify.error.code).toBe("VALIDATION");
      }

      // Owner A verifies their own completed Checkout session → mirror activates, care access granted!
      const verified = await verifyCheckoutReturnForUser(userA, { sessionId });
      expect(verified.ok).toBe(true);
      if (verified.ok) {
        expect(verified.data.outcome).toBe("activated");
        expect(verified.data.status.accessKind).toBe("full");
        expect(verified.data.status.subscriptionStatus).toBe("active");
        expect(verified.data.status.portalAvailable).toBe(true);
        expect(verified.data.status.checkoutAvailable).toBe(false);
      }
      expect(await requireCareAccess(userA.id)).toBeNull();

      // Re-verifying the same session (webhook + return race) is idempotent.
      const retryVerify = await verifyCheckoutReturnForUser(userA, {
        sessionId,
      });
      expect(retryVerify.ok).toBe(true);
    });

    it("refuses Checkout while the configured Price is not the advertised plan: no session, no access (FR-28/FR-34)", async () => {
      const user = await insertUser("plan-gate");
      const notConfigured = {
        ok: false,
        error: {
          code: "DEPENDENCY_UNAVAILABLE",
          message: "Billing is not configured right now.",
        },
      };
      const traffic = () =>
        mockState.requests.map((r) => `${r.method} ${r.path}`);
      const sessionsBefore = mockState.checkoutSessions.size;
      const subscriptionsBefore = mockState.subscriptions.size;

      const nonPlanPrices: Array<[string, string, Record<string, unknown>]> = [
        [
          "currency",
          "USD 1 monthly",
          planPrice({ currency: "usd", unit_amount: 100 }),
        ],
        ["unit_amount", "SGD 50 monthly", planPrice({ unit_amount: 5000 })],
        [
          "interval",
          "SGD 5 yearly",
          planPrice({ recurring: { interval: "year", interval_count: 1 } }),
        ],
        [
          "interval_count",
          "SGD 5 every 3 months",
          planPrice({ recurring: { interval: "month", interval_count: 3 } }),
        ],
        [
          "not_recurring",
          "a one-time SGD 5 price",
          planPrice({ type: "one_time", recurring: null }),
        ],
        ["inactive", "an archived price", planPrice({ active: false })],
        [
          "malformed",
          "a different Price than the one requested",
          planPrice({ id: "price_some_other_plan" }),
        ],
        [
          "unit_amount",
          "a Price with no amount",
          planPrice({ unit_amount: null, unit_amount_decimal: null }),
        ],
      ];

      // Every mismatch through the real Stripe SDK: the only Stripe traffic
      // is the Price lookup — no Checkout session is ever requested.
      for (const [problem, label, price] of nonPlanPrices) {
        mockState.requests.length = 0;
        mockState.prices.set(SERVER_PRICE_ID, price);

        const refused = await createCheckoutSessionForUser(user, {});

        expect(refused, label).toEqual(notConfigured);
        expect(traffic(), label).toEqual([
          `GET /v1/prices/${SERVER_PRICE_ID}`,
        ]);
        // The refusal is one structured line: the problem name only.
        expect(records().at(-1), label).toEqual(
          recordOf("error", "billing.plan_rejected", { problem }),
        );
      }

      // The configured Price does not exist at Stripe.
      mockState.requests.length = 0;
      mockState.prices.delete(SERVER_PRICE_ID);
      const absent = await createCheckoutSessionForUser(user, {});
      expect(absent).toEqual(notConfigured);
      expect(traffic()).toEqual([`GET /v1/prices/${SERVER_PRICE_ID}`]);

      // Stripe cannot answer: refused, with the retry message.
      mockState.requests.length = 0;
      mockState.prices.set(SERVER_PRICE_ID, planPrice());
      mockState.failNextPriceRetrieve = true;
      const unreachable = await createCheckoutSessionForUser(user, {});
      expect(unreachable).toEqual({
        ok: false,
        error: {
          code: "DEPENDENCY_UNAVAILABLE",
          message: "Checkout is temporarily unavailable. Try again in a moment.",
        },
      });
      expect(traffic()).toEqual([`GET /v1/prices/${SERVER_PRICE_ID}`]);
      // A Price Stripe could not return is not a plan rejection: nothing was
      // learned about it, so nothing was written — the count is still the
      // eight mismatches plus the absent Price.
      expect(eventsOf("billing.plan_rejected")).toHaveLength(
        nonPlanPrices.length + 1,
      );

      // The same holds for an account whose Checkout attempt would normally
      // be routed to the Billing Portal: the plan gate runs first.
      const activeUser = await insertUser("plan-gate-active");
      await insertMirror({
        userId: activeUser.id,
        customerId: `cus_plan_gate_${randomUUID().slice(0, 8)}`,
        subscriptionId: `sub_plan_gate_${randomUUID().slice(0, 8)}`,
        status: "active",
      });
      mockState.requests.length = 0;
      mockState.prices.set(SERVER_PRICE_ID, planPrice({ currency: "usd" }));
      const activeRefused = await createCheckoutSessionForUser(activeUser, {});
      expect(activeRefused).toEqual(notConfigured);
      expect(traffic()).toEqual([`GET /v1/prices/${SERVER_PRICE_ID}`]);

      // Nothing above created a Checkout session, a subscription, a mirror
      // row, or any access.
      expect(mockState.checkoutSessions.size).toBe(sessionsBefore);
      expect(mockState.subscriptions.size).toBe(subscriptionsBefore);
      expect(
        (
          await pool.query(`SELECT 1 FROM "subscription" WHERE "user_id" = $1`, [
            user.id,
          ])
        ).rowCount,
      ).toBe(0);
      const status = await getBillingStatusForUser(user);
      expect(status.ok).toBe(true);
      if (status.ok) {
        expect(status.data.accessKind).toBe("billing_only");
        expect(status.data.checkoutAvailable).toBe(true);
      }
      const care = await requireCareAccess(user.id);
      expect(care?.ok).toBe(false);
      if (care && !care.ok) {
        expect(care.error.code).toBe("PAYMENT_REQUIRED");
      }

      // Each refusal is one structured line carrying the problem name only
      // (FR-38): through the catalog, so each has the base keys and no
      // other field — no Price id, none of the rejected terms, no account.
      expect(eventsOf("billing.plan_rejected")).toEqual([
        ...nonPlanPrices.map(([problem]) =>
          recordOf("error", "billing.plan_rejected", { problem }),
        ),
        recordOf("error", "billing.plan_rejected", { problem: "missing" }),
        recordOf("error", "billing.plan_rejected", { problem: "currency" }),
      ]);
      for (const record of eventsOf("billing.plan_rejected")) {
        expect(Object.keys(record)).toEqual([...BASE_KEYS, "problem"]);
      }
      // No line of any event — the entitlement denials of the care checks
      // included — quotes the Price id or the rejected terms.
      expect(lines.join()).not.toContain(SERVER_PRICE_ID);
      expect(lines.join()).not.toContain("usd");
      // None of these refusals created a session the user was handed.
      expect(sessionEvents()).toEqual([]);

      // Once the Price matches the plan contract again, Checkout is offered.
      mockState.requests.length = 0;
      mockState.prices.set(SERVER_PRICE_ID, planPrice());
      const created = await createCheckoutSessionForUser(user, {});
      expect(created.ok).toBe(true);
      expect(traffic()).toEqual([
        `GET /v1/prices/${SERVER_PRICE_ID}`,
        "POST /v1/checkout/sessions",
      ]);
      // That session is the one `billing.checkout_created` of this test —
      // written after the ten plan rejections, not instead of them.
      expect(sessionEvents()).toEqual([
        recordOf("info", "billing.checkout_created"),
      ]);
    });

    it("enforces period-end Portal configuration, allowlisted return paths, and duplicate-active routing to Portal (AC-09/AC-11; FR-29/FR-32)", async () => {
      const activeUser = await insertUser("active-dup");
      const activeCust = `cus_active_${randomUUID().slice(0, 8)}`;
      const activeSub = `sub_active_${randomUUID().slice(0, 8)}`;
      await insertMirror({
        userId: activeUser.id,
        customerId: activeCust,
        subscriptionId: activeSub,
        status: "active",
      });

      // Portal rejects external return URL and forged customer parameter.
      const badReturn = await createPortalSessionForUser(activeUser, {
        returnPath: "https://evil.example/steal",
      });
      expect(badReturn.ok).toBe(false);
      if (!badReturn.ok) expect(badReturn.error.code).toBe("VALIDATION");

      const forgedCustomer = await createPortalSessionForUser(activeUser, {
        customer: "cus_someone_else",
      });
      expect(forgedCustomer.ok).toBe(false);
      if (!forgedCustomer.ok) {
        expect(forgedCustomer.error.code).toBe("VALIDATION");
      }
      expect(mockState.requests).toHaveLength(0);
      // Neither refused request counts as a session the user was handed.
      expect(sessionEvents()).toEqual([]);

      // Legitimate Portal call ensures period-end cancellation configuration and uses owner's customer ID.
      const portal = await createPortalSessionForUser(activeUser, {
        returnPath: "/app/settings",
      });
      expect(portal.ok).toBe(true);
      if (portal.ok) {
        expect(portal.data.url).toMatch(
          new RegExp(`^${mockBaseUrl}/hosted/portal/bps_test_`),
        );
      }
      // Exactly one `billing.portal_created` — the session just handed over.
      // It is the whole record: the base keys, and no session, customer,
      // return path or account anywhere on the line.
      expect(eventsOf("billing.portal_created")).toEqual([
        recordOf("info", "billing.portal_created"),
      ]);
      expect(Object.keys(eventsOf("billing.portal_created")[0]!)).toEqual(
        BASE_KEYS,
      );

      const configCreateReq = mockState.requests.find(
        (r) =>
          r.method === "POST" && r.path === "/v1/billing_portal/configurations",
      );
      expect(configCreateReq).toBeDefined();
      expect(
        configCreateReq!.params.get("features[subscription_cancel][enabled]"),
      ).toBe("true");
      expect(
        configCreateReq!.params.get("features[subscription_cancel][mode]"),
      ).toBe("at_period_end");
      expect(
        configCreateReq!.params.get(
          "features[subscription_cancel][proration_behavior]",
        ),
      ).toBe("none");
      expect(
        configCreateReq!.params.get("features[payment_method_update][enabled]"),
      ).toBe("true");
      expect(
        configCreateReq!.params.get("features[invoice_history][enabled]"),
      ).toBe("true");
      expect(
        configCreateReq!.params.get("features[subscription_update][enabled]"),
      ).toBe("false");
      expect(
        configCreateReq!.params.get("features[subscription_pause][enabled]"),
      ).toBe("false");

      const portalSessionReq = mockState.requests.find(
        (r) => r.method === "POST" && r.path === "/v1/billing_portal/sessions",
      );
      expect(portalSessionReq).toBeDefined();
      expect(portalSessionReq!.params.get("customer")).toBe(activeCust);
      expect(portalSessionReq!.params.get("return_url")).toBe(
        `${APP_ORIGIN}/app/settings`,
      );

      // Duplicate Checkout for active, trialing, and past_due (within grace) MUST reject with CONFLICT + Portal URL
      // and NEVER call POST /v1/checkout/sessions!
      const trialingUser = await insertUser("trialing-dup");
      await insertMirror({
        userId: trialingUser.id,
        customerId: `cus_trial_${randomUUID().slice(0, 8)}`,
        subscriptionId: `sub_trial_${randomUUID().slice(0, 8)}`,
        status: "trialing",
      });

      const pastDueUser = await insertUser("pastdue-dup");
      const pastDueCust = `cus_pastdue_${randomUUID().slice(0, 8)}`;
      const pastDueSub = `sub_pastdue_${randomUUID().slice(0, 8)}`;
      // Register past_due subscription in mock Stripe so FR-31 reconciliation keeps it past_due.
      mockState.subscriptions.set(pastDueSub, {
        id: pastDueSub,
        object: "subscription",
        customer: pastDueCust,
        status: "past_due",
        cancel_at_period_end: false,
        items: {
          data: [
            {
              current_period_end: Math.floor(Date.now() / 1000) + 86400,
              price: { id: SERVER_PRICE_ID },
            },
          ],
        },
      });
      await insertMirror({
        userId: pastDueUser.id,
        customerId: pastDueCust,
        subscriptionId: pastDueSub,
        status: "past_due",
        paymentFailedAt: new Date(Date.now() - 2 * 86400 * 1000),
      });

      mockState.requests.length = 0;
      for (const user of [activeUser, trialingUser, pastDueUser]) {
        const dup = await createCheckoutSessionForUser(user, {});
        expect(dup.ok).toBe(false);
        if (!dup.ok) {
          expect(dup.error.code).toBe("CONFLICT");
          expect(dup.error.fields?.action).toBe("portal");
          expect(dup.error.fields?.portalUrl).toMatch(
            new RegExp(`^${mockBaseUrl}/hosted/portal/bps_test_`),
          );
        }
      }
      expect(
        mockState.requests.filter(
          (r) => r.method === "POST" && r.path === "/v1/checkout/sessions",
        ),
      ).toHaveLength(0);
      // Each attempt still verified the plan Price first (read-only).
      expect(
        mockState.requests.filter(
          (r) => r.path === `/v1/prices/${SERVER_PRICE_ID}`,
        ),
      ).toHaveLength(3);
      // Each conflict did mint a Portal session for the user's convenience
      // (that is the `portalUrl` they were answered with) — and none of them
      // is a `billing.portal_created`: a refused Checkout is not a Portal
      // the user asked for, whichever session it carries. Nor a Checkout.
      expect(
        mockState.requests.filter(
          (r) =>
            r.method === "POST" && r.path === "/v1/billing_portal/sessions",
        ),
      ).toHaveLength(3);
      expect(sessionEvents()).toEqual([
        recordOf("info", "billing.portal_created"),
      ]);
    });

    it("denies locked/non-paying accounts, unverified cloud emails, and non-subscribed Portal attempts; self-host returns NOT_FOUND without touching Stripe (FR-06/FR-26/FR-33)", async () => {
      const lockedUser = await insertUser("locked-user");
      await insertMirror({
        userId: lockedUser.id,
        customerId: `cus_locked_${randomUUID().slice(0, 8)}`,
        subscriptionId: `sub_locked_${randomUUID().slice(0, 8)}`,
        status: "canceled",
        accessEndAt: new Date(),
      });

      const unverifiedUser = await insertUser("unverified-user", false);
      const neverSubscribedUser = await insertUser("never-sub");

      mockState.requests.length = 0;

      // Locked account cannot access status, Checkout, Portal, or return verify.
      for (const res of [
        await getBillingStatusForUser(lockedUser),
        await createCheckoutSessionForUser(lockedUser, {}),
        await createPortalSessionForUser(lockedUser, {}),
        await verifyCheckoutReturnForUser(lockedUser, {
          sessionId: "cs_test_locked_12345",
        }),
      ]) {
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.error.code).toBe("FORBIDDEN");
      }

      // Unverified cloud user cannot access billing or Checkout (FR-06).
      for (const res of [
        await getBillingStatusForUser(unverifiedUser),
        await createCheckoutSessionForUser(unverifiedUser, {}),
        await createPortalSessionForUser(unverifiedUser, {}),
        await verifyCheckoutReturnForUser(unverifiedUser, {
          sessionId: "cs_test_unver_12345",
        }),
      ]) {
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.error.code).toBe("FORBIDDEN");
      }

      // Never-subscribed user cannot open Portal yet.
      const noSubPortal = await createPortalSessionForUser(
        neverSubscribedUser,
        {},
      );
      expect(noSubPortal.ok).toBe(false);
      if (!noSubPortal.ok) expect(noSubPortal.error.code).toBe("NOT_FOUND");

      // Self-host returns NOT_FOUND with zero Stripe config or calls.
      process.env.DEPLOYMENT_MODE = "selfhost";
      delete process.env.STRIPE_SECRET_KEY;
      delete process.env.STRIPE_PRICE_ID;
      for (const res of [
        await getBillingStatusForUser(neverSubscribedUser),
        await createCheckoutSessionForUser(neverSubscribedUser, {}),
        await createPortalSessionForUser(neverSubscribedUser, {}),
        await verifyCheckoutReturnForUser(neverSubscribedUser, {
          sessionId: "cs_test_selfhost_123",
        }),
      ]) {
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.error.code).toBe("NOT_FOUND");
      }

      // The only Stripe traffic in this whole block is the read-only plan
      // Price lookup for the locked account's Checkout attempt: the plan gate
      // runs before the account-state checks. Nothing was created, opened,
      // or reconciled for any of these accounts.
      expect(
        mockState.requests.map((r) => `${r.method} ${r.path}`),
      ).toEqual([`GET /v1/prices/${SERVER_PRICE_ID}`]);
      // A locked account, an unverified email, an account without a
      // subscription and a self-host refusal: no session was handed to
      // anyone, so no session event — and the one Price lookup passed, so
      // no plan rejection either.
      expect(sessionEvents()).toEqual([]);
      expect(eventsOf("billing.plan_rejected")).toEqual([]);
    });

    it("writes no hosted-session event when Stripe fails, answers a URL the server refuses, or is not configured (FR-26/FR-28/FR-38; issue #33)", async () => {
      // A Checkout candidate (no subscription) and a Portal candidate (an
      // active one): each operation needs an account that reaches its call.
      const checkoutUser = await insertUser("no-session-checkout");
      const portalUser = await insertUser("no-session-portal");
      await insertMirror({
        userId: portalUser.id,
        customerId: `cus_no_session_${randomUUID().slice(0, 8)}`,
        subscriptionId: `sub_no_session_${randomUUID().slice(0, 8)}`,
        status: "active",
      });
      const refusedWith = (message: string) => ({
        ok: false,
        error: { code: "DEPENDENCY_UNAVAILABLE", message },
      });
      const sessionPosts = () =>
        mockState.requests
          .filter(
            (r) =>
              r.method === "POST" &&
              (r.path === "/v1/checkout/sessions" ||
                r.path === "/v1/billing_portal/sessions"),
          )
          .map((r) => r.path);

      // An unknown mode: refused before Stripe is read.
      process.env.DEPLOYMENT_MODE = "onprem";
      for (const res of [
        await createCheckoutSessionForUser(checkoutUser, {}),
        await createPortalSessionForUser(portalUser, {}),
      ]) {
        expect(res.ok).toBe(false);
        if (!res.ok) expect(res.error.code).toBe("NOT_FOUND");
      }
      process.env.DEPLOYMENT_MODE = "cloud";

      // Not configured: no Price to sell, then no APP_URL to return to.
      mockState.requests.length = 0;
      delete process.env.STRIPE_PRICE_ID;
      expect((await createCheckoutSessionForUser(checkoutUser, {})).ok).toBe(
        false,
      );
      process.env.STRIPE_PRICE_ID = SERVER_PRICE_ID;
      delete process.env.APP_URL;
      expect((await createCheckoutSessionForUser(checkoutUser, {})).ok).toBe(
        false,
      );
      expect((await createPortalSessionForUser(portalUser, {})).ok).toBe(false);
      process.env.APP_URL = APP_ORIGIN;
      expect(mockState.requests).toHaveLength(0);

      // Stripe fails to create the session — the real SDK against the
      // mock's 503. Both calls reached Stripe and failed there.
      mockState.requests.length = 0;
      mockState.failNextCheckoutCreate = true;
      mockState.failNextPortalCreate = true;
      expect(await createCheckoutSessionForUser(checkoutUser, {})).toEqual(
        refusedWith(
          "Checkout is temporarily unavailable. Try again in a moment.",
        ),
      );
      expect(await createPortalSessionForUser(portalUser, {})).toEqual(
        refusedWith(
          "The Billing Portal is temporarily unavailable. Try again in a moment.",
        ),
      );
      expect(sessionPosts()).toEqual([
        "/v1/checkout/sessions",
        "/v1/billing_portal/sessions",
      ]);

      // Stripe answers, but with a URL the server refuses to hand to the
      // user: a session Stripe created is not a session the user was handed.
      const offHost: BillingStripeGateway = {
        createCheckoutSession: async () => ({
          id: "cs_test_off_host_1234",
          url: "https://evil.example/pay/cs_test_off_host_1234",
        }),
        createPortalSession: async () => ({
          url: "https://evil.example/p/session/off_host",
        }),
        retrievePrice: async () => planPrice(),
        retrieveCheckoutSession: async () => null,
        retrieveSubscription: async () => ({}),
      };
      expect(
        await createCheckoutSessionForUser(
          checkoutUser,
          {},
          {
            gateway: offHost,
          },
        ),
      ).toEqual(
        refusedWith(
          "Checkout could not be started right now. Try again in a moment.",
        ),
      );
      expect(
        await createPortalSessionForUser(
          portalUser,
          {},
          {
            gateway: offHost,
          },
        ),
      ).toEqual(
        refusedWith(
          "The Billing Portal could not be opened right now. Try again in a moment.",
        ),
      );

      // Two sessions Stripe could not create, two it created but the server
      // refused to hand over — and not one of the four attempts an event.
      expect(sessionEvents()).toEqual([]);
      expect(eventsOf("billing.plan_rejected")).toEqual([]);

      // The same account and the same call, once Stripe answers properly:
      // that — and only that — is the event.
      const handedOver = await createCheckoutSessionForUser(checkoutUser, {});
      expect(handedOver.ok).toBe(true);
      expect(sessionEvents()).toEqual([
        recordOf("info", "billing.checkout_created"),
      ]);
    });
  },
);

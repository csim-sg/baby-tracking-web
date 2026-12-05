// Integration tests for cloud Checkout, Billing Portal, return verification,
// duplicate-active Portal routing, and self-host 404 isolation (issue #30;
// AC-09, AC-10, AC-11, AC-12; FR-06, FR-26, FR-28, FR-29, FR-31, FR-32, FR-34).
//
// Skipped unless TEST_DATABASE_URL points at a disposable PostgreSQL 16 with
// the migrated schema. Exercises the REAL `stripe@23.2.0` SDK over local HTTP
// against a mock Stripe API server via `STRIPE_API_BASE` — zero Stripe SDK
// stubs, zero external network calls, full wire-level request assertions.
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const describeDb = TEST_DATABASE_URL ? describe : describe.skip;

const SERVER_PRICE_ID = "price_test_monthly_sgd5";
const APP_ORIGIN = "https://127.0.0.1:4173";

type RecordedRequest = {
  method: string;
  path: string;
  body: string;
  params: URLSearchParams;
};

type MockStripeState = {
  requests: RecordedRequest[];
  checkoutSessions: Map<string, Record<string, unknown>>;
  subscriptions: Map<string, Record<string, unknown>>;
  portalConfigs: Array<Record<string, unknown>>;
  nextSessionSeq: number;
  nextPortalSeq: number;
  nextConfigSeq: number;
  failNextCheckoutCreate: boolean;
  failNextPortalCreate: boolean;
  failNextRetrieve: boolean;
};

function createMockStripeState(): MockStripeState {
  return {
    requests: [],
    checkoutSessions: new Map(),
    subscriptions: new Map(),
    portalConfigs: [],
    nextSessionSeq: 1,
    nextPortalSeq: 1,
    nextConfigSeq: 1,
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

    async function insertUser(
      label: string,
      emailVerified = true,
    ): Promise<{ id: string; email: string; emailVerified: boolean }> {
      const id = randomUUID();
      const email = `${label}.${randomUUID()}@checkout.test.example`;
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
      mockState.requests.length = 0;
      process.env.DEPLOYMENT_MODE = "cloud";
      process.env.CLOUD_APP_ENABLED = "true";
      process.env.STRIPE_PRICE_ID = SERVER_PRICE_ID;
      process.env.STRIPE_SECRET_KEY = "sk_test_not_a_real_key_30";
      process.env.STRIPE_API_BASE = mockBaseUrl;
    });

    afterAll(async () => {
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

      // Legitimate Checkout creation hits real Stripe SDK → local mock server.
      const created = await createCheckoutSessionForUser(userA, {});
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      expect(created.data.url).toMatch(
        new RegExp(`^${mockBaseUrl}/hosted/checkout/cs_test_mock_`),
      );

      // Inspect actual wire form body sent by the real Stripe SDK.
      expect(mockState.requests).toHaveLength(1);
      const wire = mockState.requests[0]!;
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

      expect(mockState.requests).toHaveLength(0);
    });
  },
);

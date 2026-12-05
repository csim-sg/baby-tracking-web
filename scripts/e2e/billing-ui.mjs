// Cloud Checkout, Billing Portal, and billing page E2E + screenshots
// (issue #30; AC-09, AC-10, AC-11, AC-12; FR-26, FR-28, FR-29, FR-32, FR-34).
//
// Phases:
//   --phase cloud     Runs against a launch-enabled cloud production server
//                     with STRIPE_API_BASE pointing at a local mock Stripe
//                     server started by this script (pass --mock-stripe-port
//                     matching STRIPE_API_BASE), PostgreSQL 16, Mailpit, and
//                     a local HTTPS proxy matching APP_URL.
//   --phase selfhost  Runs against a self-host production server with ZERO
//                     Stripe env vars and proves /app/billing + webhook are
//                     404 and the authenticated /app shell has no Billing UI.
import { createHmac } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    phase: { type: "string", default: "cloud" },
    "base-url": {
      type: "string",
      default: process.env.BASE_URL ?? "http://127.0.0.1:4750",
    },
    "browser-base-url": {
      type: "string",
      default:
        process.env.BROWSER_BASE_URL ??
        process.env.APP_URL ??
        "https://127.0.0.1:4751",
    },
    "mock-stripe-port": {
      type: "string",
      default: process.env.MOCK_STRIPE_PORT ?? "4759",
    },
    "screenshot-dir": {
      type: "string",
      default: process.env.SCREENSHOT_DIR ?? "",
    },
  },
  strict: true,
});

const baseUrl = values["base-url"].replace(/\/$/, "");
const browserUrl = values["browser-base-url"].replace(/\/$/, "");
const screenshotDir = values["screenshot-dir"];
const DATABASE_URL = process.env.DATABASE_URL;
const MAILPIT_HTTP_URL = process.env.MAILPIT_HTTP_URL;
const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET ?? "whsec_e2e_30";
const EXPECTED_PRICE_ID =
  process.env.STRIPE_PRICE_ID ?? "price_test_monthly_sgd5";
const CHROME = process.env.PARITY_CHROME_EXECUTABLE || undefined;

let passes = 0;
let failures = 0;

function check(label, ok, detail) {
  if (ok) {
    passes += 1;
    console.log(`  PASS  ${label}`);
  } else {
    failures += 1;
    console.error(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

function section(title) {
  console.log(`\n=== ${title} ===`);
}

async function fetchRoute(path, init) {
  const response = await fetch(new URL(path, baseUrl), {
    redirect: "manual",
    ...init,
  });
  const body = await response.text();
  return {
    response,
    body,
    contentType: response.headers.get("content-type") ?? "",
  };
}

async function newPage(ignoreHttpsErrors = true) {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({
    channel: CHROME ? undefined : "chrome",
    executablePath: CHROME,
  });
  const context = await browser.newContext({
    ignoreHTTPSErrors: ignoreHttpsErrors,
    viewport: { width: 1280, height: 900 },
  });
  const page = await context.newPage();
  return { browser, context, page };
}

async function saveShot(page, filename) {
  if (!screenshotDir) return;
  mkdirSync(screenshotDir, { recursive: true });
  await page.screenshot({
    path: join(screenshotDir, filename),
    fullPage: true,
  });
}

function signedWebhookHeaders(body) {
  const timestamp = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", WEBHOOK_SECRET)
    .update(`${timestamp}.${body}`)
    .digest("hex");
  return {
    "content-type": "application/json",
    "stripe-signature": `t=${timestamp},v1=${v1}`,
  };
}

async function drainMailpit() {
  await fetch(`${MAILPIT_HTTP_URL.replace(/\/$/, "")}/api/v1/messages`, {
    method: "DELETE",
  });
}

async function latestMailTo(address) {
  const listRes = await fetch(
    `${MAILPIT_HTTP_URL.replace(/\/$/, "")}/api/v1/search?query=${encodeURIComponent(address)}`,
  );
  const list = await listRes.json();
  const msg = list.messages?.[0];
  if (!msg) return null;
  const detail = await (
    await fetch(
      `${MAILPIT_HTTP_URL.replace(/\/$/, "")}/api/v1/message/${msg.ID}`,
    )
  ).json();
  return { subject: detail.Subject ?? "", text: detail.Text ?? "" };
}

async function signUpAndVerify(page, email, password) {
  await page.goto(`${browserUrl}/sign-up`, { waitUntil: "load" });
  await page.fill("#email", email);
  await page.fill("#password", password);
  await page.click("button[type=submit]");
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll("p[role=status]")).some((p) =>
        /Your account is ready|Check your inbox/i.test(p.textContent ?? ""),
      ),
    undefined,
    { timeout: 20000 },
  );
  if (MAILPIT_HTTP_URL) {
    const mail = await latestMailTo(email);
    const link = mail?.text.match(
      /https?:\/\/\S*verify-email\?token=([^\s"']+)/,
    )?.[0];
    const token = link ? new URL(link).searchParams.get("token") : null;
    if (token) {
      await page.goto(`${browserUrl}/verify-email?token=${token}`, {
        waitUntil: "load",
      });
      await page.waitForFunction(
        () =>
          /verified|invalid|expired/i.test(
            document.querySelector("p[role=status]")?.textContent ?? "",
          ),
        undefined,
        { timeout: 20000 },
      );
    }
  }
}

// The Stripe Price the server must verify before it creates a Checkout
// session (FR-28/FR-34). Deliberately spelled out here rather than imported:
// it is an independent statement of the plan contract in
// src/server/billing/plan-contract.ts — active, SGD 500, recurring monthly,
// interval_count 1.
const PLAN_PRICE_PATH = `/v1/prices/${EXPECTED_PRICE_ID}`;

function planPrice(overrides = {}) {
  return {
    id: EXPECTED_PRICE_ID,
    object: "price",
    active: true,
    billing_scheme: "per_unit",
    currency: "sgd",
    product: "prod_e2e_cloud_plan",
    recurring: {
      interval: "month",
      interval_count: 1,
      usage_type: "licensed",
      trial_period_days: null,
    },
    tiers_mode: null,
    transform_quantity: null,
    type: "recurring",
    unit_amount: 500,
    unit_amount_decimal: "500",
    ...overrides,
  };
}

function startMockStripe(port, runId) {
  const base = `http://127.0.0.1:${port}`;
  const state = {
    requests: [],
    failNext: new Set(),
    prices: new Map([[EXPECTED_PRICE_ID, planPrice()]]),
    checkoutSessions: new Map(),
    subscriptions: new Map(),
    portalConfigs: [],
    portalSessions: new Map(),
    seq: 1,
  };

  // Seed a foreign Checkout session belonging to another user.
  state.checkoutSessions.set("cs_test_foreign_other_user_999", {
    id: "cs_test_foreign_other_user_999",
    object: "checkout.session",
    mode: "subscription",
    status: "complete",
    payment_status: "paid",
    customer: `cus_foreign_${runId}`,
    client_reference_id: "user-foreign-other-999",
    metadata: { userId: "user-foreign-other-999" },
    subscription: {
      id: `sub_foreign_${runId}`,
      object: "subscription",
      customer: `cus_foreign_${runId}`,
      status: "active",
      cancel_at_period_end: false,
      items: {
        data: [
          {
            current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400,
            price: { id: EXPECTED_PRICE_ID },
          },
        ],
      },
    },
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", base);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString("utf8");
    const params = new URLSearchParams(body);
    state.requests.push({ method: req.method, path: url.pathname, params });

    const json = (status, payload) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };

    if (state.failNext.delete(`${req.method} ${url.pathname}`)) {
      return json(503, {
        error: { type: "api_error", message: "Mock Stripe unavailable" },
      });
    }

    if (req.method === "POST" && url.pathname === "/v1/checkout/sessions") {
      const n = state.seq++;
      const id = `cs_test_e2e_${runId}_${String(n).padStart(4, "0")}`;
      const customer = params.get("customer") ?? `cus_e2e_${runId}_${n}`;
      const subId = `sub_e2e_${runId}_${n}`;
      const periodEnd = Math.floor(Date.now() / 1000) + 30 * 86400;
      const subObj = {
        id: subId,
        object: "subscription",
        customer,
        status: "active",
        cancel_at_period_end: false,
        items: {
          data: [
            {
              current_period_end: periodEnd,
              price: { id: params.get("line_items[0][price]") },
            },
          ],
        },
      };
      const successUrl = (params.get("success_url") ?? "").replace(
        "{CHECKOUT_SESSION_ID}",
        id,
      );
      const cancelUrl = params.get("cancel_url") ?? "";
      const sessionObj = {
        id,
        object: "checkout.session",
        mode: params.get("mode"),
        status: "complete",
        payment_status: "paid",
        customer,
        client_reference_id: params.get("client_reference_id"),
        metadata: { userId: params.get("metadata[userId]") },
        subscription: subObj,
        success_url: successUrl,
        cancel_url: cancelUrl,
        url: `${base}/hosted/checkout/${id}`,
      };
      state.subscriptions.set(subId, subObj);
      state.checkoutSessions.set(id, sessionObj);
      return json(200, sessionObj);
    }

    const coGet = url.pathname.match(/^\/v1\/checkout\/sessions\/(.+)$/);
    if (req.method === "GET" && coGet) {
      const found = state.checkoutSessions.get(decodeURIComponent(coGet[1]));
      if (!found) {
        return json(404, {
          error: { code: "resource_missing", message: "Not found" },
        });
      }
      return json(200, found);
    }

    const priceGet = url.pathname.match(/^\/v1\/prices\/(.+)$/);
    if (req.method === "GET" && priceGet) {
      const found = state.prices.get(decodeURIComponent(priceGet[1]));
      if (!found) {
        return json(404, {
          error: { code: "resource_missing", message: "Not found" },
        });
      }
      return json(200, found);
    }

    const subGet = url.pathname.match(/^\/v1\/subscriptions\/(.+)$/);
    if (req.method === "GET" && subGet) {
      const found = state.subscriptions.get(decodeURIComponent(subGet[1]));
      if (!found) {
        return json(404, {
          error: { code: "resource_missing", message: "Not found" },
        });
      }
      return json(200, found);
    }

    if (
      req.method === "GET" &&
      url.pathname === "/v1/billing_portal/configurations"
    ) {
      return json(200, {
        object: "list",
        data: state.portalConfigs,
        has_more: false,
      });
    }

    if (
      req.method === "POST" &&
      url.pathname === "/v1/billing_portal/configurations"
    ) {
      const cfg = {
        id: `bpc_e2e_${state.seq++}`,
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
              params.get("features[payment_method_update][enabled]") === "true",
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

    if (
      req.method === "POST" &&
      url.pathname === "/v1/billing_portal/sessions"
    ) {
      const id = `bps_e2e_${state.seq++}`;
      const session = {
        id,
        object: "billing_portal.session",
        customer: params.get("customer"),
        configuration: params.get("configuration"),
        return_url: params.get("return_url"),
        url: `${base}/hosted/portal/${id}`,
      };
      state.portalSessions.set(id, session);
      return json(200, session);
    }

    // Hosted Checkout mock page
    const hostedCo = url.pathname.match(/^\/hosted\/checkout\/(.+)$/);
    if (req.method === "GET" && hostedCo) {
      const s = state.checkoutSessions.get(hostedCo[1]);
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<!doctype html><html><body><h1>Stripe Hosted Checkout (Mock)</h1><a id="complete-checkout" href="${s.success_url}">Complete payment</a><a id="cancel-checkout" href="${s.cancel_url}">Cancel</a></body></html>`,
      );
      return;
    }

    // Hosted Portal mock page
    const hostedBp = url.pathname.match(/^\/hosted\/portal\/(.+)$/);
    if (req.method === "GET" && hostedBp) {
      const s = state.portalSessions.get(hostedBp[1]);
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<!doctype html><html><body><h1>Stripe Billing Portal (Mock)</h1><a id="return-app" href="${s.return_url}">Return to Toddlebook</a></body></html>`,
      );
      return;
    }

    return json(404, {
      error: { message: `Unhandled ${req.method} ${url.pathname}` },
    });
  });

  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => resolve({ server, state, base }));
  });
}

async function runCloudPhase() {
  const { Pool } = await import("pg");
  const pool = new Pool({ connectionString: DATABASE_URL });
  const mockPort = Number(values["mock-stripe-port"]);
  const runId = Date.now().toString(36);
  const mock = await startMockStripe(mockPort, runId);

  try {
    section("Unauthenticated cloud /app/billing gate");
    {
      const res = await fetchRoute("/app/billing");
      check(
        "GET /app/billing unauthenticated → 302 to /sign-in?return=%2Fapp%2Fbilling (no-store)",
        res.response.status === 302 &&
          (res.response.headers.get("location") ?? "").includes(
            `/sign-in?return=${encodeURIComponent("/app/billing")}`,
          ) &&
          res.response.headers.get("cache-control") === "no-store",
        `status=${res.response.status} loc=${res.response.headers.get("location")}`,
      );
      const sub = await fetchRoute("/app/billing/extra");
      check(
        "GET /app/billing/extra → 404 JSON",
        sub.response.status === 404 &&
          sub.contentType.includes("application/json"),
        `status=${sub.response.status}`,
      );
    }

    section(
      "Authenticated cloud user: onboarding → Checkout → verified active",
    );
    await drainMailpit();
    const email = `checkout-ui-${runId}@test.example`;
    const password = "billing-ui-pass-123456";
    const { browser, page } = await newPage(true);

    try {
      await signUpAndVerify(page, email, password);

      // Dashboard shows PAYMENT_REQUIRED + Go to Billing link.
      await page.goto(`${browserUrl}/app`, { waitUntil: "load" });
      const dashText = (await page.textContent("main")) ?? "";
      check(
        "dashboard shows subscription required and Billing link",
        dashText.includes("A subscription is required") &&
          (await page.locator('a[href="/app/billing"]').count()) >= 1,
        dashText.slice(0, 180),
      );

      // Navigate to /app/billing.
      await page.goto(`${browserUrl}/app/billing`, { waitUntil: "load" });
      const billingText = (await page.textContent("main")) ?? "";
      check(
        "billing page displays Not subscribed, SGD 5/month, policy rules, and no GST/tax text",
        billingText.includes("Not subscribed") &&
          billingText.includes("SGD 5") &&
          /paid period/i.test(billingText) &&
          /7-day/i.test(billingText) &&
          /locked\/non-paying/i.test(billingText) &&
          /no post-subscription read-only/i.test(billingText) &&
          /case by case/i.test(billingText) &&
          !/\bgst\b/i.test(billingText) &&
          !/\btax\b/i.test(billingText),
        billingText.slice(0, 300),
      );
      await saveShot(page, "01-billing-not-subscribed.png");

      // Error Handling row 12: Stripe failures give a retryable inline notice.
      mock.state.failNext.add("POST /v1/checkout/sessions");
      await page.getByRole("button", { name: /Subscribe/ }).click();
      await page
        .getByText(
          "Checkout is temporarily unavailable. Try again in a moment.",
        )
        .waitFor();
      check("Checkout Stripe outage shows a retryable inline notice", true);
      await Promise.all([
        page.waitForURL(
          new RegExp(`^${mock.base}/hosted/checkout/cs_test_e2e_`),
          { timeout: 20000 },
        ),
        page.getByRole("button", { name: /Subscribe/ }).click(),
      ]);
      await page.goto(`${browserUrl}/app/billing`, { waitUntil: "load" });

      // FR-28/FR-34: the server must verify the configured Price IS the plan
      // the page advertises before it creates a Checkout session. Serve
      // Prices that are not the plan and prove Subscribe is refused each
      // time: generic notice, no redirect, no Checkout session requested.
      const checkoutSessionPosts = () =>
        mock.state.requests.filter(
          (r) => r.method === "POST" && r.path === "/v1/checkout/sessions",
        ).length;
      const priceLookups = () =>
        mock.state.requests.filter((r) => r.path === PLAN_PRICE_PATH).length;
      for (const [label, notThePlan] of [
        [
          "USD 1 monthly",
          planPrice({
            currency: "usd",
            unit_amount: 100,
            unit_amount_decimal: "100",
          }),
        ],
        [
          "SGD 50 billed yearly",
          planPrice({
            unit_amount: 5000,
            unit_amount_decimal: "5000",
            recurring: { interval: "year", interval_count: 1 },
          }),
        ],
      ]) {
        mock.state.prices.set(EXPECTED_PRICE_ID, notThePlan);
        // Reload first so the notice can only come from this attempt.
        await page.goto(`${browserUrl}/app/billing`, { waitUntil: "load" });
        const lookupsBefore = priceLookups();
        const sessionPostsBefore = checkoutSessionPosts();
        await page.click('button:has-text("Subscribe — SGD 5/month")');
        await page.waitForFunction(
          () =>
            (document.querySelector("main")?.textContent ?? "").includes(
              "Billing is not configured right now.",
            ),
          undefined,
          { timeout: 15000 },
        );
        check(
          `Subscribe is refused while the configured Price is ${label}: Price looked up, no Checkout session, no redirect`,
          page.url().startsWith(`${browserUrl}/app/billing`) &&
            checkoutSessionPosts() === sessionPostsBefore &&
            priceLookups() === lookupsBefore + 1,
          `${page.url()} lookups=${priceLookups() - lookupsBefore} sessionPosts=${checkoutSessionPosts() - sessionPostsBefore}`,
        );
      }
      // Restore the plan Price; the page keeps advertising SGD 5 / month.
      mock.state.prices.set(EXPECTED_PRICE_ID, planPrice());
      await page.goto(`${browserUrl}/app/billing`, { waitUntil: "load" });
      const restoredText = (await page.textContent("main")) ?? "";
      check(
        "after the plan Price is restored the page still advertises SGD 5 / month and offers Subscribe",
        restoredText.includes("SGD 5 / month") &&
          !restoredText.includes("Billing is not configured right now."),
        restoredText.slice(0, 300),
      );

      // Capture the Checkout server-function RPC endpoint while clicking Subscribe.
      await page.evaluate(() => {
        window.__checkoutRpcs = [];
        const orig = window.fetch.bind(window);
        window.fetch = async (...args) => {
          const url =
            typeof args[0] === "string" ? args[0] : (args[0]?.url ?? "");
          if (
            url.includes("_serverFn") &&
            (args[1]?.method ?? "").toUpperCase() === "POST"
          ) {
            window.__checkoutRpcs.push(url);
          }
          return orig(...args);
        };
      });

      await Promise.all([
        page.waitForURL(
          new RegExp(`^${mock.base}/hosted/checkout/cs_test_e2e_`),
          {
            timeout: 20000,
          },
        ),
        page.click('button:has-text("Subscribe — SGD 5/month")'),
      ]);
      check(
        "Subscribe button redirected to hosted Checkout",
        page.url().startsWith(`${mock.base}/hosted/checkout/cs_test_e2e_`),
        page.url(),
      );

      // Verify exact server-side Stripe Checkout wire parameters.
      const coReq = mock.state.requests.find(
        (r) => r.method === "POST" && r.path === "/v1/checkout/sessions",
      );
      check(
        "Checkout wire request sends server STRIPE_PRICE_ID, subscription mode, user binding, no tax/adaptive/trials",
        Boolean(coReq) &&
          coReq.params.get("mode") === "subscription" &&
          coReq.params.get("line_items[0][price]") === EXPECTED_PRICE_ID &&
          coReq.params.get("automatic_tax[enabled]") === "false" &&
          coReq.params.get("adaptive_pricing[enabled]") === "false" &&
          Boolean(coReq.params.get("client_reference_id")) &&
          coReq.params.get("client_reference_id") ===
            coReq.params.get("metadata[userId]") &&
          !coReq.params.has("subscription_data[trial_period_days]"),
        coReq ? coReq.params.toString() : "missing",
      );
      // The plan Price was retrieved from Stripe immediately before the
      // Checkout session was requested.
      const wirePaths = mock.state.requests.map((r) => `${r.method} ${r.path}`);
      const firstSessionPost = wirePaths.indexOf("POST /v1/checkout/sessions");
      check(
        "plan Price was retrieved from Stripe immediately before the Checkout session was requested",
        firstSessionPost > 0 &&
          wirePaths[firstSessionPost - 1] === `GET ${PLAN_PRICE_PATH}`,
        wirePaths.join(" | "),
      );

      // Complete hosted Checkout → returns to /app/billing?checkout=success&session_id=...
      await Promise.all([
        page.waitForURL(`${browserUrl}/app/billing*`, { timeout: 20000 }),
        page.click("#complete-checkout"),
      ]);
      await page.waitForFunction(
        () =>
          (document.querySelector("main")?.textContent ?? "").includes(
            "Your cloud subscription is active",
          ),
        undefined,
        { timeout: 20000 },
      );
      check(
        "Checkout return verified ownership, activated subscription, and stripped session_id from URL",
        !page.url().includes("session_id=") &&
          ((await page.textContent("main")) ?? "").includes("Active"),
        page.url(),
      );
      await saveShot(page, "02-billing-active-after-checkout.png");

      // Care access is now granted on /app!
      await page.goto(`${browserUrl}/app`, { waitUntil: "load" });
      await page.fill("#new-nickname", "Sunny");
      await page.click("form:has(#new-nickname) button[type=submit]");
      await page.waitForFunction(
        () =>
          (document.querySelector("main")?.textContent ?? "").includes("Sunny"),
        undefined,
        { timeout: 15000 },
      );
      check("active subscriber can create child profiles on /app", true);

      // Foreign Checkout session return is rejected!
      await page.goto(
        `${browserUrl}/app/billing?checkout=success&session_id=cs_test_foreign_other_user_999`,
        { waitUntil: "load" },
      );
      await page.waitForFunction(
        () =>
          (document.querySelector("main")?.textContent ?? "").includes(
            "Checkout session not found",
          ),
        undefined,
        { timeout: 15000 },
      );
      check(
        "foreign Checkout session return rejected with not-found notice",
        true,
      );

      // Open Stripe Billing Portal from Active state.
      await page.goto(`${browserUrl}/app/billing`, { waitUntil: "load" });
      await Promise.all([
        page.waitForURL(new RegExp(`^${mock.base}/hosted/portal/bps_e2e_`), {
          timeout: 20000,
        }),
        page.click('button:has-text("Manage billing in Stripe")'),
      ]);
      const cfgReq = mock.state.requests.find(
        (r) =>
          r.method === "POST" && r.path === "/v1/billing_portal/configurations",
      );
      check(
        "Portal created with period-end cancel config and redirected to hosted Portal",
        Boolean(cfgReq) &&
          cfgReq.params.get("features[subscription_cancel][mode]") ===
            "at_period_end" &&
          cfgReq.params.get("features[subscription_update][enabled]") ===
            "false" &&
          page.url().startsWith(`${mock.base}/hosted/portal/bps_e2e_`),
        page.url(),
      );
      await Promise.all([
        page.waitForURL(`${browserUrl}/app/billing`, { timeout: 20000 }),
        page.click("#return-app"),
      ]);
      check("Portal return link lands back on /app/billing", true);

      mock.state.failNext.add("POST /v1/billing_portal/sessions");
      await page
        .getByRole("button", { name: "Manage billing in Stripe" })
        .click();
      await page
        .getByText(
          "The Billing Portal is temporarily unavailable. Try again in a moment.",
        )
        .waitFor();
      check("Portal Stripe outage shows a retryable inline notice", true);

      // Transition mirror to cancel_at_period_end via signed webhook → capture screenshot.
      const row = (
        await pool.query(
          `SELECT "stripe_customer_id", "stripe_subscription_id" FROM "subscription"
           WHERE "user_id" = (SELECT "id" FROM "user" WHERE "email" = $1)`,
          [email],
        )
      ).rows[0];
      const periodEndEpoch = Math.floor(Date.now() / 1000) + 25 * 86400;
      const cancelBody = JSON.stringify({
        id: `evt_cancel_ui_${runId}`,
        type: "customer.subscription.updated",
        data: {
          object: {
            id: row.stripe_subscription_id,
            customer: row.stripe_customer_id,
            status: "active",
            cancel_at_period_end: true,
            items: {
              data: [
                {
                  current_period_end: periodEndEpoch,
                  price: { id: EXPECTED_PRICE_ID },
                },
              ],
            },
          },
        },
      });
      const cancelRes = await fetchRoute("/api/stripe/webhook", {
        method: "POST",
        headers: signedWebhookHeaders(cancelBody),
        body: cancelBody,
      });
      check(
        "signed cancel_at_period_end webhook → 200",
        cancelRes.response.status === 200,
        `status=${cancelRes.response.status}`,
      );
      await page.goto(`${browserUrl}/app/billing`, { waitUntil: "load" });
      const cancelingText = (await page.textContent("main")) ?? "";
      check(
        "billing page renders Canceling at period end state",
        cancelingText.includes("Canceling at period end") &&
          cancelingText.includes("Export your data in Settings"),
        cancelingText.slice(0, 260),
      );
      await saveShot(page, "03-billing-canceling-period-end.png");

      // Transition mirror to past_due (within 7-day grace) via signed webhook → capture screenshot.
      mock.state.subscriptions.set(row.stripe_subscription_id, {
        id: row.stripe_subscription_id,
        object: "subscription",
        customer: row.stripe_customer_id,
        status: "past_due",
        cancel_at_period_end: false,
        items: {
          data: [
            {
              current_period_end: periodEndEpoch,
              price: { id: EXPECTED_PRICE_ID },
            },
          ],
        },
      });
      const pastDueBody = JSON.stringify({
        id: `evt_pastdue_ui_${runId}`,
        type: "customer.subscription.updated",
        data: {
          object: {
            id: row.stripe_subscription_id,
            customer: row.stripe_customer_id,
            status: "past_due",
            cancel_at_period_end: false,
            items: {
              data: [
                {
                  current_period_end: periodEndEpoch,
                  price: { id: EXPECTED_PRICE_ID },
                },
              ],
            },
          },
        },
      });
      const pastDueRes = await fetchRoute("/api/stripe/webhook", {
        method: "POST",
        headers: signedWebhookHeaders(pastDueBody),
        body: pastDueBody,
      });
      check(
        "signed past_due webhook → 200",
        pastDueRes.response.status === 200,
        `status=${pastDueRes.response.status}`,
      );
      await page.goto(`${browserUrl}/app/billing`, { waitUntil: "load" });
      const pastDueText = (await page.textContent("main")) ?? "";
      check(
        "billing page renders 7-day failed-renewal grace state",
        pastDueText.includes("Payment failed — 7-day grace") &&
          pastDueText.includes("Update payment method in Stripe"),
        pastDueText.slice(0, 260),
      );
      await saveShot(page, "04-billing-past-due-grace.png");

      // Mobile viewport (375px): zero horizontal scroll.
      await page.setViewportSize({ width: 375, height: 812 });
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      check("mobile 375px viewport has no horizontal overflow", !overflow);
      await saveShot(page, "05-billing-mobile-375.png");
    } finally {
      await browser.close();
    }
  } finally {
    await pool.end();
    await new Promise((resolve) => mock.server.close(resolve));
  }
}

async function runSelfhostPhase() {
  section("Self-host billing 404 without Stripe (AC-12; FR-26)");
  for (const path of ["/app/billing", "/app/billing/extra"]) {
    const res = await fetchRoute(path);
    check(
      `GET ${path} → 404 JSON`,
      res.response.status === 404 &&
        res.contentType.includes("application/json"),
      `status=${res.response.status} type=${res.contentType}`,
    );
  }
  const wh = await fetchRoute("/api/stripe/webhook", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  check(
    "POST /api/stripe/webhook → 404 JSON",
    wh.response.status === 404 && wh.contentType.includes("application/json"),
    `status=${wh.response.status}`,
  );

  // Authenticated self-host user gets full care access with NO Billing link.
  const { browser, page } = await newPage(false);
  try {
    const email = `selfhost-nobilling-${Date.now().toString(36)}@local.example`;
    await page.goto(`${baseUrl}/sign-up`, { waitUntil: "load" });
    await page.fill("#email", email);
    await page.fill("#password", "selfhost-pass-123456");
    await page.click("button[type=submit]");
    await page.waitForFunction(
      () =>
        Array.from(document.querySelectorAll("p[role=status]")).some((p) =>
          /Your account is ready/i.test(p.textContent ?? ""),
        ),
      undefined,
      { timeout: 20000 },
    );
    await page.goto(`${baseUrl}/app`, { waitUntil: "load" });
    const navLinks = await page.locator("nav a").allTextContents();
    check(
      "self-host /app nav has no Billing link",
      !navLinks.some((t) => /billing/i.test(t)),
      JSON.stringify(navLinks),
    );
    await page.goto(`${baseUrl}/app/settings`, { waitUntil: "load" });
    const settingsBillingCount = await page
      .locator('a[href="/app/billing"]')
      .count();
    check(
      "self-host /app/settings has no /app/billing link",
      settingsBillingCount === 0,
      `count=${settingsBillingCount}`,
    );
    const authBillingResp = await page.request.get(`${baseUrl}/app/billing`);
    check(
      "authenticated self-host GET /app/billing → 404",
      authBillingResp.status() === 404,
      `status=${authBillingResp.status()}`,
    );
  } finally {
    await browser.close();
  }
}

if (values.phase === "cloud") {
  await runCloudPhase();
} else if (values.phase === "selfhost") {
  await runSelfhostPhase();
} else {
  console.error("Usage: --phase cloud|selfhost");
  process.exit(2);
}

console.log(
  `\nE2E billing-ui (${values.phase}): ${passes} passed, ${failures} failed`,
);
if (failures > 0) process.exit(1);

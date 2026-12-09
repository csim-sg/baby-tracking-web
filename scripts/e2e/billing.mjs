// Cloud billing E2E (issue #29; AC-09/AC-10/AC-11/AC-14; FR-27/FR-30/FR-31/
// FR-32/FR-33; TR-07). Run against the PRODUCTION build on a free port:
//
//   npm run build
//   DEPLOYMENT_MODE=cloud CLOUD_APP_ENABLED=true \
//     DATABASE_URL=… AUTH_SECRET=… \
//     APP_URL=https://127.0.0.1:TLS_PORT \
//     SMTP_HOST=… SMTP_PORT=… SMTP_USER=… SMTP_PASSWORD=… \
//     STRIPE_SECRET_KEY=sk_test_placeholder STRIPE_WEBHOOK_SECRET=whsec_e2e_local \
//     STRIPE_PRICE_ID=price_test_monthly_sgd5 \
//     STRIPE_API_BASE=http://127.0.0.1:9 \
//     PORT=4740 npm run start &
//   BASE_URL=http://127.0.0.1:4740 DATABASE_URL=… MAILPIT_HTTP_URL=… \
//     SERVER_LOG=/tmp/opencode/p29/server.log \
//     node scripts/e2e/billing.mjs
//
// APP_URL is https in cloud (FR-40), so the runner fronts the plain-HTTP
// server with a local TLS terminator on TLS_PORT (the #24 secure-cookie
// phase pattern); the browser browses https://127.0.0.1:TLS_PORT.
//
// Stripe is HERMETIC: STRIPE_API_BASE points at a dead local endpoint (the
// documented test-only seam in src/server/billing/stripe-client.ts), the
// webhook secret is local, and every delivery is a LOCALLY SIGNED fixture
// (`t=<unix>,v1=<hmac_sha256(secret, "<t>.<body>")>`). Subscription
// snapshots arrive inside subscription.* event payloads exactly as Stripe
// sends them; initial activation uses a direct mirror insert (the fixture
// for the pre-checkout state) — no Stripe account, no credentials, no
// external calls. Reconciliation attempts against the dead endpoint prove
// the FR-31 outage behavior (no idle grant; local grace/expiry retained).
//
// Proven end to end here: cloud /readyz 200 with every check ok (incl.
// stripe), billing-only onboarding (care denied PAYMENT_REQUIRED, settings
// + export reachable), entitlement denial on the wire for reads and
// writes, the lock transition over a REAL webhook delivery (sessions
// revoked server-side, pre-lock session denied, sign-in refused with no
// session minted), duplicate-id idempotency, signature negatives, 5xx
// retry, resubscription clearing the access-end timestamp, and no
// payload/email leakage in the server log (FR-38).
import { createHmac } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    "base-url": {
      type: "string",
      default: process.env.BASE_URL ?? "http://127.0.0.1:4740",
    },
    // The browser browses the APP_URL origin (https through the runner's
    // local TLS terminator — FR-40 requires https in cloud); node-side
    // fetches target the plain HTTP origin directly.
    "browser-base-url": {
      type: "string",
      default:
        process.env.BROWSER_BASE_URL ??
        process.env.APP_URL ??
        "https://127.0.0.1:4741",
    },
  },
  strict: true,
});

const baseUrl = values["base-url"].replace(/\/$/, "");
const browserUrl = values["browser-base-url"].replace(/\/$/, "");
const DATABASE_URL = process.env.DATABASE_URL;
const MAILPIT_HTTP_URL = process.env.MAILPIT_HTTP_URL;
const SERVER_LOG = process.env.SERVER_LOG;
const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET ?? "whsec_e2e_local";
const CHROME = process.env.PARITY_CHROME_EXECUTABLE || undefined;

let failures = 0;
let passes = 0;
/** Module-scoped so the cookie/session helpers can reach the live database. */
let pool;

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

async function db() {
  const { Pool } = await import("pg");
  return new Pool({ connectionString: DATABASE_URL });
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
    ignoreHTTPSErrors: ignoreHttpsErrors === true,
  });
  const page = await context.newPage();
  return { browser, context, page };
}

async function drainMailpit() {
  if (!MAILPIT_HTTP_URL) throw new Error("MAILPIT_HTTP_URL is required");
  await fetch(`${MAILPIT_HTTP_URL.replace(/\/$/, "")}/api/v1/messages`, {
    method: "DELETE",
  });
}

async function latestMailTo(address) {
  const listResponse = await fetch(
    `${MAILPIT_HTTP_URL.replace(/\/$/, "")}/api/v1/search?query=${encodeURIComponent(address)}`,
  );
  const list = await listResponse.json();
  const message = list.messages?.[0];
  if (!message) return null;
  const detail = await (
    await fetch(
      `${MAILPIT_HTTP_URL.replace(/\/$/, "")}/api/v1/message/${message.ID}`,
    )
  ).json();
  return { subject: detail.Subject ?? "", text: detail.Text ?? "" };
}

async function signUpViaUi(page, email, password) {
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
}

/** Attempts a UI sign-in and returns the status notice text (no URL wait). */
async function signInAttemptViaUi(page, email, password) {
  await page.goto(`${browserUrl}/sign-in`, { waitUntil: "load" });
  await page.fill("#email", email);
  await page.fill("#password", password);
  await page.click("button[type=submit]");
  await page.waitForSelector("p[role=status]", { timeout: 20000 });
  return (await page.textContent("p[role=status]")) ?? "";
}

/** Signs in via the UI and waits for the authenticated landing page. */
async function signInViaUi(page, email, password, target = "/app") {
  await page.goto(`${browserUrl}/sign-in`, { waitUntil: "load" });
  await page.fill("#email", email);
  await page.fill("#password", password);
  await page.click("button[type=submit]");
  await page.waitForURL(`${browserUrl}${target}`, { timeout: 20000 });
}

/** Locally signed webhook fixture headers (Stripe signature scheme). */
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

function stripeEventJson(id, type, object) {
  return JSON.stringify({ id, type, data: { object } });
}

function subscriptionObject(overrides) {
  return {
    id: overrides.id,
    customer: overrides.customer,
    status: overrides.status,
    cancel_at_period_end: overrides.cancelAtPeriodEnd ?? false,
    items: {
      data: [
        {
          current_period_end:
            overrides.periodEndEpoch ?? Math.floor(Date.now() / 1000) + 86400,
          price: { id: "price_test_monthly_sgd5" },
        },
      ],
    },
  };
}

async function deliverWebhook(label, body, expectStatus, expectBodyMarker) {
  const { response, body: responseBody } = await fetchRoute(
    "/api/stripe/webhook",
    {
      method: "POST",
      headers: signedWebhookHeaders(body),
      body,
    },
  );
  check(
    `${label} → ${expectStatus}${expectBodyMarker ? ` with ${expectBodyMarker}` : ""}`,
    response.status === expectStatus &&
      (!expectBodyMarker || responseBody.includes(expectBodyMarker)),
    `status ${response.status} body ${responseBody.slice(0, 160)}`,
  );
  return responseBody;
}

// ---------------------------------------------------------------------------
async function run() {
  pool = await db();
  const runId = `${Date.now().toString(36)}`;
  const emailA = `billing-a-${runId}@test.example`;
  const emailB = `billing-b-${runId}@test.example`;
  const password = "billing-e2e-pass-123456";

  section("Cloud readiness with the stripe check registered (FR-40/#29)");
  {
    const { response, body, contentType } = await fetchRoute("/readyz");
    let parsed = null;
    try {
      parsed = JSON.parse(body);
    } catch {
      /* handled below */
    }
    check(
      "/readyz is 200 JSON (every check ok)",
      response.status === 200 && contentType.includes("application/json"),
      `status ${response.status}`,
    );
    const byName = Object.fromEntries(
      (parsed?.checks ?? []).map((entry) => [entry.name, entry.status]),
    );
    check(
      "every catalog check is ok (database, auth, smtp, stripe)",
      byName.database === "ok" &&
        byName.auth === "ok" &&
        byName.smtp === "ok" &&
        byName.stripe === "ok",
      JSON.stringify(byName),
    );
    check(
      "mode is cloud and status ok",
      parsed?.mode === "cloud" && parsed?.status === "ok",
      JSON.stringify({ mode: parsed?.mode, status: parsed?.status }),
    );
  }
  {
    const { response, body, contentType } = await fetchRoute("/");
    check(
      "/ stays 200 HTML and loads no GTM without analytics consent",
      response.status === 200 &&
        contentType.includes("text/html") &&
        !body.includes("googletagmanager.com"),
      `status ${response.status} type ${contentType}`,
    );
    const health = await fetchRoute("/healthz");
    check(
      "/healthz stays 200 JSON",
      health.response.status === 200 &&
        health.contentType.includes("application/json"),
      `status ${health.response.status}`,
    );
  }

  // --- identity: two verified cloud accounts ------------------------------
  section("Identity setup: two verified cloud accounts (FR-05/FR-06)");
  await drainMailpit();
  const {
    browser: browserA,
    context: contextA,
    page: pageA,
  } = await newPage(true);
  await signUpViaUi(pageA, emailA, password);
  const mailA = await latestMailTo(emailA);
  check(
    "verification email delivered for account A",
    mailA !== null && mailA.text.includes("/verify-email?token="),
    mailA ? mailA.subject : "none",
  );
  const tokenA = new URL(
    mailA.text.match(/https?:\/\/\S*verify-email\?token=([^\s"']+)/)?.[0],
  ).searchParams.get("token");
  await pageA.goto(`${browserUrl}/verify-email?token=${tokenA}`, {
    waitUntil: "load",
  });
  await pageA.waitForFunction(
    () =>
      /verified|invalid|expired/i.test(
        document.querySelector("p[role=status]")?.textContent ?? "",
      ),
    undefined,
    { timeout: 30000 },
  );
  await pageA.goto(`${browserUrl}/app`, { waitUntil: "load" });
  check(
    "account A verified and auto-signed-in to /app",
    pageA.url().includes("/app"),
    pageA.url(),
  );

  const {
    browser: browserB,
    context: contextB,
    page: pageB,
  } = await newPage(true);
  await signUpViaUi(pageB, emailB, password);
  const mailB = await latestMailTo(emailB);
  const tokenB = new URL(
    mailB.text.match(/https?:\/\/\S*verify-email\?token=([^\s"']+)/)?.[0],
  ).searchParams.get("token");
  await pageB.goto(`${browserUrl}/verify-email?token=${tokenB}`, {
    waitUntil: "load",
  });
  await pageB.waitForFunction(
    () =>
      /verified|invalid|expired/i.test(
        document.querySelector("p[role=status]")?.textContent ?? "",
      ),
    undefined,
    { timeout: 30000 },
  );
  await pageB.goto(`${browserUrl}/app`, { waitUntil: "load" });
  check(
    "account B verified and auto-signed-in to /app",
    pageB.url().includes("/app"),
    pageB.url(),
  );

  const userIdA = (
    await pool.query(`SELECT id FROM "user" WHERE email = $1`, [emailA])
  ).rows[0].id;
  const userIdB = (
    await pool.query(`SELECT id FROM "user" WHERE email = $1`, [emailB])
  ).rows[0].id;

  // --- billing-only onboarding (never subscribed) --------------------------
  section(
    "Billing-only onboarding: care denied, settings reachable (FR-11/FR-27)",
  );
  await pageA.goto(`${browserUrl}/app`, { waitUntil: "load" });
  const billingOnlyNotice = await pageA.textContent("main");
  check(
    "dashboard shows the subscription requirement (server-side denial through the real loader)",
    billingOnlyNotice.includes("A subscription is required"),
    billingOnlyNotice.slice(0, 200),
  );
  await pageA.goto(`${browserUrl}/app/settings`, { waitUntil: "load" });
  check(
    "settings page reachable for billing-only (FR-11)",
    pageA.url().includes("/app/settings"),
    pageA.url(),
  );
  {
    // Export through the real anchor download: 200 attachment, no-store.
    const download = await Promise.all([
      pageA.waitForEvent("download", { timeout: 20000 }),
      pageA.click('a[href="/app/settings/export"]'),
    ]).then(([download]) => download.path());
    const stat = statSync(download, { throwIfNoEntry: false });
    check(
      "billing-only export downloads (200 attachment)",
      Boolean(stat),
      "no download",
    );
    const head = await fetchRoute("/app/settings/export", {
      headers: { cookie: await sessionCookieFor(userIdA) },
    });
    check(
      "billing-only export endpoint: 200 JSON, no-store",
      head.response.status === 200 &&
        head.contentType.includes("application/json") &&
        head.response.headers.get("cache-control") === "no-store",
      `status ${head.response.status}`,
    );
  }

  // --- activate account B; capture the real care-write endpoint -----------
  section("Account B activated (mirror fixture); care surface works");
  await pool.query(
    `INSERT INTO "subscription"
      ("user_id", "stripe_customer_id", "stripe_subscription_id", "price_id", "status", "current_period_end", "created_at", "updated_at")
     VALUES ($1, $2, $3, 'price_test_monthly_sgd5', 'active', now() + interval '30 days', now(), now())`,
    [userIdB, `cus_b_${runId}`, `sub_b_${runId}`],
  );
  await pageB.goto(`${browserUrl}/app`, { waitUntil: "load" });
  // Capture the create-child POST endpoint from REAL browser traffic.
  await pageB.evaluate(() => {
    window.__rpcLog = [];
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const response = await originalFetch(...args);
      const url = typeof args[0] === "string" ? args[0] : (args[0]?.url ?? "");
      if (
        url.includes("_serverFn") &&
        (args[1]?.method ?? "GET").toUpperCase() === "POST"
      ) {
        window.__rpcLog.push(url);
      }
      return response;
    };
  });
  await pageB.fill("#new-nickname", "Probe Child");
  await pageB.click("form:has(#new-nickname) button[type=submit]");
  await pageB.waitForFunction(
    () => (window.__rpcLog ?? []).length > 0,
    undefined,
    { timeout: 20000 },
  );
  const writeUrlB = (await pageB.evaluate(() => window.__rpcLog?.[0])) ?? "";
  const writePath = writeUrlB.match(
    /^(\/_serverFn\/[0-9a-f]+[0-9a-f/]*?)(\?|$)/,
  )?.[1];
  check(
    "captured the create-child mutation endpoint from real traffic",
    Boolean(writePath),
    writeUrlB.slice(0, 120),
  );
  // The payload B's browser sent (captured via request postData through CDP
  // is unreliable in core; instead the SAME payload shape is built from the
  // wire encoder used by logs.mjs — but simpler: read it from the RPC log
  // entry's request. We re-capture with postData via a fresh create.
  let writePayloadB;
  {
    await pageB.evaluate(() => {
      window.__rpcCapture = [];
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (...args) => {
        if (
          typeof args[0] === "string" &&
          args[0].includes("_serverFn") &&
          (args[1]?.method ?? "").toUpperCase() === "POST"
        ) {
          window.__rpcCapture.push({
            url: args[0],
            body: args[1]?.body ?? "",
            headers: args[1]?.headers ?? {},
          });
        }
        return originalFetch(...args);
      };
    });
    await pageB.fill("#new-nickname", "Probe Child 2");
    await pageB.click("form:has(#new-nickname) button[type=submit]");
    await pageB.waitForFunction(
      () => (window.__rpcCapture ?? []).length > 0,
      undefined,
      { timeout: 20000 },
    );
    const captured = await pageB.evaluate(() => window.__rpcCapture?.[0]);
    writePayloadB = captured?.body ?? "";
    check(
      "captured the exact wire payload of a care write",
      writePayloadB.includes("nickname") && writePayloadB.length > 10,
      writePayloadB.slice(0, 160),
    );
  }

  // --- entitlement denial on the wire (billing-only A) ---------------------
  section(
    "Wire-level entitlement denial for billing-only (FR-27, direct server-op)",
  );
  {
    const cookieA = await sessionCookieFor(userIdA);
    const response = await fetch(new URL(writePath, baseUrl), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tsr-serverFn": "true",
        // TanStack's server-function CSRF middleware checks Sec-Fetch-Site
        // FIRST (the browser always sends it); a same-origin marker is what
        // a real same-origin browser request carries.
        "sec-fetch-site": "same-origin",
        cookie: cookieA,
        origin: browserUrl,
      },
      body: writePayloadB,
    });
    const text = await response.text();
    check(
      "billing-only create-child → PAYMENT_REQUIRED envelope (no data)",
      response.status === 200 &&
        text.includes("PAYMENT_REQUIRED") &&
        text.includes("subscription is required"),
      `status ${response.status} body ${text.slice(0, 160)}`,
    );
    const rows = await pool.query(
      `SELECT count(*)::int AS n FROM "child_profile" WHERE "user_id" = $1`,
      [userIdA],
    );
    check(
      "no child row created for the billing-only account",
      rows.rows[0].n === 0,
      `rows ${rows.rows[0].n}`,
    );
  }

  // --- activate account A via the mirror fixture ---------------------------
  section("Account A activated; care surface works");
  await pool.query(
    `INSERT INTO "subscription"
      ("user_id", "stripe_customer_id", "stripe_subscription_id", "price_id", "status", "current_period_end", "created_at", "updated_at")
     VALUES ($1, $2, $3, 'price_test_monthly_sgd5', 'active', now() + interval '30 days', now(), now())`,
    [userIdA, `cus_a_${runId}`, `sub_a_${runId}`],
  );
  await pageA.goto(`${browserUrl}/app`, { waitUntil: "load" });
  {
    const main = await pageA.textContent("main");
    check(
      "full account dashboard serves care data (no denial notice)",
      !main.includes("A subscription is required"),
      main.slice(0, 160),
    );
  }
  await pageA.fill("#new-nickname", "Active Child");
  await pageA.click("form:has(#new-nickname) button[type=submit]");
  await pageA.waitForFunction(
    () =>
      Array.from(document.querySelectorAll("li")).some((li) =>
        li.textContent?.includes("Active Child"),
      ),
    undefined,
    { timeout: 20000 },
  );
  check("full account can create a child (write entitlement granted)", true);

  // --- pre-lock session capture --------------------------------------------
  section("Pre-lock session captured in a second context (AC-10)");
  const { context: contextA2, page: pageA2 } = await newPage(true);
  await signInViaUi(pageA2, emailA, password);
  check(
    "second (pre-lock) session signed in to /app",
    pageA2.url().includes("/app"),
    pageA2.url(),
  );

  // --- THE LOCK TRANSITION over a real signed webhook ----------------------
  section("Lock transition via customer.subscription.deleted (FR-33/OD-01)");
  const preLockCookie = await sessionCookieFor(userIdA, 1);
  {
    const body = stripeEventJson(
      `evt_e2e_deleted_${runId}`,
      "customer.subscription.deleted",
      subscriptionObject({
        id: `sub_a_${runId}`,
        customer: `cus_a_${runId}`,
        status: "canceled",
      }),
    );
    await deliverWebhook("valid signed deletion", body, 200, '"received":true');
    const mirror = (
      await pool.query(
        `SELECT status, access_end_at FROM "subscription" WHERE "user_id" = $1`,
        [userIdA],
      )
    ).rows[0];
    check(
      "mirror canceled with the access-end timestamp set",
      mirror?.status === "canceled" && mirror?.access_end_at !== null,
      JSON.stringify(mirror),
    );
    const sessions = (
      await pool.query(
        `SELECT count(*)::int AS n FROM "session" WHERE "userId" = $1`,
        [userIdA],
      )
    ).rows[0].n;
    check(
      "ALL session rows of the user were revoked server-side",
      sessions === 0,
      `rows ${sessions}`,
    );
  }
  {
    // The pre-lock context reloads /app: the session is gone → 302 sign-in.
    const response = await pageA2.goto(`${browserUrl}/app`, {
      waitUntil: "load",
    });
    check(
      "pre-lock session cannot reach /app (redirected to /sign-in)",
      pageA2.url().includes("/sign-in"),
      `landed ${pageA2.url()}`,
    );
    void response;
  }
  {
    // Wire-level server-op with the PRE-LOCK cookie: denied, no data.
    const response = await fetch(new URL(writePath, baseUrl), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tsr-serverFn": "true",
        "sec-fetch-site": "same-origin",
        cookie: preLockCookie,
        origin: browserUrl,
      },
      body: writePayloadB,
    });
    const text = await response.text();
    check(
      "pre-lock session cannot write (UNAUTHENTICATED envelope, no row)",
      text.includes("UNAUTHENTICATED"),
      `status ${response.status} body ${text.slice(0, 160)}`,
    );
    const rows = (
      await pool.query(
        `SELECT count(*)::int AS n FROM "child_profile" WHERE "user_id" = $1`,
        [userIdA],
      )
    ).rows[0].n;
    check(
      "no care row created through the pre-lock session",
      rows === 1,
      `rows ${rows}`,
    );
  }
  {
    // Settings/export with a dead session: unauthenticated redirects.
    const settings = await fetchRoute("/app/settings", {
      headers: { cookie: preLockCookie },
    });
    check(
      "settings with the revoked cookie redirects to /sign-in",
      settings.response.status === 302 &&
        settings.response.headers.get("location")?.includes("/sign-in"),
      `status ${settings.response.status}`,
    );
  }
  {
    // Sign-in refusal: correct credentials, refused BEFORE minting.
    const before = (
      await pool.query(
        `SELECT count(*)::int AS n FROM "session" WHERE "userId" = $1`,
        [userIdA],
      )
    ).rows[0].n;
    const notice = await signInAttemptViaUi(pageA2, emailA, password);
    check(
      "sign-in for the locked account is refused (uniform invalid-credentials message)",
      notice.includes("Invalid email or password"),
      notice,
    );
    const after = (
      await pool.query(
        `SELECT count(*)::int AS n FROM "session" WHERE "userId" = $1`,
        [userIdA],
      )
    ).rows[0].n;
    check(
      "refused sign-in minted NO session row",
      before === 0 && after === 0,
      `before ${before} after ${after}`,
    );
  }

  // --- idempotency + signature negatives -----------------------------------
  section("Idempotency and signature negatives (TR-07/FR-30)");
  {
    const body = stripeEventJson(
      `evt_e2e_deleted_${runId}`,
      "customer.subscription.deleted",
      subscriptionObject({
        id: `sub_a_${runId}`,
        customer: `cus_a_${runId}`,
        status: "canceled",
      }),
    );
    const responseBody = await deliverWebhook(
      "duplicate delivery",
      body,
      200,
      '"duplicate":true',
    );
    const event = (
      await pool.query(
        `SELECT count(*)::int AS n FROM "stripe_event" WHERE "id" = $1`,
        [`evt_e2e_deleted_${runId}`],
      )
    ).rows[0].n;
    check("duplicate recorded exactly once", event === 1, `rows ${event}`);
    void responseBody;
  }
  {
    const missing = await fetchRoute("/api/stripe/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    check(
      "missing signature → 400 invalid_signature",
      missing.response.status === 400 &&
        missing.body.includes("invalid_signature"),
      `status ${missing.response.status}`,
    );
    const body = stripeEventJson(
      `evt_e2e_tamper_${runId}`,
      "customer.subscription.deleted",
      { id: "sub_x", customer: "cus_x", status: "canceled" },
    );
    const headers = signedWebhookHeaders(body);
    const tampered = await fetchRoute("/api/stripe/webhook", {
      method: "POST",
      headers,
      body: body + " ",
    });
    check(
      "tampered body with a valid signature → 400",
      tampered.response.status === 400 &&
        tampered.body.includes("invalid_signature"),
      `status ${tampered.response.status}`,
    );
    const wrongSecretBody = body;
    const wrongHeaders = {
      "content-type": "application/json",
      "stripe-signature": (() => {
        const timestamp = Math.floor(Date.now() / 1000);
        const v1 = createHmac("sha256", "whsec_wrong_secret")
          .update(`${timestamp}.${wrongSecretBody}`)
          .digest("hex");
        return `t=${timestamp},v1=${v1}`;
      })(),
    };
    const wrong = await fetchRoute("/api/stripe/webhook", {
      method: "POST",
      headers: wrongHeaders,
      body: wrongSecretBody,
    });
    check(
      "signature from a wrong secret → 400",
      wrong.response.status === 400,
      `status ${wrong.response.status}`,
    );
  }

  // --- transient failure → 5xx, retry after recovery ------------------------
  section("Transient failure answers 5xx and retries (FR-30/TR-07)");
  {
    const trigger = `tests_e2e_evt_${runId.replace(/[^a-z0-9]/g, "")}`;
    await pool.query(
      `CREATE OR REPLACE FUNCTION ${trigger}_raise() RETURNS trigger LANGUAGE plpgsql AS $fn$ BEGIN RAISE EXCEPTION 'injected failure (e2e)'; END; $fn$;`,
    );
    await pool.query(
      `CREATE TRIGGER ${trigger} BEFORE INSERT ON "stripe_event" FOR EACH ROW EXECUTE FUNCTION ${trigger}_raise();`,
    );
    const body = stripeEventJson(
      `evt_e2e_transient_${runId}`,
      "customer.subscription.created",
      subscriptionObject({
        id: `sub_a_${runId}`,
        customer: `cus_a_${runId}`,
        status: "canceled",
      }),
    );
    await deliverWebhook("transient failure", body, 503, "webhook_retryable");
    await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON "stripe_event"`);
    await pool.query(`DROP FUNCTION IF EXISTS ${trigger}_raise()`);
    await deliverWebhook("retry after recovery", body, 200, '"received":true');
  }

  // --- resubscription clears the access-end timestamp (AC-14 anchor) -------
  section("Resubscription: access-end timestamp cleared, access restored");
  {
    const body = stripeEventJson(
      `evt_e2e_resub_${runId}`,
      "customer.subscription.created",
      subscriptionObject({
        id: `sub_a2_${runId}`,
        customer: `cus_a_${runId}`,
        status: "active",
        periodEndEpoch: Math.floor(Date.now() / 1000) + 30 * 86400,
      }),
    );
    await deliverWebhook(
      "resubscription created",
      body,
      200,
      '"received":true',
    );
    const mirror = (
      await pool.query(
        `SELECT status, stripe_subscription_id, access_end_at FROM "subscription" WHERE "user_id" = $1`,
        [userIdA],
      )
    ).rows[0];
    check(
      "mirror active on the NEW subscription with the timestamp cleared",
      mirror?.status === "active" &&
        mirror?.stripe_subscription_id === `sub_a2_${runId}` &&
        mirror?.access_end_at === null,
      JSON.stringify(mirror),
    );
    // Non-active mirror update path: sign-in works again and /app serves.
    await signInViaUi(pageA2, emailA, password);
    check(
      "sign-in works again after resubscription",
      pageA2.url().includes("/app"),
      pageA2.url(),
    );
  }

  // --- Stripe unreachable: no idle grant (FR-31/AC-11) ----------------------
  section(
    "Stripe unreachable: local grace retained, expired mirror never grants",
  );
  {
    // past_due FRESH (grace): reconcile against the dead endpoint fails —
    // the LOCAL grace keeps access (a failed reconcile never revokes).
    await pool.query(
      `UPDATE "subscription" SET "status" = 'past_due', "payment_failed_at" = now(), "updated_at" = now() WHERE "user_id" = $1`,
      [userIdA],
    );
    const grace = await pageA2.goto(`${browserUrl}/app`, { waitUntil: "load" });
    check(
      "past_due within grace keeps full access while Stripe is unreachable",
      pageA2.url().includes("/app"),
      `landed ${pageA2.url()}`,
    );
    void grace;
    // Grace expired: locked — the outage never grants.
    await pool.query(
      `UPDATE "subscription" SET "payment_failed_at" = now() - interval '8 days', "updated_at" = now() WHERE "user_id" = $1`,
      [userIdA],
    );
    const notice = await signInAttemptViaUi(pageA2, emailA, password);
    check(
      "expired grace under a Stripe outage still refuses sign-in",
      notice.includes("Invalid email or password"),
      notice,
    );
    const sessions = (
      await pool.query(
        `SELECT count(*)::int AS n FROM "session" WHERE "userId" = $1`,
        [userIdA],
      )
    ).rows[0].n;
    check(
      "no session exists for the expired account",
      sessions === 0,
      `rows ${sessions}`,
    );
  }

  // --- restore A to active so the log-scan phase has stable state -----------
  section("Restore A to an active mirror (stable end state)");
  {
    const body = stripeEventJson(
      `evt_e2e_restore_${runId}`,
      "customer.subscription.updated",
      subscriptionObject({
        id: `sub_a2_${runId}`,
        customer: `cus_a_${runId}`,
        status: "active",
        periodEndEpoch: Math.floor(Date.now() / 1000) + 30 * 86400,
      }),
    );
    await deliverWebhook("restore to active", body, 200, '"received":true');
  }

  // --- no payload/email leakage in the server log (FR-30/FR-38) -------------
  section("Server log carries no payload, email or Stripe ids (FR-30/FR-38)");
  if (SERVER_LOG) {
    const log = readFileSync(SERVER_LOG, "utf8");
    const markers = [
      emailA,
      emailB,
      `cus_a_${runId}`,
      `sub_a_${runId}`,
      "client_reference_id",
      "checkout.session",
    ];
    for (const marker of markers) {
      check(
        `log contains no "${marker.slice(0, 24)}"`,
        !log.includes(marker),
        "leaked",
      );
    }
  } else {
    check("SERVER_LOG not provided; log scan skipped by the runner", true);
  }

  await browserA.close();
  await browserB.close();
  contextA.close().catch(() => {});
  contextB.close().catch(() => {});
  contextA2.close().catch(() => {});
  await pool.end();

  console.log(`\nbilling E2E: ${passes} passed, ${failures} failed`);
  // Explicit exit: harness-side handles (keep-alive sockets, browser driver
  // teardown) must not hold the runner open after the summary.
  process.exit(failures > 0 ? 1 : 0);
}

/** Reads the Nth live session token for a user directly from the database. */
async function sessionCookieFor(userId, index = 0) {
  const rows = await pool.query(
    `SELECT "token" FROM "session" WHERE "userId" = $1 ORDER BY "createdAt" ASC OFFSET $2 LIMIT 1`,
    [userId, index],
  );
  const token = rows.rows[0]?.token;
  if (!token)
    throw new Error(`no session row for user ${userId} at index ${index}`);
  const signature = createHmac("sha256", process.env.AUTH_SECRET ?? "")
    .update(token)
    .digest("base64");
  return `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${signature}`)}`;
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});

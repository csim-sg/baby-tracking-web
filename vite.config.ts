import { defineConfig } from "vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { nitro } from "nitro/vite";
import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Explicit nitro route handlers (T1 finding F4: this TanStack Start version
// has no API-route mount and nitro does not scan server/routes/**).
//
// - Request logging (issue #33): the FIRST middleware, ahead of the digital
//   gate, so it wraps every request (the free `/` included) and observes the
//   final status. It opens the request scope (request id via
//   AsyncLocalStorage), echoes `x-request-id`, and writes one structured
//   JSON `http.request` line to stdout — the log-derived 5xx counter. It
//   imports no digital module, so `/` stays free of digital imports.
// - /healthz, /readyz: root-level liveness and readiness (FR-43) — never
//   /api/healthz or /api/readyz.
// - Digital surface gate (issue #24): /app (+ subtree) and the auth pages are
//   real SSR routes rendered by the framework renderer (`/**`). Their
//   fail-closed contract is carried by `digital-gate-middleware.ts`,
//   registered as a nitro MIDDLEWARE handler (`middleware: true`, route
//   "/**") so it runs BEFORE the renderer: not ready → 503 naming the
//   failure; `CLOUD_APP_ENABLED=false` → 404; ready but unknown digital
//   subpath → 404; ready `/app` without a session → 302 to /sign-in with a
//   local return path; ready exact pages → fall through to the renderer.
//   Nitro's built-in renderer streams only the SSR response BODY (every
//   document leaves it as 200 text/html), so non-200 digital statuses MUST
//   be produced before the renderer — the middleware (and the nitro
//   handlers below, which #22/#23 proved) are where statuses survive.
//   Proven per-status by scripts/smoke/runtime-modes.mjs on this exact
//   build. Server functions invoked by the rendered pages gate themselves
//   (src/server/auth/guard.ts) — a direct RPC call cannot bypass the gate.
// - /api/auth/** stays fail-closed because no real endpoint exists on this
//   stack (F4: auth runs through server functions, not an HTTP mount).
// - /api/stripe/webhook (issue #29): the real signed, idempotent Stripe
//   webhook handler — raw-body signature verification (no session, no
//   origin guard, and deliberately NOT the server-function 64 KB body
//   bound), event-id idempotency with 2xx only after durable processing,
//   and 5xx on transient failure so Stripe retries (FR-30/TR-07). The
//   digital gate middleware admits exactly this path and carries the
//   fail-closed contract (404 in self-host, 503 when cloud dependencies
//   are down); the handler re-checks readiness and the mode itself.
// - /app/settings/export (issue #28): the `account.export` endpoint — a real
//   JSON attachment with `Cache-Control: no-store` and a real 413 over the
//   32 MB cap (FR-35), which a server function cannot deliver (D1). The
//   digital gate middleware admits exactly this path (bounded matcher) and
//   carries the unauthenticated 302; the handler re-checks readiness and the
//   session itself (defense in depth, FR-13).
// - POST /marketing/withdraw (issue #53): the login-free consent-withdrawal
//   MUTATION (ADR-003 condition 6 — this stack's documents are GET-only, so
//   the state change is a Nitro POST handler; `method: "POST"` leaves the
//   GET confirmation document to its SSR route). The route is deliberately
//   NOT added to the digital-gate enumeration: no session is required and
//   the endpoint is gated only by its own flag. The GET document carries
//   no-store/no-referrer via the /marketing/** route rules below, and
//   /marketing/** never loads GTM (the root render flag is `/`-only).
// - RPC boundary (issue #34): `/_serverFn/**` is the server-function mount.
//   `security-middleware.ts` runs directly behind the request log, ahead of
//   the digital gate and before the framework parses a body — so every
//   rejection it answers is still inside the request scope and gets its
//   `http.request` line — to decide same-origin from the APP_URL allowlist
//   (typed 403) and to enforce the TR-12 64 KB body bound at read time
//   (declared over-length rejected unread; otherwise a hard cumulative cap
//   on the raw stream). The framework reads the request body before any
//   validator or handler runs, so a bound checked inside a handler was never
//   a boundary. Non-RPC paths return `undefined` immediately.
const serverHandlers = [
  {
    route: "/**",
    middleware: true,
    handler: "./src/server/handlers/request-log-middleware.ts",
  },
  {
    route: "/**",
    middleware: true,
    handler: "./src/server/handlers/security-middleware.ts",
  },
  {
    route: "/**",
    middleware: true,
    handler: "./src/server/handlers/digital-gate-middleware.ts",
  },
  { route: "/healthz", handler: "./src/server/handlers/healthz.ts" },
  { route: "/readyz", handler: "./src/server/handlers/readyz.ts" },
  {
    route: "/app/settings/export",
    handler: "./src/server/handlers/export.ts",
  },
  {
    route: "/marketing/withdraw",
    method: "POST" as const,
    handler: "./src/server/handlers/marketing-withdraw.ts",
  },
  {
    route: "/api/auth/**",
    handler: "./src/server/handlers/digital-fail-closed.ts",
  },
  {
    route: "/api/stripe/webhook",
    handler: "./src/server/handlers/stripe-webhook.ts",
  },
];

// TR-14 security headers. The renderer does not forward SSR-set headers,
// so static route rules carry them. Issue #34 makes this ONE application-
// wide rule: "The app MUST send" nosniff, the referrer policy and frame
// denial (SPEC TR-14), and the measured #24–#29 build left the free page,
// unknown paths, the server-function RPC mount, the webhook/API namespace
// and the health endpoints without all three. The headers never reach the
// document: the free sheet's parity baseline is unaffected (verified by
// `npm run parity:verify`) and `strict-origin-when-cross-origin` is the
// browsers' own default referrer policy.
const securityHeaders = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "X-Frame-Options": "DENY",
};
const securityRouteRules: Record<string, { headers: Record<string, string> }> = {
  "/**": { headers: securityHeaders },
  // /marketing/** (issue #53): the login-free withdrawal documents carry
  // no-store + no-referrer (plus nosniff/DENY). The token arrives in a
  // query/form value no cache or referrer may retain.
  "/marketing/**": {
    headers: {
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
    },
  },
};

export default defineConfig({
  plugins: [
    tanstackStart(),
    nitro({
      preset: "node-server",
      handlers: serverHandlers,
      routeRules: securityRouteRules,
      // The repo-root index.html (a SPEC-001 artifact) makes nitro default to
      // its generic renderer template, which streams only the SSR response
      // BODY — every document and server-function response would leave the
      // server as 200 text/html with the status and headers (Set-Cookie,
      // x-tss-*) discarded. Disabling the template renderer selects nitro's
      // `ssr-renderer` (the services.ssr build this TanStack Start plugin
      // produces), which returns the SSR response VERBATIM — real 302/404/
      // 503 statuses, security headers, and client-usable RPC responses.
      renderer: false,
    }),
    viteReact(),
    tailwindcss(),
  ],
});

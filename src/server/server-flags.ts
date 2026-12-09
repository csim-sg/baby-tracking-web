// Public render flags for the root document (FR-03; issue #24 carry-forward
// #2: the flag must become ROUTE-AWARE once /app and the auth pages render
// HTML in cloud).
//
// Server-only surface: createServerFn keeps the handler (and its import of
// the runtime-config module) out of the client bundle; the client receives
// the RPC stub plus the serialized boolean result. No environment value
// crosses to the client — only the derived flag does.
//
// GTM on cloud public pages + `/app/*` only after analytics consent
// (founder #63). Auth, `/api`, marketing-withdraw, health probes, self-host,
// a missing/unknown DEPLOYMENT_MODE, and a missing consent cookie never load
// it (FR-03; FR-38; ARCH-002 analytics boundary). The pathname comes from
// the document request. Consent is the signed cookie, not a client boolean
// and not a database read — this module stays off the pool and the auth
// instance (FR-02). The decision is `gtmMayLoad` in ./analytics-boundary.ts.
import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";

import { gtmMayLoad } from "./analytics-boundary";
import { analyticsConsentGrantedFromCookieHeader } from "./analytics-consent-cookie";
import { readRuntimeConfig } from "./runtime-config";

export type PublicRenderFlags = {
  gtmEnabled: boolean;
};

function requestCookieHeader(): string | undefined {
  try {
    return getRequest()?.headers.get("cookie") ?? undefined;
  } catch {
    return undefined;
  }
}

export const getPublicRenderFlags = createServerFn({ method: "GET" })
  .validator((d: unknown) => d as { pathname?: string })
  .handler(({ data }): PublicRenderFlags => {
    const config = readRuntimeConfig();
    const pathname = (
      (data as { pathname?: string } | undefined)?.pathname ?? "/"
    ).split("?")[0];
    // Digital-surface readiness does not gate the tag. Path, mode, and
    // consent do. A cookie read that throws is not consent.
    const analyticsConsentGranted = analyticsConsentGrantedFromCookieHeader(
      requestCookieHeader(),
      process.env.AUTH_SECRET,
    );
    return {
      gtmEnabled: gtmMayLoad(config, pathname, analyticsConsentGranted),
    };
  });

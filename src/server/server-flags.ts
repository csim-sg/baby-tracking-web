// Public render flags for the root document (FR-03; issue #24 carry-forward
// #2: the flag must become ROUTE-AWARE once /app and the auth pages render
// HTML in cloud).
//
// Server-only surface: createServerFn keeps the handler (and its import of
// the runtime-config module) out of the client bundle; the client receives
// the RPC stub plus the serialized boolean result. No environment value
// crosses to the client — only the derived flag does.
//
// GTM loads on cloud `/` ONLY. Auth pages, /app, API paths and any other
// path never load it, in either mode; self-host and a missing/unknown
// DEPLOYMENT_MODE load no analytics anywhere (FR-03; FR-38; ARCH-002
// analytics boundary). The caller passes the document's pathname — the
// route-aware decision is computed from the route, not from client state.
// The decision itself is the pure function in ./analytics-boundary.ts
// (issue #33: unit-tested across the mode/path matrix).
import { createServerFn } from "@tanstack/react-start";

import { gtmEnabledForPath } from "./analytics-boundary";
import { readRuntimeConfig } from "./runtime-config";

export type PublicRenderFlags = {
  gtmEnabled: boolean;
};

export const getPublicRenderFlags = createServerFn({ method: "GET" })
  .validator((d: unknown) => d as { pathname?: string })
  .handler(({ data }): PublicRenderFlags => {
    const config = readRuntimeConfig();
    const pathname = ((data as { pathname?: string } | undefined)?.pathname ?? "/").split("?")[0];
    // FR-03: cloud `/` continues to load GTM as today (config validity of
    // the digital surface does not gate the tag); everything else — cloud
    // or not — loads none.
    return { gtmEnabled: gtmEnabledForPath(config, pathname) };
  });

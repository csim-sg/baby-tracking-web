import {
  createRootRoute,
  HeadContent,
  Outlet,
  Scripts,
} from "@tanstack/react-router";
import { getPublicRenderFlags } from "../server/server-flags";
import "../styles/app.css";
export const Route = createRootRoute({
  loader: ({ location }) =>
    getPublicRenderFlags({ data: { pathname: location.pathname } }),
  component: RootComponent,
  head: () => ({
    meta: [
      { title: "Toddlebook — 24-hour child care log" },
      {
        name: "description",
        content: "Create a printable 24-hour care log for parents and helpers.",
      },
    ],
  }),
});

// GTM renders on cloud public pages and `/app/*` only when analytics
// consent was granted (founder #63). Auth, API, self-host, and a missing
// consent cookie never load it. The flag is computed server-side by
// getPublicRenderFlags — no environment value reaches the client. No
// digital/DB/auth module is imported here (the import-boundary test pins
// that).
function RootComponent() {
  const { gtmEnabled } = Route.useLoaderData();
  return (
    <html lang="en">
      <head>
        <meta charSet="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        {gtmEnabled && (
          <>
            <script
              async
              src="https://www.googletagmanager.com/gtm.js?id=GTM-NP4XPXZS"
            />
            <script
              dangerouslySetInnerHTML={{
                __html: `window.dataLayer = window.dataLayer || [];
function gtag(){dataLayer.push(arguments);}
gtag('js', new Date());`,
              }}
            />
          </>
        )}
        <HeadContent />
      </head>
      <body>
        <Outlet />
        <Scripts />
      </body>
    </html>
  );
}

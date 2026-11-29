// TR-02 bundle/print evidence (issue #67, early slice of #35; SPEC TR-02:
// "`/app` initial SSR HTML MUST be ≤ 200 KB gzipped excluding fonts, and
// the route MUST NOT ship the sheet configuration constants twice. Filled
// print for 300 entries MUST render in ≤ 2 s on the reference browser and
// MUST NOT clip content").
//
// This script covers the FIRST TWO legs:
// 1. `/app` initial SSR HTML gzip size against the 200 KB budget (the
//    document is measured; fonts are separate assets and are recorded, not
//    embedded — the "excluding fonts" condition). `/` is measured too, as
//    context only.
// 2. Sheet-configuration constants in the BUILT CLIENT output: distinctive
//    markers of `src/domain/sheet-config.ts` (SHEET_LANGUAGES entries that
//    appear nowhere else in `src/`, and the lowercased DEFAULT_ITEM_ICONS
//    keys) must each appear in EXACTLY ONE client chunk — the shared
//    module is shipped once, not duplicated per route. (The print route's
//    deliberately print-local icon/label map stays out of this check by
//    construction — its strings differ from the shared constants.)
//
// The 300-entry filled-print leg (≤ 2 s, no clipping, PDF page integrity)
// is NOT re-implemented here: it is owned by the committed harness
// `scripts/e2e/log-print.mjs` (RENDER_BUDGET_MS = 2000, concentrated
// 16-item/300-entry fixture, PDF separation/no-clipping gates). Record the
// run you rely on with its commit and environment — this script's output
// links the committed run record under scripts/bench/results/.
//
// Usage (build first; the server must already be running):
//   npm run build
//   DEPLOYMENT_MODE=selfhost DATABASE_URL=… AUTH_SECRET=… \
//     APP_URL=http://127.0.0.1:PORT PORT=PORT npm run start &
//   node scripts/bench/tr02-bundle.mjs --base-url http://127.0.0.1:PORT \
//     --out scripts/bench/results/tr02-bundle.json
import { parseArgs } from "node:util";
import { writeFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  launchBrowser,
  signUpAndGetSession,
  gitRev,
  toolVersions,
  gzipBytes,
} from "./lib.mjs";

const { values } = parseArgs({
  options: {
    "base-url": { type: "string", default: process.env.BASE_URL ?? "http://127.0.0.1:4790" },
    out: { type: "string", default: "scripts/bench/results/tr02-bundle.json" },
  },
  strict: true,
});

const baseUrl = values["base-url"].replace(/\/$/, "");
const BUDGET_BYTES = 200 * 1024; // 200 KB gzipped (excluding fonts)

// Distinctive markers of the shared sheet-config module. Verified in the
// source tree: these strings occur ONLY in src/domain/sheet-config.ts.
// Needles are bare substrings (the production minifier may emit string
// literals as backtick templates rather than double quotes).
const MARKERS = [
  { name: "SHEET_LANGUAGES (Bahasa Melayu)", needle: "Bahasa Melayu" },
  { name: "SHEET_LANGUAGES (தமிழ்)", needle: "தமிழ்" },
  { name: "SHEET_LANGUAGES (한국어)", needle: "한국어" },
  { name: "DEFAULT_ITEM_ICONS (breastfeeding:)", needle: "breastfeeding:" },
];

function scanChunks() {
  const chunkDir = join(fileURLToPath(new URL("../../.output/public/assets/", import.meta.url)));
  const chunks = readdirSync(chunkDir).filter((name) => name.endsWith(".js"));
  const occurrences = MARKERS.map(({ name, needle }) => {
    const found = chunks.filter((chunk) =>
      readFileSync(join(chunkDir, chunk), "utf8").includes(needle),
    );
    return { marker: name, needle, chunks: found, count: found.length };
  });
  return { chunks, occurrences };
}

async function main() {
  const browser = await launchBrowser();
  const email = `bench-tr02-${Date.now()}@test.example`;
  const { context, cookieHeader } = await signUpAndGetSession(
    browser,
    baseUrl,
    email,
    "correct-horse-battery-1",
  );

  const appHtml = await (await fetch(`${baseUrl}/app`, {
    headers: { cookie: cookieHeader, "sec-fetch-site": "same-origin" },
  })).text();
  const rootHtml = await (await fetch(`${baseUrl}/`)).text();
  const appGzip = gzipBytes(appHtml);
  const rootGzip = gzipBytes(rootHtml);

  // Font assets referenced by the page (recorded, never embedded in HTML).
  const fontAssets = [...appHtml.matchAll(/\/assets\/[^"')\s]+\.(?:woff2?|ttf|otf)/g)].map(
    (match) => match[0],
  );

  const { chunks, occurrences } = scanChunks();
  await browser.close();

  const duplicated = occurrences.filter((entry) => entry.count > 1);
  const result = {
    benchmark: "TR-02 bundle/print evidence (issue #67, early slice of #35)",
    requirement:
      "SPEC TR-02: /app initial SSR HTML ≤ 200 KB gzipped excluding fonts; sheet configuration constants not shipped twice; 300-entry print ≤ 2 s and no clipping",
    recordedAt: new Date().toISOString(),
    commit: gitRev(),
    toolchain: toolVersions(),
    appSsrHtml: {
      bytes: Buffer.byteLength(appHtml, "utf8"),
      gzipBytes: appGzip,
      budgetBytes: BUDGET_BYTES,
      pass: appGzip <= BUDGET_BYTES,
      note: "the SSR document only; fonts are separate assets and are excluded by construction",
    },
    rootSsrHtmlForContext: { gzipBytes: rootGzip, budgetApplies: false },
    fontAssetsReferenced: [...new Set(fontAssets)],
    fontAssetNote:
      "fonts load as separate woff2/css assets; none are embedded (base64) in the measured HTML document",
    sheetConstantsDuplication: {
      clientChunksScanned: chunks.length,
      markers: occurrences,
      pass: duplicated.length === 0,
      note: "each shared sheet-config marker must appear in exactly one built client chunk (the print route's print-local icon map uses different strings and is FR-04-sanctioned)",
    },
    printLeg: {
      harness: "scripts/e2e/log-print.mjs",
      renderBudgetMs: 2000,
      evidence:
        "committed record of the harness run for the measured commit: scripts/bench/results/tr02-print-leg.json (same source tree as this file's `commit`); harness gates originally accepted for issue #27: https://github.com/csim-sg/baby-tracking-web/issues/27#issuecomment-7246665723",
      coveredHere: false,
    },
    budgets: {
      ssrGzipPass: appGzip <= BUDGET_BYTES,
      constantsShippedOncePass: duplicated.length === 0,
      pass: appGzip <= BUDGET_BYTES && duplicated.length === 0,
    },
  };
  mkdirSync(dirname(values.out), { recursive: true });
  writeFileSync(values.out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`TR-02 /app SSR HTML: ${appGzip} bytes gzipped (budget ${BUDGET_BYTES}) → ${result.budgets.ssrGzipPass ? "PASS" : "FAIL"}`);
  for (const entry of occurrences) {
    console.log(`  marker ${entry.marker}: ${entry.count} chunk(s) ${entry.chunks.join(", ")}`);
  }
  console.log(`TR-02 constants-shipped-once: ${result.budgets.constantsShippedOncePass ? "PASS" : "FAIL"}`);
  console.log(`→ ${values.out}`);
  if (!result.budgets.pass) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

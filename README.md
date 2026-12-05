# Issue #30 verification evidence — served production build `a236d5c`

Branch `task/30-cloud-checkout`, head
`a236d5c27b81951266fcbfd69dabb966552bdf98` (= `origin/main` `eacf58f` + 2 commits),
re-run on 2026-12-05 by the builder (ZCode / GLM-5.4).

**Not evidenced here: the manual Stripe test-mode Checkout/Portal run.** No
Stripe test account, product or keys were available, so every Stripe
interaction below is against a local mock Stripe API through the
`STRIPE_API_BASE` test seam. Nothing in this branch is real-Stripe evidence.

## Contents

| Path | What it is |
|---|---|
| `screenshots/01..05-*.png` | Billing page states from `scripts/e2e/billing-ui.mjs --phase cloud`: not subscribed, active after Checkout, canceling at period end, 7-day failed-renewal grace, mobile 375 px |
| `logs/e2e/` | `billing-ui` cloud (16 pass) and self-host (6 pass), and the issue #29 regression `scripts/e2e/billing.mjs` (48 pass) |
| `logs/runtime-modes-smoke/` | All nine scenarios of `scripts/smoke/runtime-modes.mjs` (each `RESULT: PASS`), including the `/app/billing` route checks |
| `logs/parity-verify.log` | `npm run parity:verify` against the served build: `PASS (empty diff)` |
| `logs/typecheck-unit.log` | `npm run typecheck` and `npx vitest run tests/unit`: 28 files, 311 tests |
| `logs/build.log` | `npm run build` |
| `logs/full-suite/` | Every `npx vitest run` (unit + integration) made on a fresh migrated PostgreSQL 16.13 database, including the control runs that attribute the pre-existing cross-file race described below |

## Results at `a236d5c`

| Check | Result |
|---|---|
| `npm run typecheck` | pass |
| DB-less unit suite | 28 files, 311 tests, pass |
| Production build | pass |
| Parity verify vs committed baseline | pass, 0 differences (Chromium 158.0.8127.88) |
| Runtime-mode smoke | 9 / 9 scenarios pass |
| `billing-ui` E2E, cloud | 16 pass, 0 fail |
| `billing-ui` E2E, self-host | 6 pass, 0 fail |
| #29 regression `billing.mjs` | 48 pass, 0 fail |
| Full suite on fresh PG16, whole suite | 1 of 3 runs fully green (436 / 436); the other two failed only in `account-retention.test.ts` (#31) and once in `billing.test.ts` (#29) — see below |
| Full suite, split (whole suite minus `account-retention.test.ts`, then that file alone) | 420 / 420 and 16 / 16, both green |

Environment: Linux x64, Node v24.12.0, npm 11.6.2, PostgreSQL 16.13
(`postgres:16-alpine`, disposable container), Mailpit, Google Chrome
158.0.8127.88 through `playwright-core`. The cloud legs used `APP_URL`
`https://127.0.0.1:<port>` served by a local self-signed TLS front over the
plain-HTTP Nitro server, so the browser origin equals `APP_URL`.

## Pre-existing integration-suite race (not caused by #30)

`tests/integration/account-retention.test.ts` (issue #31, merged in #72)
asserts exact global `subscription` counts after `DELETE FROM "subscription"`,
and its deletion tests remove owner rows, while vitest runs every integration
file in parallel against the same database. `tests/integration/billing.test.ts`
(issue #29) writes purge-eligible locked mirrors concurrently. Adding any
integration file shifts vitest's scheduling enough to turn an occasional
flake into a frequent failure.

| Run set (fresh database per run) | Green / total | Failing files |
|---|---|---|
| Plain `origin/main` `eacf58f` (archive export) | 4 / 5 | `account-retention` (1 run, 2 tests) |
| Plain `main` + one no-op integration file (no database writes) | 2 / 6 | `account-retention`, `billing`, `marketing-selection`, `logs` |
| #30 branch, whole suite (6 runs at `2a798cb`, 3 at `a236d5c`) | 1 / 9 | `account-retention` (8 runs), `billing` (2 runs) |
| #30 branch without `tests/integration/billing-checkout-portal.test.ts` | 6 / 6 | — |
| #30 branch without `tests/integration/billing.test.ts` | 6 / 6 | — |
| `account-retention.test.ts` alone | 3 / 3 | — |
| `account-retention.test.ts` + `billing-checkout-portal.test.ts` only | 5 / 5 | — |

No test in a #30 file failed in any run. The `n/a (archive export)` head in
the control logs means the source was a `git archive` export of `origin/main`,
not a checkout.

The experiment logs `branch-2a798cb-without-issue*` exclude one file each and
are the direct evidence for the table above.

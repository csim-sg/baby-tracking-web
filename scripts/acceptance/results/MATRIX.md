# Issue #36 acceptance matrix

- Commit: `6f58803c732ceedd54161d20e93b6912e06eda9f`
- Recorded: 2026-12-08T10:08:24.828Z
- Node: v24.22.3
- Chrome: Google Chrome 158.0.8127.107

## Browsers / devices actually exercised

- Automated: Google Chrome via playwright-core (Google Chrome 158.0.8127.107)
- Viewports (CSS px): 320, 390, 768, 1024, 1366
- Not claimed: iOS Safari (manual device evidence not run in this harness); iPadOS Safari (manual device evidence not run in this harness); Android Chrome on a physical device (manual device evidence not run in this harness); desktop Edge / Firefox / WebKit (not exercised here)

## Suites

| Suite | Status | Detail |
|---|---|---|
| typecheck | pass |  |
| unit | pass |  |
| core-flow | pass |  |
| auth-identity | pass |  |
| auth-nosmtp | pass |  |
| templates | pass |  |
| logs | pass |  |
| logs-restart | pass |  |
| log-print | pass |  |
| export | pass |  |
| responsive-a11y | pass | #32 |
| security | pass | #34 |
| selfhost-compose | pass | #37 |
| dependency-stop | pass |  |
| runtime-modes | pass | mode-missing:pass,mode-unknown:pass,cloud-launch-disabled:pass,selfhost-unready:pass |
| observability | pass | #33 |
| observability-events | pass | #33 |
| parity | pass |  |
| tr01 | pass |  |
| tr02-bundle | pass |  |
| tr10 | pass |  |
| tr11 | pass |  |

## Acceptance criteria

| ID | Status | Evidence |
|---|---|---|
| AC-01 | pass | scripts/smoke/dependency-stop.mjs; scripts/smoke/runtime-modes.mjs (boot scenarios); npm run parity:verify (no baseline recapture) |
| AC-02 | pass | scripts/e2e/auth-lifecycle.mjs --phase identity; scripts/e2e/core-flow.mjs |
| AC-03 | pass | scripts/e2e/auth-lifecycle.mjs --phase nosmtp; scripts/smoke/selfhost.mjs (operator reset) |
| AC-04 | pass | scripts/e2e/core-flow.mjs (second browser context); scripts/e2e/logs.mjs / export.mjs isolation checks; scripts/e2e/security.mjs + tests/integration/security-isolation.test.ts (#34/#35) |
| AC-05 | pass | scripts/e2e/templates.mjs; scripts/e2e/logs.mjs (snapshot preserved) |
| AC-06 | pass | scripts/e2e/logs.mjs --phase main; scripts/e2e/logs.mjs --phase after-restart; scripts/e2e/core-flow.mjs (reload) |
| AC-07 | pass | scripts/e2e/log-print.mjs (PDF page/MediaBox/no-clip); scripts/e2e/core-flow.mjs (PDF artifact) |
| AC-08 | pass | scripts/e2e/responsive-a11y.mjs |
| AC-12 | pass | scripts/smoke/selfhost.mjs; scripts/e2e/core-flow.mjs (billing 404, no Stripe/GTM hosts) |
| AC-13 | pass | scripts/smoke/dependency-stop.mjs; scripts/smoke/runtime-modes.mjs |
| AC-14 | pass | scripts/e2e/export.mjs (JSON export round-trip / isolation); Account deletion/retention credited to #31; not re-owned here |
| AC-16 | pass | scripts/smoke/observability.mjs; scripts/smoke/observability-events.mjs; scripts/e2e/security.mjs; scripts/smoke/dependency-stop.mjs |
| AC-17-selfhost | pass | self-host Compose + core-flow host allowlists (no GTM/analytics); responsive-a11y no-analytics assertions (#32); observability selfhost scenario (#33) |
| TR-01 | pass | scripts/bench/results/tr01-acceptance-36.json |
| TR-02 | pass | scripts/bench/results/tr02-bundle-acceptance-36.json; scripts/e2e/log-print.mjs (print leg) |
| TR-03 | pass | scripts/e2e/logs.mjs; scripts/e2e/core-flow.mjs |
| TR-10 | pass | scripts/bench/results/tr10-audit-acceptance-36.json |
| TR-11 | pass | scripts/bench/results/tr11-capacity-acceptance-36.json |

## Local verification

- `npm run typecheck` — pass
- `npx vitest run --project unit` — 51 files / 838 tests pass
- `npm run test:integration` (disposable `postgres:16`, gated-run) — 14 files / 186 tests pass
- `npm run build` — pass
- `node scripts/acceptance/run.mjs --suite all` — 22 suites, 0 failed
- CI on this PR is not claimed green until the GitHub Actions run completes

## Explicitly not claimed

- AC-09 / AC-10 / AC-11 cloud billing — #29 / #30
- AC-15 restore drill — #42
- AC-17 cloud privacy/processor publication — #40
- AC-18 release/licence — #41
- Production deployment

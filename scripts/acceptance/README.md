# Self-host/core acceptance evidence (issue #36)

Integrated acceptance for SPEC-002 AC-01–AC-08, AC-12–AC-14, AC-16 and the
self-host portion of AC-17. Cloud billing (AC-09/10/11), privacy (#40),
restore (#42) and release/AC-18 (#41) remain separate gates.

## What this package adds

| Path | Role |
|---|---|
| `scripts/acceptance/run.mjs` | Orchestrator: disposable Postgres 16 (+ Mailpit), production build, suite runner, `results/matrix.json` + `MATRIX.md` |
| `scripts/acceptance/lib.mjs` | Shared helpers (containers, migrate, server spawn) |
| `scripts/e2e/core-flow.mjs` | Continuous Mailpit-verified digital flow + reload + filled PDF + second-context isolation + billing 404 |
| `scripts/smoke/dependency-stop.mjs` | Boot-unconfigured + mid-run DB stop; `/`/`healthz` stay 200 |

Existing harnesses are invoked, not duplicated: `scripts/e2e/*`,
`scripts/smoke/selfhost.mjs` (#37), `scripts/smoke/runtime-modes.mjs`,
`scripts/smoke/observability*.mjs` (#33), `scripts/e2e/responsive-a11y.mjs`
(#32), `scripts/e2e/security.mjs` (#34), `scripts/bench/*` (#35/#67).

## Guardrails

- No production cards, secrets or child data.
- A skipped / partial / flaky run is **not** a pass.
- Do not recapture the parity baseline or widen tolerances.
- Record actual browsers/devices; do not claim the ADR-001 floor was fully tested.
- No production deployment.

## Commands

```sh
npm ci
npm run build

# Full acceptance matrix (long: Compose smoke + benches + E2E)
node scripts/acceptance/run.mjs --suite all

# Focused slices
node scripts/acceptance/run.mjs --suite typecheck,unit,dependency-stop,parity
node scripts/acceptance/run.mjs --suite core-flow,auth-nosmtp,logs,log-print,export
node scripts/acceptance/run.mjs --suite selfhost-compose,responsive-a11y,security
node scripts/acceptance/run.mjs --suite tr01,tr02-bundle,tr10,tr11
```

Artifacts land in `scripts/acceptance/results/` (`matrix.json`, `MATRIX.md`,
per-suite logs under `artifacts/`). Benchmark JSON for this issue is written
to `scripts/bench/results/*-acceptance-36.json`.

## AC map (self-host/core)

| AC | Primary evidence |
|---|---|
| AC-01 | `dependency-stop`, `runtime-modes`, `parity:verify` |
| AC-02 | `auth-lifecycle --phase identity`, `core-flow` |
| AC-03 | `auth-lifecycle --phase nosmtp`, `selfhost` smoke (#37) |
| AC-04 | `core-flow` second context, `logs`/`export` isolation, `security` (#34) |
| AC-05 | `templates`, `logs` snapshot integrity |
| AC-06 | `logs` main + after-restart, `core-flow` reload |
| AC-07 | `log-print`, `core-flow` PDF |
| AC-08 | `responsive-a11y` (#32); browsers actually run are recorded |
| AC-12 | `selfhost` smoke, `core-flow` billing 404 / no Stripe/GTM |
| AC-13 | `dependency-stop`, `runtime-modes` |
| AC-14 | `export` (+ deletion/retention credited to #31) |
| AC-16 | `observability*`, `security`, `dependency-stop` (#33/#34) |
| AC-17 (self-host) | no GTM/telemetry on self-host paths (#32/#33/#37) |
| TR-01/02/03/10/11 | benches + `logs`/`log-print`/`core-flow` remasure on this commit |

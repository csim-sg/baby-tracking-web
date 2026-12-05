# Observability module (structured logs, request IDs, redaction)

Issue #33 · SPEC-002 §Observability Requirements (Logs, Metrics, Alerts,
Tracing; FR-38, FR-40, FR-42, FR-43) · AC-12/AC-16/AC-17 · ADR-002 (secrets
are never logged; care imports no Stripe and no mode) · ARCH-002 Operational
Concerns and Developer Guardrails.

No telemetry vendor, no metrics endpoint, no tracing: every signal is a JSON
line on stdout, derived from facts the application already computes. #33 adds
no timer, background job or extra database query.

## Contents

- `events.ts` — the event catalog: every event name, its allowed levels, and
  the declared shape of each field. It is the compile-time contract (the
  types) and the runtime contract (`EVENT_SPECS`, validated on every emit).
- `redact.ts` — the string scrubber behind the catalog (pure module, imports
  nothing).
- `logger.ts` — `logEvent`, the request scope (`AsyncLocalStorage`) and the
  sink. The only place in `src/` that writes to a process stream.
- `request-log.ts` — request-ID resolution, the route-template map, and the
  terminal `http.request` line.
- `signals.ts` — the two state-change lines: `app.started` and
  `readiness.changed`.
- `../handlers/request-log-middleware.ts` — the outermost Nitro middleware:
  enters the request scope, echoes `x-request-id`, writes `http.request`.
- `../auth/auth-failure.ts` — the one classification shared by the sign-in
  error envelope and the `auth.signin_failed` reason code.
- `../auth/library-log.ts` — folds Better Auth's own log calls into the
  structured log (see below).
- `../analytics-boundary.ts` — the route-aware GTM flag (`gtmEnabledForPath`).
- `scripts/smoke/observability.mjs` — built-server smoke of the server's own
  stdout (see Tests).

## The contract: one JSON object per line on stdout

Every line the application writes is one event, with these keys first and in
this order, followed by the event's own fields:

`timestamp`, `level`, `event`, `request_id`, `mode`, `route_template`,
`method`, `status`, `duration_ms`

- `level` is `info`, `warn` or `error`.
- `mode` is `cloud`, `selfhost` or `unknown` — the label SPEC §Metrics names.
- `request_id`, `route_template`, `method` are set when the event is written
  while a request is being handled, `null` otherwise; `status` and
  `duration_ms` belong to `http.request` alone.
- There is no message text anywhere. Where SPEC §Logs asks error entries for
  "a stable error code and sanitized message", an entry carries the stable
  code and nothing else — a reason, an outcome, a surface — which is stricter
  than a sanitized message. No stack trace is ever written.

Lines as the built server wrote them (ids and timestamps abbreviated):

```json
{"timestamp":"…","level":"info","event":"app.started","request_id":null,"mode":"selfhost","route_template":null,"method":null,"status":null,"duration_ms":null,"digital_enabled":true,"launch_disabled":false,"config_problems":["DATABASE_URL: not set","APP_URL: not set"]}
{"timestamp":"…","level":"info","event":"http.request","request_id":"30728a6c-…","mode":"selfhost","route_template":"/","method":"GET","status":200,"duration_ms":62,"status_class":"2xx"}
{"timestamp":"…","level":"warn","event":"readiness.changed","request_id":"129e9875-…","mode":"selfhost","route_template":"/readyz","method":"GET","status":null,"duration_ms":null,"ready":false,"failed_checks":["database","auth"],"problem_variables":["DATABASE_URL","APP_URL"]}
{"timestamp":"…","level":"error","event":"http.request","request_id":"0f8a9b3c-…","mode":"selfhost","route_template":"/app/logs/$date/print","method":"GET","status":503,"duration_ms":0,"status_class":"5xx"}
{"timestamp":"…","level":"info","event":"auth.signup","request_id":"a78fc2bb-…","mode":"selfhost","route_template":"/_serverFn/$id","method":"POST","status":null,"duration_ms":null}
{"timestamp":"…","level":"warn","event":"auth.signin_failed","request_id":"3a687c10-…","mode":"selfhost","route_template":"/_serverFn/$id","method":"POST","status":null,"duration_ms":null,"reason":"invalid_credentials"}
{"timestamp":"…","level":"warn","event":"auth.signin_failed","request_id":"e3b689b6-…","mode":"selfhost","route_template":"/_serverFn/$id","method":"POST","status":null,"duration_ms":null,"reason":"rate_limited"}
{"timestamp":"…","level":"warn","event":"auth.library_log","request_id":"3a687c10-…","mode":"selfhost","route_template":"/_serverFn/$id","method":"POST","status":null,"duration_ms":null,"code":"sign_in_rejected"}
{"timestamp":"…","level":"warn","event":"auth.library_log","request_id":"7e9b6e3f-…","mode":"selfhost","route_template":"/readyz","method":"GET","status":null,"duration_ms":null,"code":"config_warning"}
{"timestamp":"…","level":"info","event":"export.created","request_id":"64c79f74-…","mode":"selfhost","route_template":"/app/settings/export","method":"GET","status":null,"duration_ms":null}
```

The `auth.signin_failed` lines and the first `auth.library_log` line share
request ids with their own `http.request` lines; the `config_warning` pair
belongs to the `/readyz` request that first initialised the auth library.

Representative records of the events a cloud deployment is needed to reach,
with the request fields as they are inside a request:

```json
{"timestamp":"…","level":"info","event":"billing.webhook_processed","request_id":"…","mode":"cloud","route_template":"/api/stripe/webhook","method":"POST","status":null,"duration_ms":null,"event_id":"evt_3OG9x…","event_type":"customer.subscription.created","outcome":"applied"}
{"timestamp":"…","level":"error","event":"billing.webhook_failed","request_id":"…","mode":"cloud","route_template":"/api/stripe/webhook","method":"POST","status":null,"duration_ms":null,"reason":"transient_failure","event_id":"evt_3OG9x…","event_type":"customer.subscription.updated"}
{"timestamp":"…","level":"info","event":"migration.completed","request_id":null,"mode":"unknown","route_template":null,"method":null,"status":null,"duration_ms":null,"migrations":4,"latest":"0004_subscription_access_end"}
```

The last line is written by `npm run migrate`, not by the server; the mode
label there reflects whatever `DEPLOYMENT_MODE` the shell has.

If assembling a record throws, the logger writes one fixed
`log.serialization_failed` line instead of crashing the request.

## Request IDs

- The server generates a random UUID per request. An inbound `x-request-id`
  is honoured only when it is exactly a canonical UUID (it is lower-cased);
  anything else — an email address, a token, free text — is replaced by a
  fresh UUID and never written.
- Every response, from 200 to 5xx, carries it back as `x-request-id`.
- Every event written while the request is handled carries the same
  `request_id`. That is what correlates the lines of one request; nothing
  about the user or the child is needed for it.
- A request ID encodes no request data: it is not derived from the path, the
  query, a session or a user.

Limit: files served as static assets are answered before any application
middleware runs, so they get neither the header nor an `http.request` line.

## Event catalog

| Event | Level | Fields | Written by | Counter |
|---|---|---|---|---|
| `app.started` | info | `digital_enabled`, `launch_disabled`, `config_problems` | once per process, at server module load | — |
| `http.request` | info / warn / error | `route_template`, `method`, `status`, `status_class`, `duration_ms` | every request, when its status is known | 5xx responses |
| `readiness.changed` | info / warn | `ready`, `failed_checks`, `problem_variables` | `/readyz`, only when the outcome differs from the previous evaluation | — |
| `auth.signup` | info | — | the auth library's post-create hook | sign-ups |
| `auth.signin_failed` | warn | `reason` | the sign-in server function | sign-in failures |
| `auth.verification_sent` | info | — | the verification-mail callback, after the hand-off to SMTP | — |
| `auth.reset_completed` | info | — | the reset server function | — |
| `auth.library_log` | the library's own | `code` | Better Auth, through `library-log.ts` | — |
| `billing.webhook_processed` | info | `event_id`, `event_type`, `outcome` | the webhook handler, after durable processing | webhook successes |
| `billing.webhook_failed` | warn / error | `reason`, then `event_id` and `event_type` once the signature verified | the webhook handler | webhook failures |
| `entitlement.denied` | warn | `surface`, `access` | the entitlement boundary | entitlement denials |
| `export.created` | info | — | the export handler, on a 200 | exports |
| `export.too_large` | warn | — | the export handler, on a 413 | — |
| `export.failed` | error | `code` | the export handler, when generation fails (503) | — |
| `migration.completed` | info | `migrations`, `latest` | `npm run migrate` | migration version |
| `migration.failed` | error | `code`, `file` | `npm run migrate` | — |
| `billing_clock.wall_clock` / `billing_clock.pinned` | info | — | the billing clock module, once at load (#29) | — |
| `log.serialization_failed` | error | — | the logger's last resort | — |

Reserved names with no emitter yet, so a later slice cannot invent a
variant: `billing.checkout_created` and `billing.portal_created` (#30),
`account.deleted` (#31), `backup.completed` and `backup.failed` (the backup
work owned by #37/#38/#39/#42 — no backup code exists in the repository).

What selected fields mean:

- `reason` of `auth.signin_failed`: `invalid_credentials` (an unknown email
  AND a wrong password), `email_not_verified`, `rate_limited`, `error`.
- `reason` of `billing.webhook_failed`: `invalid_signature`, `payload_too_large`
  (permanent, warn); `surface_not_ready`, `transient_failure` (the 5xx
  outcomes Stripe retries, error).
- `outcome` of `billing.webhook_processed`: short data-free tokens
  (`applied`, `paid`, `payment_failed`, `ignored`, `duplicate`, …).
- `surface` / `access` of `entitlement.denied`: `sign_in`, `app`, `care`,
  `settings` / `billing_only`, `locked`.
- `code` of `migration.failed`: `DATABASE_URL_NOT_SET`, `NO_MIGRATION_FILES`,
  `AUTH_RUNNER_FAILED`, `CONNECT_FAILED`, `APPLICATION_MIGRATION_FAILED`.
- `code` of `auth.library_log`: `config_warning`, `sign_in_rejected`,
  `mail_send_failed`, `other`.
- `config_problems` names configuration VARIABLES (`DATABASE_URL: not set`),
  never a value.

## Redaction: by construction first

Four layers, in the order a value meets them:

1. **The catalog is typed.** `logEvent(name, fields)` accepts only the
   declared fields of the declared event; an unknown event or field does not
   compile. There is no free-text field in the catalog.
2. **Every field is validated at emit time** against its declared shape — an
   enum member, a pattern (a Stripe event id, a migration file name), a
   bounded integer, a boolean, or a short list of those. A value that fails
   is written as `"[invalid]"`, so the anomaly is visible and the value is
   not. Objects, arrays and Errors are never stringified.
3. **Strings that pass are scrubbed** (`redact.ts`): control characters,
   URLs, email addresses, bearer tokens, JWTs, vendor key prefixes and
   credential assignments are replaced by fixed markers, and the string is
   capped at 160 characters.
4. **The auth library's log calls are folded** into one code (next section).

Never written, by any layer: child nicknames, item labels, care values,
notes, email addresses, passwords, session/verification/reset tokens, Stripe
payloads, customer or subscription ids, card data, database URLs, secrets.
No user identifier of any kind is logged — SPEC §Logs allows an opaque id or
salted hash "if needed"; it is not needed, because request IDs already
correlate a request's lines.

A webhook line names its event id and type only after the signature
verified; an unverified delivery is logged as `invalid_signature` with
neither.

## The auth library's own log calls (`auth.library_log`)

Better Auth 1.7.28 has its own logger. Left at its defaults it is enabled in
production and prints every warn/error with `console.warn`/`console.error` —
a human-readable line, with its raw arguments attached. Measured against the
real library with this application's options, that put three things on the
console, outside the structured log, its request IDs and its redaction:

- on a failed sign-in, `User not found` or `Invalid password` — which says
  whether the account exists;
- on a verification or reset mail the SMTP server rejected,
  `Failed to run background task:` followed by the mailer's error, whose
  text quotes the recipient address;
- at start-up, a warning when `AUTH_SECRET` is short or low-entropy.

The runtime auth instance now passes `logger.log` (`instance.ts`), so each
library call becomes one `auth.library_log` record at the library's own
level, carrying a code read off the library's message text
(`library-log.ts`). The text and every argument are dropped. An unknown email
and a wrong password map to the same `sign_in_rejected`, for the same reason
`invalid_credentials` covers both.

The codes are matched on the library's fixed texts. If a later version words
a message differently, that call becomes `other` — less specific, never a
leak. The migration runner's auth instance is a separate, operator-run
process and keeps the library's default console output.

## Metrics

Counters are log-derived: count the lines of the event named in the table
above. The labels SPEC §Metrics allows are all on the lines —
`route_template` and `status_class` on `http.request`, `mode` on every
record — and no child or user identifier is. `grep '^{'` skips the two
framework banner lines (see Known non-JSON lines).

A server function answers an error envelope inside an HTTP 200 (a failed
sign-in included), so the request line's status never shows it. The event
is the only counter for those outcomes — one reason to count
`auth.signin_failed` lines rather than 4xx responses.

```sh
docker compose logs toddlebook 2>&1 | grep '^{' \
  | jq -c 'select(.event=="auth.signup")' | wc -l
```

Operational signals:

- Database reachability: `readiness.changed` names the failed checks
  (`database`, `auth`, …); `/readyz` answers 503 while any is failing.
- Migration version: `migration.completed` carries `latest`, the newest
  applied migration file.
- Database size and connection count are not sampled by the application (#33
  adds no query and no timer). They are operator-owned, from the database:

  ```sql
  SELECT pg_database_size(current_database());
  SELECT count(*) FROM pg_stat_activity WHERE datname = current_database();
  ```

- Backup success: the `backup.completed` / `backup.failed` names are
  reserved; there is no backup job to emit them yet.

## Alerts

Best-effort, owned by the founder/operator. There is no on-call and no
response-time SLA, and no public status page is created. The thresholds are
the ones SPEC §Alerts proposes, verbatim; #33 adds none. The repository ships
the signals — the log lines, `/healthz` and `/readyz` — and no routing: how
an alert reaches the operator is an operator decision outside this
application, and must not include care data.

| SPEC threshold | Signal | Owner |
|---|---|---|
| `/` non-200 on two consecutive checks | `http.request` for `route_template == "/"`, or an external probe of `/` | operator |
| `/readyz` failing on two consecutive checks | `/readyz` 503; the change is also one `readiness.changed` line | operator |
| 5xx rate above 5% over 10 minutes with at least 20 requests | `http.request` with `status_class == "5xx"` over all `http.request` lines in the window | operator |
| more than 3 webhook failures in 15 minutes | `billing.webhook_failed` lines in the window | operator |
| no successful backup in 26 hours | `backup.completed` — reserved, not emitted until the backup work exists | operator |
| database storage above 80% | `pg_database_size` against the volume's capacity — operator-owned query | operator |

Evaluation note recorded by #33 (an interpretation, not a new threshold):
when computing the 5xx rate, exclude the probe routes `/readyz` and
`/healthz`. They answer 503 by design while a dependency is down, and
counting them would let health checks alone trip the alert during an outage
that the `/readyz` alert already reports.

```sh
# Requests and 5xx responses of the last 10 minutes, probes excluded.
docker compose logs --since 10m toddlebook 2>&1 | grep '^{' \
  | jq -s '[.[] | select(.event=="http.request")
           | select(.route_template != "/readyz" and .route_template != "/healthz")] as $r
           | {requests: ($r | length), errors: ([$r[] | select(.status_class=="5xx")] | length)}'
```

## Tracing

Not applicable. SPEC §Tracing: request IDs correlate the logs of a single
request, and distributed tracing does not apply to the v1 single-application,
single-database architecture. Adding OpenTelemetry or a tracing vendor needs
a separate decision and would have to obey the same redaction rules. No
tracing dependency is declared (guarded — see Tests).

## Self-host emits no telemetry

- The GTM snippet exists in exactly one place, `src/routes/__root.tsx`,
  behind the route-aware flag. `gtmEnabledForPath` is true only for cloud
  and only on the exact root document, so self-host — and a missing or
  unknown mode — loads it on no route.
- `package.json` declares no telemetry, tracing or analytics dependency.
- Better Auth 1.7.28 carries a telemetry hook of its own. It is inert unless
  an operator BOTH names an endpoint (`BETTER_AUTH_TELEMETRY_ENDPOINT`) and
  opts in (`BETTER_AUTH_TELEMETRY=1`, or `telemetry.enabled` in the options).
  The auth options keep `telemetry.enabled: false` (#24), nothing in the
  repository sets either variable (guarded), and with neither set the hook
  returns before reading anything — the integration suite runs the real
  library through sign-up, sign-in, reset and session flows under a `fetch`
  spy and records no outbound request. Operators must not set those
  variables on a self-host instance.

## Known non-JSON lines

On the server, only the framework's own two banner lines (Nitro's "Listening
on" at start and "Server closed" at shutdown) are not JSON. Nothing under
`src/` calls `console.*` or writes to a process stream except the logger
(guarded).

`npm run migrate` is an operator command, not the server: it prints its own
progress lines (`migrate: …`) for a person at a shell, plus one JSON
`migration.completed` or `migration.failed` line. It never prints the
connection URL, not even masked.

## Limits

- Static assets carry no request ID (see Request IDs).
- `auth.signin_failed` and `auth.reset_completed` are emitted inside server
  functions, which need the TanStack Start request runtime, so no committed
  automated test drives their emission sites end to end: their reason-code
  mapping is unit-tested. The sign-in failures above were captured from the
  built server by a one-off browser probe (recorded in the #33 pull
  request); `auth.reset_completed` has not been observed on a running server.
- The library's weak-secret warning cannot be reached under `NODE_ENV=test`
  (Better Auth skips its secret validation there), so that one path is proven
  on the built server by the smoke, not in Vitest.
- `app.started` is written when the request-logging middleware module loads.
  One other import-time event, `billing_clock.*`, may precede it depending on
  handler load order.
- Log volume and retention on stdout are the operator's (the container
  runtime's log driver).

## Handoffs

- #30 (billing UI): emit `billing.checkout_created` and
  `billing.portal_created` — the names and specs are already in the catalog.
- #31 (retention purge): emit `account.deleted` likewise.
- #37/#38/#39/#42 (self-host packaging, backups): emit `backup.completed` /
  `backup.failed`, and decide where the backup alert is evaluated.

## Tests

- DB-less (CI `unit` job): `tests/unit/observability-*.test.ts`,
  `tests/unit/request-log-middleware.test.ts` (a real h3 application),
  `tests/unit/auth-library-log.test.ts`, `tests/unit/billing-clock.test.ts`.
- Against a disposable PostgreSQL 16 (`TEST_DATABASE_URL`):
  `tests/integration/observability.test.ts` drives the real auth library,
  the signed webhook endpoint, the entitlement boundary, the export endpoint
  and the real migration command, captures every line from the sink — and
  every `console.*` call and every `fetch`, of which the expectation is none.
  Its deliveries that must process are retried on the retryable 5xx: the #29
  suite (`tests/integration/billing.test.ts`), which runs in parallel on the
  same database, installs an unscoped raising trigger on `stripe_event` for
  its own failure test, and a delivery landing in that window fails
  transiently by design. Scoping that trigger to its own event ids, as this
  suite does, would remove the interference at its source.
- Built server: `npm run build`, then
  `node scripts/smoke/observability.mjs --scenario <selfhost|selfhost-weak-secret|mode-missing|cloud-launch-disabled>`.
  The sibling `scripts/smoke/runtime-modes.mjs --network` proves the GTM
  boundary at the request level in a browser.

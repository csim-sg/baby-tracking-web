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
- `scripts/smoke/observability-events.mjs` — built-server smoke of the events
  written inside a request, through a real browser on the real pages (see
  Tests).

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
{"timestamp":"…","level":"info","event":"auth.signup","request_id":"a587f964-…","mode":"selfhost","route_template":"/_serverFn/$id","method":"POST","status":null,"duration_ms":null}
{"timestamp":"…","level":"warn","event":"auth.library_log","request_id":"2d0d0f9d-…","mode":"selfhost","route_template":"/_serverFn/$id","method":"POST","status":null,"duration_ms":null,"code":"sign_in_rejected"}
{"timestamp":"…","level":"warn","event":"auth.signin_failed","request_id":"2d0d0f9d-…","mode":"selfhost","route_template":"/_serverFn/$id","method":"POST","status":null,"duration_ms":null,"reason":"invalid_credentials"}
{"timestamp":"…","level":"warn","event":"auth.signin_failed","request_id":"99265b65-…","mode":"selfhost","route_template":"/_serverFn/$id","method":"POST","status":null,"duration_ms":null,"reason":"rate_limited"}
{"timestamp":"…","level":"warn","event":"auth.library_log","request_id":"7e9b6e3f-…","mode":"selfhost","route_template":"/readyz","method":"GET","status":null,"duration_ms":null,"code":"config_warning"}
{"timestamp":"…","level":"info","event":"auth.reset_completed","request_id":"f1ba096d-…","mode":"selfhost","route_template":"/_serverFn/$id","method":"POST","status":null,"duration_ms":null}
{"timestamp":"…","level":"info","event":"account.deleted","request_id":"81fd5699-…","mode":"selfhost","route_template":"/_serverFn/$id","method":"POST","status":null,"duration_ms":null}
{"timestamp":"…","level":"info","event":"export.created","request_id":"64c79f74-…","mode":"selfhost","route_template":"/app/settings/export","method":"GET","status":null,"duration_ms":null}
```

A refused sign-in is two lines sharing one request id: the library's, written
as it rejects, then the application's reason code. The attempt the limiter
refuses never reaches the library, so it is one line. `auth.reset_completed`
(an instance with SMTP) and `account.deleted` (#31's flow) are request-scoped
the same way. The `config_warning` pair belongs to the `/readyz` request
that first initialised the auth library. Every auth and deletion line in
this block was captured from the built server by
`scripts/smoke/observability-events.mjs` (see Tests).

Representative records of the events a cloud deployment is needed to reach,
with the request fields as they are inside a request:

```json
{"timestamp":"…","level":"info","event":"billing.webhook_processed","request_id":"…","mode":"cloud","route_template":"/api/stripe/webhook","method":"POST","status":null,"duration_ms":null,"event_id":"evt_3OG9x…","event_type":"customer.subscription.created","outcome":"applied"}
{"timestamp":"…","level":"error","event":"billing.webhook_failed","request_id":"…","mode":"cloud","route_template":"/api/stripe/webhook","method":"POST","status":null,"duration_ms":null,"reason":"transient_failure","event_id":"evt_3OG9x…","event_type":"customer.subscription.updated"}
{"timestamp":"…","level":"info","event":"migration.completed","request_id":null,"mode":"unknown","route_template":null,"method":null,"status":null,"duration_ms":null,"migrations":4,"latest":"0004_subscription_access_end"}
```

The last line is written by `npm run migrate`, not by the server; the mode
label there reflects whatever `DEPLOYMENT_MODE` the shell has.

The hosted-billing events, as the Checkout and Portal services wrote them in
the integration suite (`tests/integration/billing-checkout-portal.test.ts`,
against the mock Stripe API). The first line was written inside a request
scope opened around the call — what the middleware does for every request in
production — the other two by direct service calls, which run in none:

```json
{"timestamp":"…","level":"info","event":"billing.checkout_created","request_id":"0f8a9b3c-…","mode":"cloud","route_template":"/_serverFn/$id","method":"POST","status":null,"duration_ms":null}
{"timestamp":"…","level":"info","event":"billing.portal_created","request_id":null,"mode":"cloud","route_template":null,"method":null,"status":null,"duration_ms":null}
{"timestamp":"…","level":"error","event":"billing.plan_rejected","request_id":null,"mode":"cloud","route_template":null,"method":null,"status":null,"duration_ms":null,"problem":"currency"}
```

`billing.checkout_created` and `billing.portal_created` are the event name
alone — the base keys, and no field of their own — so a session, customer,
subscription or price id, the hosted URL, a return path, an address or a user
id has nowhere to land. They are written once per hosted session that Stripe
returned, the server accepted and is handing to the user; a refused attempt
writes none. These lines were not captured from a built server (see Limits).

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
| `billing.checkout_created` | info | — | the Checkout service (`checkout-portal.ts`), once Stripe returned a hosted session the server accepted and is handing to the user | Checkout sessions created |
| `billing.portal_created` | info | — | the Billing Portal service, on the same terms | Billing Portal sessions created |
| `billing.plan_rejected` | error | `problem` | the Checkout plan gate, when the configured Price is not the advertised plan | plan Price refusals |
| `entitlement.denied` | warn | `surface`, `access` | the entitlement boundary | entitlement denials |
| `export.created` | info | — | the export handler, on a 200 | exports |
| `export.too_large` | warn | — | the export handler, on a 413 | — |
| `export.failed` | error | `code` | the export handler, when generation fails (503) | — |
| `server_function.failed` | error | `code` | a server function's error boundary, when an unexpected exception was answered with a generic result (#34) | unexpected server-function failures |
| `account.deleted` | info | — | #31's user-initiated deletion flow, once its deletion has COMMITTED, inside the request that asked for it | account deletions (user-initiated) |
| `migration.completed` | info | `migrations`, `latest` | `npm run migrate` | migration version |
| `migration.failed` | error | `code`, `file` | `npm run migrate` | — |
| `billing_clock.wall_clock` / `billing_clock.pinned` | info | — | the billing clock module, once at load (#29) | — |
| `log.serialization_failed` | error | — | the logger's last resort | — |

Reserved names with no emitter yet, so a later slice cannot invent a
variant: `backup.completed` and `backup.failed`. There is no backup job to
emit them; who owns each backup signal, and through what it reaches the
operator, is the table under *Metrics*.

The wiring is guarded, not assumed: each of the thirteen event names SPEC
§Logs enumerates is emitted through `logEvent` somewhere under `src/` or in
an operator command, or is on that reserved list
(`tests/unit/observability-boundaries.test.ts`). `billing.checkout_created`
and `billing.portal_created` were the last two to leave it, when #33 wired
them to #30's merged Checkout and Portal services — from that one service
and nowhere else, which the same guard pins. The guard exists because
#31 merged with its `account.deleted` line written by hand to the console —
outside the catalog, without a request id, and with a field of its own — and
nothing noticed until the console guard met it at the rebase. #30's plan
refusal was written by hand the same way (`billing.plan_rejected` through
`console.error`); it is a catalog event now, like every other line.

What selected fields mean:

- `reason` of `auth.signin_failed`: `invalid_credentials` (an unknown email
  AND a wrong password), `email_not_verified`, `rate_limited`, `error`.
- `reason` of `billing.webhook_failed`: `invalid_signature`, `payload_too_large`
  (permanent, warn); `surface_not_ready`, `transient_failure` (the 5xx
  outcomes Stripe retries, error).
- `outcome` of `billing.webhook_processed`: short data-free tokens
  (`applied`, `paid`, `payment_failed`, `ignored`, `duplicate`, …).
- `problem` of `billing.plan_rejected`: `malformed`, `missing`, `inactive`,
  `not_recurring`, `currency`, `unit_amount`, `interval`, `interval_count`,
  `quantity_transform` — the reason the configured Price is not the plan,
  never the Price id or the rejected term.
- `surface` / `access` of `entitlement.denied`: `sign_in`, `app`, `care`,
  `settings` / `billing_only`, `locked`.
- `code` of `migration.failed`: `DATABASE_URL_NOT_SET`, `NO_MIGRATION_FILES`,
  `AUTH_RUNNER_FAILED`, `CONNECT_FAILED`, `APPLICATION_MIGRATION_FAILED`.
- `code` of `auth.library_log`: `config_warning`, `sign_in_rejected`,
  `mail_send_failed`, `other`.
- `code` of `server_function.failed`: the envelope code the client received
  — `INTERNAL`, or `DEPENDENCY_UNAVAILABLE` (a connection failure or an
  unavailable-retryable PostgreSQL class). It is the whole record of the
  exception: no class, message, SQLSTATE, statement, parameter or stack.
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

Account deletions come from two places, because #31's two flows run in two
places. The user-initiated deletion writes `account.deleted` to the
server's stdout, inside the request. The retention purge
(`npm run purge-locked-accounts`) is an operator command that never runs
inside the server: it writes no such line, and reports what it deleted as
`counts.deleted` in its own single output record. A line with no identifier
could not tell one purged account from another, so one per account would
only repeat that count — up to a thousand times a batch.

**Checkout sessions created** is the counter SPEC §Metrics names. It is the
number of `billing.checkout_created` lines, grouped by `mode`:

```sh
docker compose logs toddlebook 2>&1 | grep '^{' \
  | jq -s '[.[] | select(.event=="billing.checkout_created")] | group_by(.mode) | map({mode: .[0].mode, checkout_sessions_created: length})'
```

What one line counts: a hosted Checkout session that Stripe returned, the
server accepted — its URL is on Stripe's hosted Checkout origin — and handed
to the user (`ok: true`). Not an attempt. A refusal writes no line: an
unknown or self-host mode, an unverified email, invalid input, a missing
`STRIPE_PRICE_ID` or `APP_URL`, a locked account, the duplicate-active
`CONFLICT`, a Stripe error, or a URL the server rejected. A configured Price
that is not the advertised plan is counted apart, as `billing.plan_rejected`
by `problem`. Nor does the Portal session a duplicate-active `CONFLICT`
carries as a convenience count as `billing.portal_created`: that request was
a refused Checkout, and both operations share `route_template
"/_serverFn/$id"`, so the event name is the only thing that tells them apart.

The labels to group by are `mode` and `route_template`: `status_class` is
`null` on these lines — only `http.request` owns it — and the request's own
outcome is on its `http.request` line, found by the same `request_id`.
`billing.portal_created` counts Billing Portal sessions the same way. No
timer, metrics endpoint or extra database query stands behind either
counter; a direct service call (a test, a future operator tool) writes the
line with `request_id: null`.

### Operational signals: source and owner

SPEC §Metrics asks for database size, connection count, migration version
and backup success to be tracked as operational signals; §Alerts lets a
threshold be configured or explicitly recorded as operator-owned (AC-16);
FR-42 makes self-host backup scheduling, storage and retention the
operator's. #33 ships the two the application already computes and writes
down the rest. It samples nothing, starts no job and delivers no alert; each
signal below names where it comes from and who is accountable for it.

| Signal | Source | Accountable owner | Delivered by |
|---|---|---|---|
| DB reachability | `/readyz` `database` check + `readiness.changed` | operator | #33 (shipped) |
| Migration version | `migration.completed.latest` from `npm run migrate` | operator/deployer | #33 (shipped) |
| DB size | operator SQL `pg_database_size(current_database())` against the volume's capacity | operator | #33 documents; the app samples nothing |
| Connection count | operator SQL `count(*) FROM pg_stat_activity WHERE datname = current_database()` | operator | #33 documents; the app samples nothing |
| Cloud backup success/failure | the managed provider's backup status/monitoring — daily managed backups for the ≤ 24 h RPO, and the weekly backups stored in Singapore for 14 days (TR-06, FR-37). Not an app emitter; if #38 adds an app-side attestation it must use the catalog names `backup.completed` / `backup.failed` | #38 (source/delivery); operator (alert) | #38 |
| Self-host backup success/failure | the operator's `pg_dump` job and the documented backup/restore commands (FR-42); an operator-run wrapper may emit the catalog `backup.*` names | self-host operator (FR-42); #37 delivers the docs and tooling | #37 |
| Restore / RPO / RTO evidence | a recorded drill: restore a backup into a separate database, verify row counts and a sample log, measure the restore (TR-06, AC-15) | #42; evidence exists before charging | #42 |
| "No successful backup in 26 hours" | provider monitoring (cloud) / the operator's job (self-host), evaluated by the operator | operator | #38 / #37 are the source; the threshold is recorded here |

What the two shipped signals say: `readiness.changed` names the failed
checks (`database`, `auth`, …) and `/readyz` answers 503 while any is
failing; `migration.completed` carries `latest`, the newest applied
migration file.

The two operator queries:

```sql
SELECT pg_database_size(current_database());
SELECT count(*) FROM pg_stat_activity WHERE datname = current_database();
```

How the daily and the weekly cloud backups relate, and the runbook that
acts on them, are #39's (GOV-001 and the cloud operations runbook).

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
| no successful backup in 26 hours | the backup source's own success signal — the provider's monitoring (cloud), the operator's job (self-host); `backup.completed` is reserved and not emitted until an app-side attestation exists | operator |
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
  behind the route-aware flag. `gtmMayLoad` is true only for cloud, only on
  the public-page and `/app/*` allowlist, and only when analytics consent
  was granted. Self-host, a missing or unknown mode, auth pages, and a
  missing consent cookie load it on no route. There is no separate GTM
  environment kill switch.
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

On the server, only the framework's own banner line (Nitro's "Listening on"
at start, and "Server closed" at shutdown) is not JSON. Nothing under `src/`
calls `console.*` or writes to a process stream except the logger (guarded).

Two paths do not go through the logger. Both are recorded so the claim above
is not read as covering them; #34 measured both on the built server.

- **A framework deserialization failure (a caller can trigger it).** The RPC
  boundary (`handlers/security-middleware.ts`, #34) requires every RPC
  document — a request body, or a GET's `payload` parameter — to be a
  well-formed JSON object before the framework parses it, so a malformed,
  empty or non-object document is answered with the typed 422 and writes
  nothing anywhere. A JSON object that is not a valid framework
  serialization still reaches the framework's deserializer, which does not
  catch its own failure: the framework answers its generic 500 and reports
  the raw error with `console.error` — a stack trace of about 1.3 KB on
  stderr, one per request. That error carries no request data (a forged
  document with a canary is sent by `scripts/e2e/security.mjs`, which
  proves the canary absent from the response and from both streams), so it
  breaks the one-record-per-line shape, not the redaction rule. Closing it
  needs either the framework's own deserializer at the boundary — a
  dependency this repository does not declare — or routing the framework's
  `console.error` into the catalog; both are left as a recorded decision
  on #34.
- **A process-level fault.** An uncaught exception or an unhandled
  rejection is caught by the Nitro node preset, which installs both hooks
  as the built entry loads (`trapUnhandledErrors` in
  `.output/server/index.mjs`): it prints the raw error with
  `console.error` — message and stack, and a message can quote a data value
  (a database constraint detail does) — and the process keeps running,
  where Node on its own would exit. The handlers under `src/` catch their
  own errors, so this is reached only by a defect. #34's decision is to
  leave both halves as they are: replacing the report means removing a hook
  the framework installs, which no test can observe on the built server;
  and making the process exit instead would turn any latent fault into a
  restart a caller can trigger, which nothing rules out. The SPEC sets no
  requirement on either.

`npm run migrate` is an operator command, not the server: it prints its own
progress lines (`migrate: …`) for a person at a shell, plus one JSON
`migration.completed` or `migration.failed` line. It never prints the
connection URL, not even masked.

`npm run purge-locked-accounts` (#31) is an operator command too. For a real
batch it writes exactly one JSON record, `retention.purge`, in #31's own
shape — which is NOT a catalog record (it has none of the base keys): counts
and the command outcome only (`dry_run`, `cutoff_now`, `batch_limit`,
`has_more`, `outcome`, `counts`), no identifier of any kind. An argument or
configuration error is a `retention.purge` error record on stderr. It is
listed here so nobody reads that command's output expecting the contract,
and so the one-record shape #31 pinned for it is not mistaken for an
omission (see Metrics). One error `detail` quotes an unrecognized argument
as the operator typed it — input at a local shell, not a server line.

## Limits

- Static assets carry no request ID (see Request IDs).
- `auth.signin_failed` and `auth.reset_completed` are emitted inside server
  functions, which need the TanStack Start request runtime, so no Vitest test
  reaches them. Their reason-code mapping is unit-tested, and their emission
  sites are driven end to end against the built server — a real browser on
  the real pages, each line read back by its request id — by
  `scripts/smoke/observability-events.mjs` (see Tests).
- The retention purge is not driven by this suite's integration tests: a
  real batch is unscoped, and would delete the accounts the parallel #31
  integration suite is using. That it writes nothing to the log, and counts
  in its own record instead, is proven against a scripted pool.
- The library's weak-secret warning cannot be reached under `NODE_ENV=test`
  (Better Auth skips its secret validation there), so that one path is proven
  on the built server by the smoke, not in Vitest.
- `app.started` is written when the request-logging middleware module loads.
  One other import-time event, `billing_clock.*`, may precede it depending on
  handler load order. The same boot line reaches the real stdout once during
  a DB-less unit run, because `tests/unit/template-id.test.ts` (#25) loads
  the module the billing clock sits behind without a sink installed first —
  test-run noise only (it was #29's `[billing-clock]` console line before
  #33 made it an event).
- `billing.checkout_created`, `billing.portal_created` and
  `billing.plan_rejected` are proven at the service layer
  (`tests/unit/billing-checkout-portal.test.ts`, and
  `tests/integration/billing-checkout-portal.test.ts` against the mock
  Stripe API), with the request scope opened around the call. They are not
  captured from a built server: there is no cloud + Stripe smoke scenario,
  and #30's `scripts/e2e/billing-ui.mjs` neither spawns nor captures the
  server. That a server function's event carries its request's id is
  pinned generically by `tests/unit/request-log-middleware.test.ts`, on a
  real h3 application — the service reads the scope the middleware opens
  and is passed nothing.
- Log volume and retention on stdout are the operator's (the container
  runtime's log driver).

## Handoffs

- #30 (billing UI, merged): `billing.checkout_created` and
  `billing.portal_created` are emitted by its Checkout and Portal service,
  and its plan-Price refusal goes through the catalog as
  `billing.plan_rejected` (it had a line written by hand to `console.error`).
  Nothing in #30 needs to change for these.
- #31: the user-initiated deletion flow now emits `account.deleted` through
  the catalog (it had a line written by hand to the console). The purge
  command's output is left exactly as #31 pinned it — one record.
- #37 (self-host packaging and operator docs), #38 (cloud deployment) and
  #39 (GOV-001 and the runbook): the `backup.completed` / `backup.failed`
  names stay reserved until one of them has something to attest. The source
  and the accountable owner of each backup signal are in the table under
  Metrics; where the backup alert is evaluated is the operator's, recorded
  there too. #39 also reconciles the daily managed backups with the weekly
  backups kept 14 days (TR-06).
  The purge command (#31) is shipped by a `COPY` per source file in the
  `Dockerfile`, and CI only builds that image — nothing runs the command in
  it, so one added import would break it silently. Its import closure equals
  that list today (eight files); a DB-less guard comparing the two, or
  running the command once in the built image, would close that.
- Observed while reading the paths above, for the slices that own them and
  not changed here:
  - #31 (test isolation): `tests/integration/account-retention.test.ts`
    asserts exact counts over an UNSCOPED purge selection, and runs
    `DELETE FROM "subscription"` — the whole table — at nine points to keep
    them exact. Both read and remove other suites' rows. Measured at the
    failing instant, its `selected` held six accounts #29's billing suite had
    locked seconds earlier (`sub_dup`, `sub_grace`, `sub_period`,
    `sub_concdup`, `sub_signinlocked`, `sub_atomic`); and its whole-table
    delete removes theirs mid-test. Main's ten suites at the time (#30's was
    not merged yet) happened not to overlap; this suite's eleventh worker
    shifted the timing and they did — with this suite exactly as first
    committed the parallel run fails 3 of 3, on none of its rows. It passes
    alone on a database of its own. Until those counts and deletes are scoped
    to its own accounts, run it on one (see Tests).
  - #35 (test tooling): `tests/integration/billing.test.ts` installs two
    triggers on `stripe_event` with no row filter
    (`insertEventFailureTrigger`, `insertEventCompletionFailureTrigger`), so
    for their duration every parallel suite's webhook write fails. Scoping
    each to its own event row — `WHEN (NEW."id" = '<event id>')`, three call
    sites — removes the interference this suite's delivery retry works
    around.
  - #34 (security hardening): two paths on which a value could reach an
    output line without passing the logger. Neither is changed here.
    - The rate limiter takes the client address from the first
      `X-Forwarded-For` entry whenever the header is present, with no check
      that it came from a trusted proxy — correct behind a proxy that owns
      the header, and a caller's choice of identity anywhere else. (This is
      an authorization question, not a logging one; it is listed because it
      was found on the same path.) *Resolved by #34: the address is the
      socket peer unless `TRUST_PROXY_HOPS` names the proxies in front of
      the app, and then the entry the nearest one appended (see Trusted
      proxies and client IPs in `src/server/auth/README.md`).*
    - A process-level fault (see Known non-JSON lines). *Decided by #34 —
      left as it is, with the measured behaviour recorded there.*

## Tests

- DB-less (CI `unit` job): `tests/unit/observability-*.test.ts`,
  `tests/unit/request-log-middleware.test.ts` (a real h3 application),
  `tests/unit/auth-library-log.test.ts`, `tests/unit/billing-clock.test.ts`.
  `observability-emitters.test.ts` also drives both of #31's deletion flows
  through the real transaction shape against a scripted pool; the
  `observability-boundaries.test.ts` guards additionally pin that every SPEC
  event name is wired, that the hosted-billing events have exactly one
  emitter, and that care services import no logging, billing or mode module.
  #30's `tests/unit/billing-checkout-portal.test.ts` captures the service's
  lines from the sink: one `billing.plan_rejected` per refused Price, the
  problem name only, and no hosted-session event on any refusal that
  precedes the account lookup.
- Against a disposable PostgreSQL 16 (`TEST_DATABASE_URL`):
  `tests/integration/observability.test.ts` drives the real auth library,
  the signed webhook endpoint, the entitlement boundary, the export endpoint,
  the account-deletion flow of #31 (a paying account, its subscription
  cancelled first) and the real migration command, captures every line from
  the sink — and every `console.*` call and every `fetch`, of which the
  expectation is none.
  Its deliveries that must process are retried on the retryable 5xx: the #29
  suite (`tests/integration/billing.test.ts`), which runs in parallel on the
  same database, installs an unscoped raising trigger on `stripe_event` for
  its own failure test, and a delivery landing in that window fails
  transiently by design. Scoping that trigger to its own event ids, as this
  suite does, would remove the interference at its source.
  #30's `tests/integration/billing-checkout-portal.test.ts` (the real Stripe
  SDK against a mock Stripe API) captures the lines of its flows the same
  way: exactly one `billing.checkout_created` / `billing.portal_created` per
  session handed over — the first inside a request scope, carrying its
  `request_id`, `route_template` and `method` — and none on any refusal: an
  unknown or self-host mode, an unverified email, invalid input, a missing
  `STRIPE_PRICE_ID` or `APP_URL`, a plan rejection, a locked account, the
  duplicate-active `CONFLICT` (whose convenience Portal session included), a
  Stripe error, or a URL the server rejected. After every test in that file
  the whole capture is swept for a Stripe identifier, an address, an account
  id and a hosted URL.
  Run the integration suite as two groups (see Handoffs for why): the eleven
  suites other than #31's in parallel on one database, and #31's on a
  database of its own.
- Built server: `npm run build`, then
  `node scripts/smoke/observability.mjs --scenario <selfhost|selfhost-weak-secret|mode-missing|cloud-launch-disabled>`.
  The sibling `scripts/smoke/runtime-modes.mjs --network` proves the GTM
  boundary at the request level in a browser.
- Built server, the events written inside a request:
  `scripts/smoke/observability-events.mjs` spawns the built server too
  (self-host, a fresh random secret) and drives the real pages with a real
  browser (Chrome, or `PARITY_CHROME_EXECUTABLE`); every step reads the
  `x-request-id` of its server-function response and the lines of that
  request back from stdout. It needs a migrated disposable database
  (`TEST_DATABASE_URL`, `DATABASE_URL` or `--database-url`).

  ```sh
  node scripts/smoke/observability-events.mjs --scenario selfhost
  node scripts/smoke/observability-events.mjs --scenario selfhost-smtp \
    --smtp-host 127.0.0.1 --smtp-port 1025 --smtp-user U --smtp-password P \
    --mailpit-http-url http://127.0.0.1:8025
  ```

  `selfhost`: sign-up; a wrong password and an address with no account (the
  same two lines, so the log cannot say which); a successful sign-in (no
  failure line); the limiter's refusal (one line, no library line); a
  refused and a completed account deletion, the rows verified gone.
  `selfhost-smtp` also proves `auth.verification_sent`, the
  `email_not_verified` refusal and `auth.reset_completed`; it reads the SMTP
  sink's Mailpit-compatible API for this run's own addresses and deletes
  nothing. Both end with the whole of stdout and stderr scanned for every
  address, password, mail token, the user id, the database URL's
  credentials, the auth secret and the SMTP password.

  The sign-in limiter is per IP (20 attempts per 10 minutes) and its counters
  live in the database, so each `selfhost` run spends about ten: the smoke
  reads what is left first and refuses, with the wait, when an earlier run
  has spent it.

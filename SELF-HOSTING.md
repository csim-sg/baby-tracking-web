# Self-hosting Toddlebook

This guide runs Toddlebook on your own machine or server with Docker Compose:
the web app plus a PostgreSQL 16 database. A self-hosted instance has the full
digital care log (accounts, child profiles, sheet templates, day logs, filled
printing, JSON export) and the free printable sheet. It has no subscription,
no billing pages and no connection to Stripe.

`compose.selfhost.yaml` is the only supported self-host setup. Other stacks,
managed hosting and installers are not provided.

## Support and versions

- There is no SLA, uptime commitment or guaranteed support response time.
  You run, secure, back up and update your own instance.
- Supported version: the latest tagged self-host release only, following the
  release policy in [`SELF-HOST-RELEASE.md`](SELF-HOST-RELEASE.md) (`vMAJOR.MINOR.PATCH` tags that
  are never moved or reused, with the image digest recorded in the release
  notes). Upgrade to the latest release before reporting a problem.
- **No self-host release has been published yet.** Until one is, you can
  build the image from a checkout of this repository as described below.
  Such a build is not a release and has no version guarantee.
- Requirements: Docker Engine with the Compose plugin version 2.20 or later
  (`docker compose version`). Tested on Linux x86_64 with Docker 29.10.1 and
  Compose 5.8.1. The database is the bundled `postgres:16-alpine` service.
- Security issues: follow [`SECURITY.md`](SECURITY.md).

## What runs

| Service | What it does |
|---|---|
| `postgres` | PostgreSQL 16. Data lives in the named volume `toddlebook-selfhost_postgres-data`. Health-checked with `pg_isready`. |
| `migrate` | One-shot job. Applies the database migrations, then exits. It runs on every `up`; once the schema is current it changes nothing. |
| `app` | The web server on port 3000. Starts after `migrate` finishes. Health-checked through `/healthz`. |

If the migration job fails, the app still starts: the printable sheet at `/`
keeps working, while sign-in and every `/app` page answer `503` until the
database schema is complete. Fix the cause (see `docker compose logs migrate`)
and run `up` again; no app restart is needed.

## First start

All commands run from the repository root. Every command names the Compose
file explicitly; without `-f compose.selfhost.yaml`, Docker Compose would use
the unrelated `compose.yaml`.

1. Get the code and create your settings file:

   ```sh
   git clone https://github.com/csim-sg/baby-tracking-web.git toddlebook
   cd toddlebook
   cp .env.example .env
   chmod 600 .env
   ```

2. Fill in the two secrets in `.env`:

   ```sh
   openssl rand -hex 32      # paste as POSTGRES_PASSWORD
   openssl rand -base64 48   # paste as AUTH_SECRET
   ```

   Set `APP_URL` to the address people will type in the browser. The
   defaults serve `http://localhost:3000` on this machine only. `.env.example`
   explains every other setting.

3. Build and start:

   ```sh
   docker compose -f compose.selfhost.yaml up -d --build
   ```

4. Check that it is ready:

   ```sh
   docker compose -f compose.selfhost.yaml ps -a   # migrate: exited (0); app, postgres: healthy
   curl -s http://localhost:3000/readyz            # {"status":"ok","mode":"selfhost",...}
   ```

5. Open `APP_URL`, choose **Sign up**, and create the first account. Anyone
   who can reach the address can create an account, so do not expose the
   instance to the internet unless you intend that.

## Address, HTTPS and reverse proxy

Sign-in and every form submission are accepted only from the exact `APP_URL`
origin (scheme, host and port). Opening the instance under another address,
for example an IP address when `APP_URL` names a host, makes sign-in fail.

- **This machine only** (default): `APP_URL=http://localhost:3000`,
  `TODDLEBOOK_BIND_ADDRESS=127.0.0.1`.
- **A trusted home or office network without TLS**: set
  `TODDLEBOOK_BIND_ADDRESS=0.0.0.0` and `APP_URL=http://<host>:3000`.
  Passwords and session cookies then travel unencrypted on that network.
- **The internet**: always put a TLS-terminating reverse proxy in front. Keep
  `TODDLEBOOK_BIND_ADDRESS=127.0.0.1` so only the proxy can reach the app,
  and set:

  ```sh
  APP_URL=https://care.example.org
  TRUST_PROXY_HOPS=1
  ```

  With an `https://` `APP_URL`, session cookies are marked `Secure`.
  `TRUST_PROXY_HOPS` is the number of proxies that append `X-Forwarded-For`;
  the sign-in rate limits use it to find the client address. Leave it at `0`
  when browsers reach the app directly, or one client could pick its own
  rate-limit bucket.

  A minimal [Caddy](https://caddyserver.com/) configuration on the same host,
  which obtains and renews the certificate itself:

  ```
  care.example.org {
      reverse_proxy 127.0.0.1:3000
  }
  ```

  Any proxy works if it forwards the original `Host` and `Origin` headers and
  appends the client address to `X-Forwarded-For`.

After changing `.env`, apply it with
`docker compose -f compose.selfhost.yaml up -d`.

## Email (optional)

Without SMTP settings:

- sign-up needs no email verification (the sign-up page says so);
- "forgot password" cannot send mail; the operator resets passwords with the
  command below.

To enable email, set all four of `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER` and
`SMTP_PASSWORD`, plus `SMTP_FROM`, then run `up -d` again. Port 465 uses
implicit TLS; other ports upgrade with STARTTLS when the server offers it.
Email verification is then required for new sign-ups, and password reset
links are sent by mail. If any of the four is missing, the instance behaves
as if no SMTP was configured.

## Reset a password

The reset command runs inside the app container and needs no email. It sets a
new password (12–128 characters) and signs that account out everywhere:

```sh
read -r RESET_EMAIL; read -rs RESET_PASSWORD; export RESET_EMAIL RESET_PASSWORD
docker compose -f compose.selfhost.yaml exec -e RESET_EMAIL -e RESET_PASSWORD \
  app node scripts/reset-password.mjs
unset RESET_EMAIL RESET_PASSWORD
```

Reading the values into variables keeps the password out of your shell
history. The command is not reachable over HTTP.

## Backups

The database holds everything: accounts, children's nicknames, templates,
logs and entries. Treat backups as sensitive data: encrypt them and keep at
least one copy off this machine. Separately and just as carefully, keep a
copy of `.env`; it holds the database password and `AUTH_SECRET`.

Create a backup (safe while the app is running):

```sh
docker compose -f compose.selfhost.yaml exec -T postgres \
  pg_dump -U toddlebook -d toddlebook --format=custom \
  > "toddlebook-$(date -u +%Y%m%dT%H%M%SZ).dump"
```

Scheduling, retention and monitoring are yours. For example, run the command
daily from cron, keep a few weeks of dumps, and alert yourself when no backup
has succeeded in 26 hours or when the command exits non-zero. Test a restore
regularly; an untested backup may not work when you need it.

## Restore

Restoring replaces every row in the database with the backup's contents.
Everyone is signed out unless the sessions in the backup are still valid.

```sh
docker compose -f compose.selfhost.yaml stop app
docker compose -f compose.selfhost.yaml exec -T postgres \
  pg_restore -U toddlebook -d toddlebook --clean --if-exists --single-transaction \
  < toddlebook-20260101T020000Z.dump
docker compose -f compose.selfhost.yaml up -d
```

To restore onto a new machine, set up `.env` and the checkout first, start
only the database and wait until it is healthy
(`docker compose -f compose.selfhost.yaml up -d --wait postgres`), run the
`pg_restore` command above, then `up -d` the whole stack. The new
`AUTH_SECRET` signs everyone out; passwords keep working. The
migration job brings a backup from an older version up to the current schema.
Restoring a backup taken with a newer version into an older version is not
supported.

## Upgrades

Migrations only move forward. The way back from a failed upgrade is the
backup you take first.

1. Read the release notes for migration requirements and configuration
   changes.
2. Take a backup (above).
3. Get the new version:
   - building from source: `git fetch --tags && git checkout vX.Y.Z`, then
     `docker compose -f compose.selfhost.yaml up -d --build`;
   - using a published image: set `TODDLEBOOK_IMAGE` in `.env` to the new
     version tag, then
     `docker compose -f compose.selfhost.yaml pull` and
     `docker compose -f compose.selfhost.yaml up -d`.
4. Confirm that `migrate` exited `0` and `/readyz` reports `"status":"ok"`.

To roll back, stop the stack, return to the previous version (tag or
`TODDLEBOOK_IMAGE`), restore the backup from step 2, and start it again.

PostgreSQL major-version upgrades (16 to a later major version) are not
automatic: back up, move to a new volume with the new image, and restore.

## Versioned images

Published images will carry an immutable `vMAJOR.MINOR.PATCH` tag, and each
release's notes will record the image digest. Pin the version, or the digest
for an exact image, in `.env`:

```sh
TODDLEBOOK_IMAGE=<registry>/<name>:v1.2.3
TODDLEBOOK_IMAGE=<registry>/<name>:v1.2.3@sha256:<digest>
```

Do not use a moving tag such as `latest`. The registry and image name are
announced with the first release; until then, leave the default
`toddlebook:selfhost-local` and build from source.

## Monitoring

- `GET /healthz` — the process is serving (used by the container health
  check; never touches the database).
- `GET /readyz` — `200` when the digital surface is ready; `503` with the
  failing check (`database`, `auth`) otherwise.
- `docker compose -f compose.selfhost.yaml logs app` — one JSON object per
  line. No passwords, tokens or care data are logged.
- `docker compose -f compose.selfhost.yaml logs migrate` — the last migration
  run; its `migration.completed` line names the newest applied migration.

## Privacy and outbound connections

- Self-host mode loads no tag manager, analytics or telemetry, and never
  contacts Stripe.
- The server makes outbound connections only to your SMTP server, and only
  when you configured one.
- Visitors' browsers load the page fonts from Google Fonts
  (`fonts.googleapis.com`, `fonts.gstatic.com`).

## Licences and notices

The image ships the project licence and third-party notices that exist in the
checkout it was built from, under `/app/licenses`:

```sh
docker compose -f compose.selfhost.yaml exec app ls /app/licenses
```

The third-party inventory is [`THIRD-PARTY-LICENSES.md`](THIRD-PARTY-LICENSES.md).
Licence texts for the `node:22-alpine` base-image packages are not in the
image. [`SELF-HOST-RELEASE.md`](SELF-HOST-RELEASE.md) records where the Alpine
sources named for the inventoried GPL package versions can be retrieved.
[`GPL-SOURCE-OFFER.md`](GPL-SOURCE-OFFER.md) is an unpublished template a
founder could adopt later. It is not a written offer, it is not in force,
and neither file states that the image meets those licences.

## Commands that do nothing in self-host

`scripts/purge-locked-accounts.mjs` (the cloud retention purge for unpaid
accounts) exits successfully without changes in self-host mode: there are no
subscriptions, so no account is ever locked for non-payment.

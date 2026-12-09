# Toddlebook

Printable 24-hour child care logs, rendered with TanStack Start. Live at
[`toddlebook.com`](https://toddlebook.com) (also
[`www.toddlebook.com`](https://www.toddlebook.com)).

The page loads the `GTM-NP4XPXZS` Google Tag Manager script immediately. Its
inline setup is the supplied `gtag('js', …)` snippet; no consent gate is
implemented.

## Local development

```sh
npm install
npm run dev
```

## Tests

```sh
npm run typecheck
npm run test:unit          # no services needed
npm run test:integration   # needs TEST_DATABASE_URL (PostgreSQL 16)
npm run test:coverage      # unit + integration + per-file coverage gate
```

`TEST_DATABASE_URL` must point at a **disposable** PostgreSQL 16 server
whose role can `CREATE DATABASE` (e.g.
`docker run -d --rm -e POSTGRES_USER=tb_itest_runner -e POSTGRES_PASSWORD=… -e POSTGRES_DB=tb_itest_db -p 127.0.0.1:55435:5432 postgres:16`).
The integration harness migrates a fresh template database per run with
the real `npm run migrate` and gives every test file its own clone, then
drops them. Never point it at a shared, staging or production server. Use
distinctive credentials: the observability tests assert that the database
user and password never appear in migrate output, so a short user such as
`test` collides with ordinary words.

`test:integration` and `test:coverage` fail when the database is missing,
when any test is skipped, or when no test ran. Plain `npm test` still
skips integration files without a database. `test:coverage` enforces 100%
branch coverage on the critical modules listed in `vitest.config.ts`
(authorization, entitlement, validation, export, redaction) and writes the
report to `coverage/`.

## Docker Compose

Build and start the production SSR container:

```sh
docker compose up --build -d
```

Open `http://localhost:3000`. To stop it:

```sh
docker compose down
```

To use another host port, change the left side of `3000:3000` in `compose.yaml`.

This container serves the printable sheet only. To run your own instance with
accounts and digital care logs (the app plus PostgreSQL 16, no billing), follow
[`SELF-HOSTING.md`](SELF-HOSTING.md) and `compose.selfhost.yaml`.

## CI and production deployment

CI on pull requests and pushes to `main`/`new-main` installs dependencies,
typechecks, runs the unit suite and the integration suite with the coverage
gate against a `postgres:16` service container (test reports and coverage
are uploaded as the `integration-test-reports` artifact),
builds the app and image, and verifies the served production sheet against
the committed parity baseline. It installs the exact Chrome for Testing
158.0.8127.36 build used for that baseline (checksum-verified); the runner's
preinstalled browser may be a different version. CI never recaptures the
baseline.

`compose.prod.yaml` removes the published host port and routes through the
production Docker host's external `ingress-network` and Traefik. Deployment
runs **only after a successful CI push to `main`** and only when the repository
variable `DEPLOY_ENABLED` is `true`; changes on `new-main` are not deployed.
This is configured and enabled. The current production deployment is healthy;
the latest deployment workflow is [run 45370960605](https://github.com/csim-sg/baby-tracking-web/actions/runs/45370960605).

The `production` GitHub environment and SSH deployment credentials are
configured. No required-reviewer gate is set on the environment. The workflow
uses pinned SSH host-key verification and deploys only the Toddlebook Compose
project; it does not modify or stop other projects on the host.

If setting up a replacement deployment host:

1. Point both domain records at the production Traefik host, verify HTTPS and
   that the Docker host has `ingress-network`.
2. Set repository variables `DEPLOY_SSH_HOST` (the SSH-reachable Docker host)
   and `DEPLOY_SSH_USER` (an account with Docker access). Set secrets
   `DEPLOY_SSH_KEY` and `DEPLOY_SSH_KNOWN_HOSTS` (the **verified, pinned** SSH
   host-key line; do not trust a blind `ssh-keyscan` during deployment).
   The GitHub-hosted runner must be able to SSH to that host.
3. If runtime secrets become necessary, set `DEPLOY_AWS_ROLE_ARN` to an
   OIDC-assumable role with only `kms:Decrypt` for the KMS key in `.sops.yaml`.
   Restrict the role trust to this repository and the `production` environment.
   Encrypt a local `secrets/runtime.plain.env` (requires KMS Encrypt access):

   ```sh
   mkdir -p secrets
   sops --encrypt --filename-override secrets/runtime.enc.env \
     --input-type dotenv --output-type dotenv \
     secrets/runtime.plain.env > secrets/runtime.enc.env
   ```

   Commit **only** `secrets/runtime.enc.env`. The plaintext file is ignored.
   Deployment decrypts it into runner temporary storage and passes it to
   Compose; no runtime secrets file is required for the current, stateless app.

4. Enable `DEPLOY_ENABLED=true` only after the above checks. Add a required
   reviewer to the `production` environment if deployments should need human
   approval.

SOPS/AWS KMS support is optional and currently unused: this stateless app has
no runtime secrets. The deployment workflow remains inactive whenever
`DEPLOY_ENABLED` is not `true`.

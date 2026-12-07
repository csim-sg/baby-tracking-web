FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build
RUN npm prune --omit=dev
# Notices shipped with the image (issue #37; #41 R1). Copies whichever of the
# project licence and third-party notice files exist in this checkout.
RUN mkdir -p licenses \
  && for notice in LICENSE NOTICE THIRD-PARTY-LICENSES.md; do \
       if [ -f "$notice" ]; then cp "$notice" licenses/; fi; \
     done

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
WORKDIR /app
COPY --from=build --chown=node:node /app/.output ./.output
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/licenses ./licenses
# Operator commands run from this image (no HTTP surface): the one-shot
# migration, the password reset and the retention purge. Each relative
# import these scripts load under --experimental-strip-types is listed here;
# tests/unit/runtime-image-assets.test.ts fails when one is missing.
COPY --from=build --chown=node:node /app/scripts/migrate.mjs ./scripts/migrate.mjs
COPY --from=build --chown=node:node /app/scripts/reset-password.mjs ./scripts/reset-password.mjs
COPY --from=build --chown=node:node /app/scripts/purge-locked-accounts.mjs ./scripts/purge-locked-accounts.mjs
COPY --from=build --chown=node:node /app/src/server/db/migrations ./src/server/db/migrations
COPY --from=build --chown=node:node /app/src/server/db/auth-migration-config.ts ./src/server/db/auth-migration-config.ts
COPY --from=build --chown=node:node /app/src/server/auth/base-options.ts ./src/server/auth/base-options.ts
COPY --from=build --chown=node:node /app/src/server/observability/logger.ts ./src/server/observability/logger.ts
COPY --from=build --chown=node:node /app/src/server/observability/events.ts ./src/server/observability/events.ts
COPY --from=build --chown=node:node /app/src/server/observability/redact.ts ./src/server/observability/redact.ts
COPY --from=build --chown=node:node /app/src/server/care/account-delete.ts ./src/server/care/account-delete.ts
COPY --from=build --chown=node:node /app/src/server/billing/access-mapping.ts ./src/server/billing/access-mapping.ts
COPY --from=build --chown=node:node /app/src/server/billing/cancel-subscription.ts ./src/server/billing/cancel-subscription.ts
COPY --from=build --chown=node:node /app/src/server/billing/retention-purge.ts ./src/server/billing/retention-purge.ts
COPY --from=build --chown=node:node /app/src/server/billing/stripe-client.ts ./src/server/billing/stripe-client.ts
COPY --from=build --chown=node:node /app/src/server/db/pool.ts ./src/server/db/pool.ts
COPY --from=build --chown=node:node /app/src/server/runtime-config.ts ./src/server/runtime-config.ts
USER node
EXPOSE 3000
CMD ["node", ".output/server/index.mjs"]

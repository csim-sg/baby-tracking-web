FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build
RUN npm prune --omit=dev

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
WORKDIR /app
COPY --from=build --chown=node:node /app/.output ./.output
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/scripts/purge-locked-accounts.mjs ./scripts/purge-locked-accounts.mjs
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

# Verified official linux/amd64 manifest, not the mutable tag or multiarch index.
# Image build/scan and native Compose smoke tests are required before promotion.
FROM docker.io/library/node:24.21.0-trixie-slim@sha256:c83040f7e24bacea68e58a0b96a484ba430bf24abb2973eab7ba4701144b7b63 AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN test "$(node --version)" = "v24.21.0" && test "$(npm --version)" = "11.19.0" \
    && npm ci --include=dev --include=optional --ignore-scripts --no-audit --no-fund
COPY apps ./apps
RUN npm run build
FROM build AS admin-deps
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
FROM docker.io/library/node:24.21.0-trixie-slim@sha256:c83040f7e24bacea68e58a0b96a484ba430bf24abb2973eab7ba4701144b7b63 AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/dist/shared ./dist/shared
COPY scripts/healthcheck.mjs ./scripts/healthcheck.mjs
FROM runtime AS core
# flock is an intentional, tested production dependency; fail build if unavailable.
RUN test -x /usr/bin/flock
COPY --from=build /app/dist/core ./dist/core
USER 10001:10001
CMD ["node", "dist/core/src/main.mjs"]
FROM runtime AS gateway
COPY --from=build /app/dist/gateway ./dist/gateway
USER 10002:10002
CMD ["node", "dist/gateway/src/main.mjs"]
FROM runtime AS admin
COPY --from=build /app/dist/admin ./dist/admin
COPY --from=admin-deps /app/node_modules ./node_modules
USER 10003:10003
CMD ["node", "dist/admin/src/main.mjs"]

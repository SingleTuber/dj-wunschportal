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
# Official Debian slim linux/amd64, registry-verified 2026-12-18 manifest.
# It already includes the fixed Debian package versions identified by CI #2.
# Copy only the exact Node binary, not the Node image's bundled npm/yarn/corepack/etc.
# The intact Debian package inventory remains available for an honest image scan.
FROM docker.io/library/debian:trixie-slim@sha256:110eb7328fd5fe79e6ffe98b9049db1d444f645f6978f5b3575aefdf998d4dea AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /usr/local/bin/node /usr/local/bin/node
# Fail the build if required dynamic libraries / SQLite are unavailable, or build tools leak.
RUN test "$(node --version)" = "v24.21.0" \
    && node --input-type=module -e 'import {DatabaseSync} from "node:sqlite"; const db = new DatabaseSync(":memory:"); if(db.prepare("SELECT 1 AS ok").get().ok !== 1) process.exit(1); db.close()' \
    && ! command -v npm && ! command -v npx && ! command -v yarn && ! command -v corepack \
    && test ! -e /usr/local/lib/node_modules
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

# Syntax: docker build -f docker/api.Dockerfile .
# Build context must be the repository root.

# ---- Base: pinned Node 24 Alpine multiarch digest (matches root engines) ----
FROM node:26.15.0-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS base
RUN apk upgrade --no-cache && npm install -g pnpm@11.22.0
WORKDIR /repo

# ---- Dependencies + build ----
FROM base AS builder
ARG VIBRESS_VERSION=1.2.0
ARG GIT_SHA=HEAD
ARG BUILD_DATE=""

COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @vibress/plugin-sdk build && \
    node scripts/build-production-bundles.mjs && \
    find apps/api/dist -name "*.map" -delete

# Extract production runtime native dependencies into an isolated directory
RUN mkdir -p /repo/runtime_node_modules && \
    cp -rL node_modules/.pnpm/argon2@*/node_modules/argon2 /repo/runtime_node_modules/argon2 && \
    cp -rL node_modules/.pnpm/argon2@*/node_modules/@phc /repo/runtime_node_modules/@phc && \
    cp -rL node_modules/.pnpm/node-gyp-build@*/node_modules/node-gyp-build /repo/runtime_node_modules/node-gyp-build

# ---- Runtime: non-root, minimal immutable runtime, hardened container ----
FROM node:26.15.0-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS runtime
ARG VIBRESS_VERSION=1.2.0
ARG GIT_SHA=HEAD
ARG BUILD_DATE=""

LABEL org.opencontainers.image.title="vibress-api" \
      org.opencontainers.image.description="Vibress Core API Server" \
      org.opencontainers.image.version="${VIBRESS_VERSION}" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.created="${BUILD_DATE}" \
      org.opencontainers.image.vendor="Vibress"

ENV NODE_ENV=production
ENV VIBRESS_VERSION=${VIBRESS_VERSION}
ENV GIT_SHA=${GIT_SHA}

# Upgrade Alpine packages, enforce OpenSSL floor, install bubblewrap sandbox runner, and remove npm/npx
RUN apk upgrade --no-cache && \
    apk add --no-cache --upgrade 'libcrypto3>=3.5.9-r2' 'libssl3>=3.5.9-r2' bubblewrap && \
    rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

WORKDIR /repo
RUN mkdir -p /repo/content /repo/packages/database && chown -R node:node /repo

# Copy only production compiled artifacts, migrations, and runtime native modules
COPY --from=builder --chown=node:node /repo/runtime_node_modules /repo/node_modules
COPY --from=builder --chown=node:node /repo/packages/database/migrations /repo/packages/database/migrations
COPY --from=builder --chown=node:node /repo/apps/api/dist /repo/apps/api/dist

USER node
WORKDIR /repo/apps/api
EXPOSE 7780

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:7780/health/ready >/dev/null 2>&1 || exit 1

CMD ["node", "dist/main.js"]
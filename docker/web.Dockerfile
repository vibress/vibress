# Syntax: docker build -f docker/web.Dockerfile .
# Build context must be the repository root.
# Requires apps/web/next.config.mjs output: 'standalone'.

FROM node:26.15.0-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS base
RUN node --version && test "$(node -v)" = v24.22.3 && npm install -g pnpm@11.22.0 && test "$(pnpm -v)" = 11.22.0
WORKDIR /repo

FROM base AS builder
COPY . .
ENV NX_WORKSPACE_ROOT=
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @vibress/web build

FROM node:26.15.0-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e AS runtime
# Alpine fix floor for CVE-2026-124709 and CVE-2026-140044. Fail the build on stale mirrors.
RUN node --version && test "$(node -v)" = v24.22.3 && \
    apk upgrade --no-cache && \
    apk add --no-cache --upgrade 'libcrypto3>=3.5.9-r2' 'libssl3>=3.5.9-r2' 'busybox>=1.37.0-r32'
ENV NODE_ENV=production HOSTNAME=0.0.0.0 PORT=7778
# Remove the bundled npm CLI (not needed at runtime; carries unpatched
# bundled deps: brace-expansion, tar, undici, ip-address)
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
WORKDIR /app
COPY --from=builder --chown=node:node /repo/apps/web/.next/standalone ./
# The monorepo standalone server resolves static assets relative to apps/web.
COPY --from=builder --chown=node:node /repo/apps/web/.next/static ./apps/web/.next/static
COPY --from=builder --chown=node:node /repo/apps/web/public ./public
COPY --from=builder --chown=node:node /repo/apps/web/public ./apps/web/public
COPY --from=builder --chown=node:node /repo/apps/web/src/themes ./src/themes
COPY --from=builder --chown=node:node /repo/apps/web/src/themes ./apps/web/src/themes
USER node
EXPOSE 7778
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:7778/ >/dev/null 2>&1 || exit 1
CMD ["node", "apps/web/server.js"]
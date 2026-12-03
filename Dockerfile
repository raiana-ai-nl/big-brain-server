# syntax=docker/dockerfile:1.7
# Big Brain backend: one Node.js process with Relate embedded (native library via koffi).
# Debian trixie (glibc 2.41) base images: the prebuilt Relate binaries target linux-gnu
# x64/arm64, and relate-linux-x64 1.4.0 needs glibc >= 2.39 (bookworm has 2.36).

ARG NODE_VERSION=24

# ---- base: pnpm via corepack ---------------------------------------------------
FROM node:${NODE_VERSION}-trixie-slim AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

# ---- build: all deps + TypeScript compile -------------------------------------
FROM base AS build
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

# ---- tools: the build stage plus scripts and config ---------------------------
# Used only by docker-compose.judges.yml (seeding the demo event, the walkthrough).
FROM build AS tools
COPY scripts ./scripts
COPY config ./config

# ---- prod-deps: runtime dependencies only --------------------------------------
FROM base AS prod-deps
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile --prod

# ---- runtime ------------------------------------------------------------------
FROM node:${NODE_VERSION}-trixie-slim AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8443 \
    TLS_ENABLED=true \
    TLS_CERT_PATH=/app/certs/server.crt \
    TLS_KEY_PATH=/app/certs/server.key \
    TLS_CA_PATH=/app/certs/rootCA.pem \
    RELATE_DB_PATH=/data/relate \
    GOOGLE_APPLICATION_CREDENTIALS=/run/secrets/firebase_service_account
WORKDIR /app
# The Relate data directory must exist (owned by the non-root user) before the
# named volume is first mounted, so the volume inherits the ownership.
RUN mkdir -p /data/relate /app/certs && chown -R node:node /data
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
USER node
EXPOSE 8443
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD ["node", "dist/healthcheck.js"]
STOPSIGNAL SIGTERM
CMD ["node", "dist/index.js"]

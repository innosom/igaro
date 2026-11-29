# One image for api, web, worker and the one-shot tools (migrate, db:pgboss, seed); compose picks the command.
# Build context is the repository root:  docker build -f deploy/Dockerfile --target app .
# Targets: `app` (api, web, tools) and `worker` (app + Chromium for card rendering).
# No secret is read or baked in at build time. The only build argument is the PRIVATE address of the API, because
# Next.js bakes its /api/v1 rewrite destination into the build.

FROM node:22-bookworm-slim AS build
ARG API_URL=http://api:4000
ENV API_URL=${API_URL} \
    NEXT_TELEMETRY_DISABLED=1 \
    CI=true
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && corepack enable \
 && corepack prepare pnpm@9.15.9 --activate
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile && pnpm -r build

FROM node:22-bookworm-slim AS app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOME=/tmp
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && corepack enable \
 && corepack prepare pnpm@9.15.9 --activate
WORKDIR /repo
# The whole built workspace, including node_modules: workspace packages resolve each other through it, and the
# migrate/seed tools need the Prisma CLI and tsx (dev dependencies). Runs as the unprivileged `node` user.
COPY --from=build --chown=node:node /repo /repo
USER node
CMD ["node", "apps/api/dist/server.js"]

FROM app AS worker
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-liberation fonts-noto-core \
 && rm -rf /var/lib/apt/lists/*
ENV CHROME_PATH=/usr/bin/chromium
USER node
CMD ["node", "apps/worker/dist/main.js"]

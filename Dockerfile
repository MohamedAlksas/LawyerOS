# syntax=docker/dockerfile:1.7

FROM public.ecr.aws/docker/library/node:26.13.0-bookworm-slim@sha256:add5c17c14752c54d2f3d519ec46a3815684d41c33f198bcb09fb998f7dcbf68 AS base
WORKDIR /app

FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

FROM base AS builder
ARG APP_RELEASE_VERSION
ARG GIT_REVISION
ENV NEXT_TELEMETRY_DISABLED=1 \
    NODE_OPTIONS="--max-old-space-size=2560"
COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json next.config.ts tsconfig.json postcss.config.mjs prisma.config.ts next-env.d.ts ./
COPY prisma ./prisma
COPY public ./public
COPY src ./src
COPY ops/scripts/backup-lib.mjs ops/scripts/write-build-release-identity.mjs ./ops/scripts/
RUN npx prisma generate \
  && npm run build \
  && mkdir -p dist \
  && ./node_modules/.bin/esbuild src/worker/index.ts \
    --bundle \
    --platform=node \
    --target=node26 \
    --packages=external \
    --alias:@=./src \
    --outfile=dist/worker.cjs \
  && ./node_modules/.bin/esbuild src/cli/provision-owner.ts \
    --bundle \
    --platform=node \
    --target=node26 \
    --packages=external \
    --alias:@=./src \
    --outfile=dist/provision-owner.cjs

FROM base AS prod-deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/node_modules/@prisma/client ./node_modules/@prisma/client

FROM base AS chromium-base
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates tzdata openssl \
  && rm -rf /var/lib/apt/lists/*
COPY --from=prod-deps /app/node_modules ./node_modules
COPY package.json ./
RUN ./node_modules/.bin/playwright-core install-deps chromium \
  && rm -rf /var/lib/apt/lists/*
RUN ./node_modules/.bin/playwright-core install --only-shell chromium \
  && chmod -R a+rX /ms-playwright \
  && groupadd -g 10001 lawoffice \
  && useradd -u 10001 -g 10001 -d /tmp -s /bin/sh lawoffice \
  && mkdir -p /var/lib/lawoffice/storage /var/lib/lawoffice/ops \
  && chown -R 10001:10001 /var/lib/lawoffice \
  && chmod 0700 /var/lib/lawoffice/storage /var/lib/lawoffice/ops

FROM chromium-base AS runtime
ARG APP_RELEASE_VERSION=dev
ARG GIT_REVISION=unknown
LABEL org.opencontainers.image.title="LawOffice OS" \
      org.opencontainers.image.version="${APP_RELEASE_VERSION}" \
      org.opencontainers.image.revision="${GIT_REVISION}"
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000 \
    TZ=UTC \
    HOME=/tmp \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    APP_RELEASE_VERSION=${APP_RELEASE_VERSION} \
    GIT_REVISION=${GIT_REVISION}
COPY --from=builder /app/.next ./.next
COPY --from=builder /app/public ./public
COPY --from=builder /app/dist/worker.cjs ./dist/worker.cjs
COPY --from=builder /app/dist/provision-owner.cjs ./dist/provision-owner.cjs
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/next.config.ts ./next.config.ts
COPY ops/docker/entrypoint.sh ops/docker/restore-mode-guard.sh /app/ops/docker/
RUN chmod 0755 /app/ops/docker/entrypoint.sh /app/ops/docker/restore-mode-guard.sh
USER 10001:10001
ENTRYPOINT ["/app/ops/docker/entrypoint.sh"]
CMD ["npm", "run", "start"]

FROM base AS migrator
ARG APP_RELEASE_VERSION=dev
ARG GIT_REVISION=unknown
LABEL org.opencontainers.image.title="LawOffice OS Migrator" \
      org.opencontainers.image.version="${APP_RELEASE_VERSION}" \
      org.opencontainers.image.revision="${GIT_REVISION}"
ENV NODE_ENV=production \
    TZ=UTC \
    HOME=/tmp \
    APP_RELEASE_VERSION=${APP_RELEASE_VERSION}
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates openssl \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd -g 10001 lawoffice \
  && useradd -u 10001 -g 10001 -d /tmp -s /bin/sh lawoffice
COPY --from=deps /app/node_modules ./node_modules
COPY package.json prisma.config.ts ./
COPY prisma ./prisma
COPY ops/docker/entrypoint.sh ops/docker/restore-mode-guard.sh /app/ops/docker/
RUN ./node_modules/.bin/prisma --version \
  && chmod -R a+rX /app/node_modules \
  && chmod 0755 /app/ops/docker/entrypoint.sh /app/ops/docker/restore-mode-guard.sh
USER 10001:10001
ENTRYPOINT ["/app/ops/docker/entrypoint.sh"]
CMD ["npx", "prisma", "migrate", "deploy"]
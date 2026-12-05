# Сервер Sync.CMD. Один контейнер: API, админка и сайт публикаций. Запуск через tsx — общие пакеты
# protocol и publish лежат в workspace как исходники, бандлить сервер ради этого не нужно.
FROM node:24-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=1
RUN corepack enable && corepack prepare pnpm@11.24.0 --activate
WORKDIR /app

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/publish/package.json packages/publish/
COPY packages/engine/package.json packages/engine/
COPY packages/server/package.json packages/server/
COPY packages/testkit/package.json packages/testkit/
COPY packages/plugin/package.json packages/plugin/
COPY packages/cli/package.json packages/cli/
COPY packages/web/package.json packages/web/
# Сервер + панель (панель собирается здесь же и уходит в статику сервера).
RUN pnpm install --frozen-lockfile --filter @sync-cmd/server... --filter @sync-cmd/web... --filter . --prod=false

FROM deps AS build
COPY tsconfig.base.json ./
COPY packages/protocol ./packages/protocol
COPY packages/engine ./packages/engine
COPY packages/web ./packages/web
COPY packages/server/public ./packages/server/public
RUN pnpm --filter @sync-cmd/web build

FROM base AS runtime
ENV NODE_ENV=production PORT=8080 DATA_DIR=/data
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/packages/protocol/node_modules ./packages/protocol/node_modules
COPY --from=deps /app/packages/publish/node_modules ./packages/publish/node_modules
COPY --from=deps /app/packages/server/node_modules ./packages/server/node_modules
COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/protocol ./packages/protocol
COPY packages/publish ./packages/publish
COPY packages/server ./packages/server
COPY --from=build /app/packages/server/public/panel/app.js ./packages/server/public/panel/app.js
COPY --from=build /app/packages/server/public/panel/app.css ./packages/server/public/panel/app.css
RUN mkdir -p /data && chown -R node:node /data /app
USER node
EXPOSE 8080
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node_modules/.bin/tsx", "packages/server/src/index.ts"]

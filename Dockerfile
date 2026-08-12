# Both stages use the Playwright base so native modules (better-sqlite3) are
# compiled against exactly the Node that will run them, and the browsers are
# already present in the runtime layer.
FROM mcr.microsoft.com/playwright:v1.62.1-noble AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate

# Copy manifests first so dependency install caches independently of source.
COPY pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY packages/cli/package.json packages/cli/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
RUN pnpm install --no-frozen-lockfile

COPY . .
RUN pnpm build

FROM mcr.microsoft.com/playwright:v1.62.1-noble
WORKDIR /app
ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=3000 \
    CLI_ENTRY=/app/packages/cli/dist/index.js

COPY --from=build /app /app
RUN mkdir -p /data

VOLUME ["/data"]
EXPOSE 3000
CMD ["node", "packages/server/dist/index.js"]

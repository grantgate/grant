# SPDX-License-Identifier: Apache-2.0
# One image serves the API and the dashboard (D-13, D-30). Build from the repository root:
#   docker build -f deploy/docker/Dockerfile -t grant .

FROM node:26-bookworm-slim AS build
WORKDIR /src
# Node 25+ no longer bundles corepack; keep this in step with packageManager in package.json.
RUN npm install -g pnpm@12.26.0
COPY . .
RUN pnpm install --frozen-lockfile \
    && pnpm turbo run build --filter=@grantgate/server --filter=@grantgate/web \
    && pnpm --filter=@grantgate/server deploy --prod /out/server \
    && cp -r apps/web/dist /out/web

FROM node:26-bookworm-slim
ENV NODE_ENV=production \
    GRANT_PORT=8080 \
    GRANT_DATABASE_URL=file:/data/grant.db \
    GRANT_WEB_ROOT=/app/web
WORKDIR /app
COPY --from=build --chown=node:node /out/server ./server
COPY --from=build --chown=node:node /out/web ./web
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD ["node", "-e", "fetch('http://127.0.0.1:8080/healthz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "server/dist/main.js"]

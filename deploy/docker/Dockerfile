# SPDX-License-Identifier: Apache-2.0
# One image serves the API and the dashboard (D-13, D-30). Build from the repository root:
#   docker build -f deploy/docker/Dockerfile -t grant .
# It runs with a read-only root file system: everything it writes goes to /data.
# The base image is pinned by digest, the same one in both stages; Renovate moves it.

FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS build
WORKDIR /src
# Node 25+ no longer bundles corepack; keep this in step with packageManager in package.json.
RUN npm install -g pnpm@12.26.0
COPY . .
RUN pnpm install --frozen-lockfile \
    && pnpm turbo run build --filter=@grantgate/server --filter=@grantgate/web \
    && pnpm --filter=@grantgate/server deploy --prod /out/server \
    && cp -r apps/web/dist /out/web

FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
LABEL org.opencontainers.image.title="Grant" \
    org.opencontainers.image.description="Self-hosted dashboard that gates, triggers and records releases and deploys on the CI you have." \
    org.opencontainers.image.source="https://github.com/grantgate/grant" \
    org.opencontainers.image.licenses="Apache-2.0"
# SQLite writes large sorts to temporary files, by default under /tmp, which a read-only root does not let it.
ENV NODE_ENV=production \
    GRANT_PORT=8080 \
    GRANT_DATABASE_URL=file:/data/grant.db \
    GRANT_WEB_ROOT=/app/web \
    SQLITE_TMPDIR=/data
# The server is started with node alone: the package managers of the base image are only more to attack. It
# runs as a user of its own, whose number no account of a host is likely to share.
RUN rm -rf /usr/local/lib/node_modules /opt/yarn-* \
    /usr/local/bin/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/yarn /usr/local/bin/yarnpkg \
    && groupadd --gid 10001 grant \
    && useradd --uid 10001 --gid grant --no-log-init --no-create-home --home-dir /nonexistent \
        --shell /usr/sbin/nologin grant \
    && mkdir -p /data && chown grant:grant /data
WORKDIR /app
COPY LICENSE NOTICE ./
# Owned by root, so that the server cannot change its own code.
COPY --from=build /out/server ./server
COPY --from=build /out/web ./web
# By number, so that Kubernetes can see it is not root (runAsNonRoot): the user `grant`.
USER 10001:10001
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.GRANT_PORT}/healthz`).then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "server/dist/main.js"]

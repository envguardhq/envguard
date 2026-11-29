# syntax=docker/dockerfile:1
# envguard-server with the team web – a small image:
#   build:   pnpm install + build core and web + bundle the server into one file (esbuild). The official image is the
#            Enterprise build (ee/server): without a licence it runs as Community. Plain AGPL build: `pnpm --filter @envguardhq/server bundle`.
#   runtime: plain Alpine + its `nodejs` package (same Node 24 LTS as node:24-alpine, but built against the system
#            OpenSSL/ICU with English ICU data only: ~46 MB instead of ~128 MB). No npm, corepack, yarn or node_modules
#            except the one native package (@node-rs/argon2). The vault root key, the server key and Send files live in the /data volume.
ARG NODE_IMAGE=node:24-alpine
ARG ALPINE_IMAGE=alpine:3.24

FROM ${NODE_IMAGE} AS build
WORKDIR /repo
RUN corepack enable
# dependencies first (cached until a manifest or the lockfile changes)
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
COPY packages/cli/package.json packages/cli/
COPY packages/web/package.json packages/web/
COPY packages/server/package.json packages/server/
COPY ee/server/package.json ee/server/
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile
COPY tsconfig.base.json LICENSE ./
COPY scripts/third-party-licenses.mjs scripts/
COPY packages packages
COPY ee ee
RUN pnpm --filter @envguardhq/core build \
 && pnpm --filter @envguardhq/web build \
 && pnpm --filter @envguardhq/ee-server bundle
# what the runtime needs, nothing else
RUN mkdir -p /out/node_modules /out/migrations \
 && cp ee/server/bundle/server.mjs /out/ \
 && cp LICENSE /out/LICENSE && cp ee/LICENSE /out/LICENSE.ee \
 && cp packages/cli/dist/web/THIRD_PARTY_LICENSES.txt /out/THIRD_PARTY_LICENSES.txt \
 && cp packages/server/migrations/*.sql /out/migrations/ \
 && cp -r packages/cli/dist/web /out/web \
 && for d in node_modules/.pnpm/@node-rs+argon2*/node_modules/@node-rs; do cp -rL "$d" /out/node_modules/; done

FROM ${ALPINE_IMAGE}
# nodejs~24: stay on the Node 24 LTS line of this Alpine release
RUN apk add --no-cache 'nodejs~24' \
 && addgroup -S -g 1000 node && adduser -S -D -H -u 1000 -G node node \
 && mkdir -p /data && chown node:node /data && chmod 700 /data
COPY --from=build /out /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    ENVGUARD_DATA_DIR=/data \
    ENVGUARD_WEB_DIR=/app/web \
    ENVGUARD_MIGRATIONS_DIR=/app/migrations
USER node
WORKDIR /app
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 CMD wget -q -O /dev/null http://127.0.0.1:8080/ || exit 1
ENTRYPOINT ["node", "/app/server.mjs"]
CMD ["serve"]

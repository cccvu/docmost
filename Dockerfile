# CCC (wiki-v2 #967, UPSTREAM_MODIFICATIONS.md): one Debian 13 base for every stage, so the prod install's native
# modules match the runtime libc. The runtime stage starts fresh from that base (no pnpm), upgrades its packages and
# deletes npm, npx, corepack and yarn; code is root-owned and only the boot-rewritten client dist and storage are node's.
FROM node:22-trixie-slim AS base
LABEL org.opencontainers.image.source="https://github.com/docmost/docmost"

RUN npm install -g pnpm@10.4.0

FROM base AS builder

WORKDIR /app

COPY . .

RUN pnpm install --frozen-lockfile
RUN pnpm build

FROM base AS deps

WORKDIR /app

# Copy apps
COPY --from=builder /app/apps/server/dist /app/apps/server/dist
COPY --from=builder /app/apps/client/dist /app/apps/client/dist
COPY --from=builder /app/apps/server/package.json /app/apps/server/package.json

# Copy packages
COPY --from=builder /app/packages/editor-ext/dist /app/packages/editor-ext/dist
COPY --from=builder /app/packages/editor-ext/package.json /app/packages/editor-ext/package.json
COPY --from=builder /app/packages/base-formula/dist /app/packages/base-formula/dist
COPY --from=builder /app/packages/base-formula/package.json /app/packages/base-formula/package.json

# Copy root package files
COPY --from=builder /app/package.json /app/package.json
COPY --from=builder /app/pnpm*.yaml /app/
COPY --from=builder /app/.npmrc /app/.npmrc

# Copy patches
COPY --from=builder /app/patches /app/patches

RUN pnpm install --frozen-lockfile --prod

FROM node:22-trixie-slim AS installer
LABEL org.opencontainers.image.source="https://github.com/docmost/docmost"

# CCC (wiki-v2 #1117, UPSTREAM_MODIFICATIONS.md): --error-on=any fails the build when an index fetch fails, instead of
# skipping the package upgrades.
RUN apt-get update --error-on=any \
  && apt-get upgrade -y \
  && apt-get install -y --no-install-recommends bash tini \
  && rm -rf /var/lib/apt/lists/*

RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v*

RUN for b in npm npx corepack yarn yarnpkg pnpm; do if command -v "$b"; then echo "$b is still in the runtime image" >&2; exit 1; fi; done

COPY --from=deps /app /app

RUN chown -R node:node /app/apps/client/dist \
  && mkdir -p /app/data/storage \
  && chown node:node /app/data/storage

# CCC (wiki-v2 #1004, UPSTREAM_MODIFICATIONS.md): no setuid entry point into util-linux's mount code (Debian: no-dsa).
# Purge `mount`, strip every setuid/setgid bit and assert each at build; bsdutils' `script` and coreutils' `cat` stay for
# ECS Exec session logging (#563). It runs after the last apt-get install and before USER node.
# No perl interpreter either: perl-base is purged because nothing in the runtime runs perl (wiki-v2 #1691).
RUN dpkg --purge mount && dpkg --purge --force-remove-essential perl-base && dpkg --audit \
  && find / -xdev -perm /6000 -type f -exec chmod a-s {} + \
  && left="$(find / -xdev -perm /6000 -type f)" && test -z "$left" \
  && ! command -v mount && ! command -v umount && ! command -v perl \
  && command -v script && command -v cat && getent passwd node \
  && echo "#1004 runtime: mount and perl-base purged; setuid/setgid files: none"

USER node

VOLUME ["/app/data/storage"]

# CCC (wiki-v2 #810, UPSTREAM_MODIFICATIONS.md): upstream a5ecd0e5's runtime lines, backported, so node is not behind
# pnpm (which never forwards SIGTERM: node was SIGKILLed and the collab drain never ran); tini as PID 1 forwards the
# signal and reaps, since node as PID 1 ignores the SIGTERM Nest re-raises after its shutdown hooks.
WORKDIR /app/apps/server

ENV NODE_ENV=production

EXPOSE 3000

ENTRYPOINT ["/usr/bin/tini", "--"]

CMD ["node", "dist/main"]

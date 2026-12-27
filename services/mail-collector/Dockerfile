# syntax=docker/dockerfile:1
# The directive above has to be the first line -- a comment before it makes
# it an ordinary comment. It pins the stable frontend, which is what
# guarantees `RUN --mount=type=secret` below rather than leaving it to
# whichever frontend the local daemon happens to bundle.
#
# Built from the repository root, not this directory, because the collector
# depends on the shared dead-man's switch through a relative `link:` dependency
# and the build context must contain both packages:
#   docker build -f services/mail-collector/Dockerfile --secret id=node_auth_token,env=NODE_AUTH_TOKEN .
# Dockerfile.dockerignore beside this file narrows that context to the two
# packages.

# Alpine: the collector has no native dependency, so musl is no obstacle, and
# the Alpine image carries far fewer packages than the Debian one, which keeps
# the scan free of unfixed libc, util-linux and gcc rows.
FROM node:26.15.1-alpine3.24@sha256:dd6f241b9c59c6b93629e3b597f4581a834bce342b9834a68cd6cb264abe113f

# Alpine 3.24, pinned by digest. The base has not been rebuilt against the
# current package fixes: zlib 1.3.2 carries a Critical advisory fixed in 1.4,
# libcrypto3 and libssl3 carry high advisories fixed in 3.5.9-r1, and busybox,
# busybox-binsh and ssl_client 1.37.0-r31 carry high CVE-2026-140044, fixed in
# 1.37.0-r32. Remove this line once the pinned base carries the fixed packages.
RUN apk upgrade --no-cache zlib libcrypto3 libssl3 busybox busybox-binsh ssl_client

# pnpm is installed at the version the package.json files pin, and the RUN
# that prunes dev dependencies removes it again with its store. npm is removed
# here: the image only runs node, and npm's bundled packages carry fixable
# advisories. Node 26 ships without corepack.
RUN npm install --global pnpm@11.28.11 \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

# Both packages keep their repository-relative layout, so the lockfile's
# `../../deadmans-switch` link resolves inside the image exactly as it does in
# a checkout.
WORKDIR /app/deadmans-switch
COPY deadmans-switch/.npmrc deadmans-switch/package.json deadmans-switch/pnpm-lock.yaml ./

# `@branchleft/tsconfig` is a build-time dependency hosted on GitHub Packages,
# which rejects anonymous reads even for a public package. The token arrives
# as a BuildKit secret and is written to a userconfig that lives and dies
# inside this one RUN, so it never becomes part of a layer and is not
# reachable from the built image. `pnpm install` fails closed if the secret is
# absent, rather than falling back to an anonymous request.
RUN --mount=type=secret,id=node_auth_token \
    sh -eu -c 'printf "//npm.pkg.github.com/:_authToken=%s\n" "$(cat /run/secrets/node_auth_token)" > /tmp/npmrc; \
      NPM_CONFIG_USERCONFIG=/tmp/npmrc pnpm install --frozen-lockfile; \
      rm -f /tmp/npmrc'

COPY deadmans-switch/tsconfig.json deadmans-switch/tsconfig.build.json ./
COPY deadmans-switch/src ./src
RUN pnpm run build

WORKDIR /app/services/mail-collector
COPY services/mail-collector/.npmrc services/mail-collector/package.json services/mail-collector/pnpm-lock.yaml services/mail-collector/pnpm-workspace.yaml ./
RUN --mount=type=secret,id=node_auth_token \
    sh -eu -c 'printf "//npm.pkg.github.com/:_authToken=%s\n" "$(cat /run/secrets/node_auth_token)" > /tmp/npmrc; \
      NPM_CONFIG_USERCONFIG=/tmp/npmrc pnpm install --frozen-lockfile; \
      rm -f /tmp/npmrc'

COPY services/mail-collector/tsconfig.json services/mail-collector/tsconfig.build.json ./
COPY services/mail-collector/src ./src
RUN pnpm run build

# Dev dependencies (typescript, vitest, smtp-server test helpers, etc.) are
# only needed for the build and test steps -- pruning them keeps the test
# toolchain out of the image that actually ships. The shared package ships
# only its compiled dist/, the same as render-core in demo-gate.
# The pnpm store is deleted in the same RUN: it holds every platform's binaries
# of each package, which the image never runs and would otherwise ship. pnpm
# itself is removed too: the container runs `node` only, and the global pnpm
# bundles tar 7.5.22 (GHSA-25mm-r35j-6hgm and others, fixed in tar 8.0.0).
RUN pnpm prune --prod && rm -rf src \
    && cd /app/deadmans-switch && pnpm prune --prod && rm -rf src \
    && store="$(pnpm store path)" && rm -rf "$store" \
    && rm -rf /usr/local/lib/node_modules/pnpm /usr/local/bin/pnpm /usr/local/bin/pnpx

USER 1000

# The collector's own healthz/metrics surface -- never the drain port of any
# host it reaches into, and never published to a wider network than ops1's
# own monitoring reach.
EXPOSE 8080

# /healthz is unauthenticated and answers once the server is listening (CON-14).
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "dist/server.js"]

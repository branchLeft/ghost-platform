# syntax=docker/dockerfile:1
# The directive above has to be the first line -- a comment before it makes
# it an ordinary comment. It pins the stable frontend, which is what
# guarantees `RUN --mount=type=secret` below rather than leaving it to
# whichever frontend the local daemon happens to bundle.

# Alpine (musl, busybox sh, apk) is chosen because its base scans with no
# unfixable findings, where bookworm-slim carries many without a published
# fix. Nothing here needs glibc: the dependencies are pure JavaScript, and
# every shell step below is POSIX sh.
# Pinned by digest as well as tag: the digest is the multi-architecture index of
# node:26.15.1-alpine3.24, read from the registry manifest list with
# `docker buildx imagetools inspect`, so a re-pointed tag cannot change what
# ships. Re-read it when the tag is bumped.
FROM node:26.15.1-alpine3.24@sha256:dd6f241b9c59c6b93629e3b597f4581a834bce342b9834a68cd6cb264abe113f

# zlib, libcrypto3 and libssl3 carry findings whose fixed releases are newer
# than the base's packages, so they are upgraded explicitly. Node 26.15.0 has a
# critical finding fixed in 26.15.1, which the tag bump above takes.
# busybox, busybox-binsh and ssl_client 1.37.0-r31 carry high CVE-2026-140044,
# fixed in 1.37.0-r32 (the image scan blocks the push on it).
RUN apk upgrade --no-cache zlib libcrypto3 libssl3 busybox busybox-binsh ssl_client

# Node 26 ships without corepack, so pnpm is installed at the version the
# package.json pins.
RUN npm install --global pnpm@11.17.0

WORKDIR /app

# pnpm-workspace.yaml carries the overrides the lockfile was resolved with;
# pnpm refuses a frozen install when they are missing.
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./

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

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm run build

# Dev dependencies (typescript, vitest, etc.) are only needed for the build
# step above -- pruning them keeps @types/*, tsc and the test toolchain out
# of the image that actually ships.
RUN pnpm prune --prod

# npm is only needed to install pnpm, and pnpm only to install, build and
# prune. The service runs `node` alone, so both package managers, their
# bundled packages (pnpm carries its own copies of tar and undici) and their
# caches are removed rather than shipped unused.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /root/.npm \
    /usr/local/lib/node_modules/pnpm /usr/local/bin/pnpm /usr/local/bin/pnpx /usr/local/bin/pn /usr/local/bin/pnx \
    /root/.local/share/pnpm /root/.cache

# A numeric uid, as CON-4 requires; uid 1000 is the `node` user of the base.
# The demo host's `docker run` overrides this with its own --user, so the
# image's default never reaches a host.
USER 1000:1000

# CON-14. The sidecar's own /healthz (200 only when the drain flag is clear and
# Ghost answers). On a demo host SOCKET_PATH is set and the service listens
# only on that unix socket, so the probe reads the socket; otherwise it reads
# PORT on loopback.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "const h=require('node:http');const s=process.env.SOCKET_PATH;const o=s?{socketPath:s,path:'/healthz'}:{host:'127.0.0.1',port:Number(process.env.PORT)||8080,path:'/healthz'};const r=h.get(o,(res)=>{process.exit(res.statusCode===200?0:1)});r.setTimeout(3000,()=>{r.destroy();process.exit(1)});r.on('error',()=>process.exit(1))"]

# This is the slot's health port, reached over the loopback address the
# sidecar shares with Ghost via the Ghost container's network namespace --
# never published on its own, because the slot that starts this container
# is the one that owns the port mapping (see the drain-flag design doc).
EXPOSE 8080

CMD ["node", "dist/server.js"]

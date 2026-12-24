# syntax=docker/dockerfile:1
# Built from the repository root, not this directory, because the service
# depends on services/request-guard through a relative `link:` dependency and
# the build context must contain both:
#   docker build -f services/demo-gate/Dockerfile --secret id=node_auth_token,env=NODE_AUTH_TOKEN .
# Dockerfile.dockerignore beside this file narrows that context to the two
# packages. render-core is not in the context: the gate installs the version
# its package.json pins from GitHub Packages.
#
# Alpine (musl), not Debian, on the same base as portal/Dockerfile: its image
# scan found the Debian base carried findings with no published fix, and every
# runtime dependency here is pure JavaScript, so nothing needs a glibc build.
#
# Pinned by digest: the multi-architecture index of node:26.15.1-alpine3.24, read
# from the registry. A re-pointed tag cannot change what ships.
FROM node:26.15.1-alpine3.24@sha256:dd6f241b9c59c6b93629e3b597f4581a834bce342b9834a68cd6cb264abe113f

# zlib 1.3.2 in this base has CVE-2026-4738 (critical), fixed in zlib 1.4-r0.
# libcrypto3 and libssl3 3.5.9-r0 carry high CVEs fixed in 3.5.9-r1.
# node 26.15.0 carried a critical CVE fixed in 26.15.1, so the base moved to 26.15.1.
# busybox, busybox-binsh and ssl_client 1.37.0-r31 carry high CVE-2026-140044,
# fixed in 1.37.0-r32 (the image scan blocks the push on it).
# Remove this line once the pinned base carries the fixed packages.
RUN apk upgrade --no-cache zlib libcrypto3 libssl3 busybox busybox-binsh ssl_client

WORKDIR /app

# Both packages keep their repository-relative layout, so each lockfile's
# `link:` paths resolve inside the image exactly as they do in a checkout.
COPY services/request-guard/ services/request-guard/
COPY services/demo-gate/ services/demo-gate/

# Node 26 ships without corepack, so pnpm is installed at the version the
# demo gate's package.json pins. Everything that only the build needs is
# removed in the same RUN, because a later layer's delete would leave it in an
# earlier one: npm, pnpm itself (the image runs `node` and nothing else), the
# pnpm store (it holds every platform's binaries of each package), and the
# token userconfig.
#
# `@branchleft/tsconfig` and `@branchleft/ghost-platform-render-core` are
# dependencies hosted on GitHub Packages, which rejects anonymous reads. The
# token arrives as a BuildKit secret and is written to a userconfig that lives
# and dies inside this one RUN, so it never becomes part of a layer. `pnpm install` fails closed if the secret
# is absent.
# The order matters: each package imports its siblings' built output.
RUN --mount=type=secret,id=node_auth_token \
    sh -eu -c 'npm install --global pnpm@11.17.0; \
      printf "//npm.pkg.github.com/:_authToken=%s\n" "$(cat /run/secrets/node_auth_token)" > /tmp/npmrc; \
      export NPM_CONFIG_USERCONFIG=/tmp/npmrc; \
      for dir in services/request-guard services/demo-gate; do \
        (cd "/app/$dir" && pnpm install --frozen-lockfile && pnpm run build); \
      done; \
      for dir in services/request-guard services/demo-gate; do \
        (cd "/app/$dir" && pnpm prune --prod); \
      done; \
      rm -rf /app/services/request-guard/src /app/services/request-guard/node_modules \
        /app/services/demo-gate/src; \
      rm -f /tmp/npmrc; \
      store="$(pnpm store path)"; \
      rm -rf "$store"; \
      rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx; \
      rm -rf /usr/local/lib/node_modules/pnpm /usr/local/bin/pnpm /usr/local/bin/pnpx \
        /usr/local/bin/pn /usr/local/bin/pnx'

WORKDIR /app/services/demo-gate

# The node image's `node` user is uid 1000. Numeric, so CON-4 can read it.
USER 1000:1000

# In front of a demo host's slots the gate listens where only the edge can
# reach it; the address is set by whoever runs the container.
ENV LISTEN_HOST=0.0.0.0
EXPOSE 8080

# CON-14: the gate has no health route, so the check is that its own port
# accepts a TCP connection on loopback.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "const s=require('node:net').connect(Number(process.env.PORT||8080),'127.0.0.1');s.setTimeout(3000,()=>process.exit(1));s.on('connect',()=>process.exit(0));s.on('error',()=>process.exit(1))"]

CMD ["node", "dist/server.js"]

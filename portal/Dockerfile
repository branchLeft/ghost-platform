# syntax=docker/dockerfile:1
# The directive above has to be the first line; see services/mail-collector/Dockerfile.
#
# One image for the tenant portal and the owner console: two entry points of
# one package, chosen by the container's command (`node dist/tenant/main.js` or
# `node dist/console/main.js`). They stay two applications at run time: each
# container gets its own port, hostname, sign-in client and database login.
#
# A third entry point, `node dist/lifecycle/main.js`, is the demo lifecycle
# worker: one pass per run, started by a timer on the control plane's host. The
# same image also carries the broker package's own built output, so the mail sink
# reader runs from it too: `node /app/services/broker/dist/testMailSinkMain.js`.
#
# The build context is the repository root, because the applications depend on
# five sibling packages by `link:` path (portal/data, services/identity,
# services/request-guard, services/provisioning-controller and services/broker)
# and pnpm links them rather than copying. The final layout therefore keeps all
# six at their repository paths, built, with development dependencies pruned. From the
# provisioning controller the portal takes only its generated provisioning-API
# client (`ghost-platform-provisioning-controller/provisioning-api`); the
# in-memory mock beside it is not part of the image (Dockerfile.dockerignore).
#
# Alpine (musl), not Debian: the image scan of 2026-11-10 (grype 0.115.0) found
# the Debian base carried 53 blocking findings with no published fix, and the
# Alpine base carries none. Every runtime dependency is pure JavaScript, so
# nothing here needs a glibc build.
#
# Pinned by digest: the multi-architecture index of node:26.15.1-alpine3.24, read from
# the registry. A re-pointed tag cannot change what ships. Node 26.15.0 carries
# CVE-2026-143945 (critical), fixed in 26.15.1; the
# Alpine 3.24 line is the one that publishes the OpenSSL fix for libcrypto3 and
# libssl3 (Alpine 3.23 offers only 3.5.9-r0).
FROM node:26.15.1-alpine3.24@sha256:dd6f241b9c59c6b93629e3b597f4581a834bce342b9834a68cd6cb264abe113f

# zlib 1.3.2 in this base has CVE-2026-4738 (critical), fixed in zlib 1.4-r0.
# libcrypto3 and libssl3 at 3.5.9-r0 carry four high CVEs fixed in 3.5.9-r1.
# busybox, busybox-binsh and ssl_client 1.37.0-r31 carry high CVE-2026-140044,
# fixed in 1.37.0-r32 (the image scan blocks the push on it).
# The pinned base has not been rebuilt against these fixes, so the packages are
# upgraded here. Remove this line once the pinned base carries the fixed packages.
RUN apk upgrade --no-cache zlib libcrypto3 libssl3 busybox busybox-binsh ssl_client

# ssh-keygen signs each promotion approval (workspace#5359). The base has no
# ssh-keygen; openssh-keygen is the smallest Alpine package that has it. Pinned
# exactly, as zlib is in services/demo-edge/Dockerfile: 10.3_p1-r2 is the Alpine
# 3.24 release, read from the pinned base with `apk policy openssh-keygen`.
RUN apk add --no-cache openssh-keygen=10.3_p1-r2

WORKDIR /app

COPY portal/data/ portal/data/
COPY services/identity/ services/identity/
COPY services/request-guard/ services/request-guard/
COPY services/provisioning-controller/ services/provisioning-controller/
COPY services/broker/ services/broker/
COPY portal/apps/ portal/apps/

# Node 26 ships without corepack, so pnpm is installed at the version the
# package.json files pin. npm is used only for this install and is then removed
# in the same RUN: the base's bundled npm carries undici and brace-expansion
# versions with published fixes, and the image runs nothing that needs npm.
#
# `@branchleft/tsconfig` is a build-time dependency hosted on GitHub Packages,
# which rejects anonymous reads. The token arrives as a BuildKit secret and is
# written to a userconfig that lives and dies inside this one RUN, so it never
# becomes part of a layer. `pnpm install` fails closed if the secret is absent.
# The order matters: each application imports its siblings' built output.
# The pnpm store is deleted in the same RUN: it holds every platform's binaries
# of each package, which the image never runs and would otherwise ship. pnpm
# itself is removed too: the container runs `node` only, and the global pnpm
# bundles tar 7.5.22 (GHSA-25mm-r35j-6hgm and others, fixed in tar 8.0.0).
RUN --mount=type=secret,id=node_auth_token \
    sh -eu -c 'npm install --global pnpm@11.28.11; \
      printf "//npm.pkg.github.com/:_authToken=%s\n" "$(cat /run/secrets/node_auth_token)" > /tmp/npmrc; \
      export NPM_CONFIG_USERCONFIG=/tmp/npmrc; \
      for dir in portal/data services/identity services/request-guard services/provisioning-controller services/broker portal/apps; do \
        (cd "$dir" && pnpm install --frozen-lockfile && pnpm run build); \
      done; \
      for dir in portal/apps portal/data services/identity services/request-guard services/provisioning-controller services/broker; do \
        (cd "$dir" && pnpm prune --prod); \
      done; \
      rm -f /tmp/npmrc; \
      store="$(pnpm store path)"; \
      rm -rf "$store"; \
      rm -rf /usr/local/lib/node_modules/pnpm /usr/local/bin/pnpm /usr/local/bin/pnpx; \
      rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx'

WORKDIR /app/portal/apps

# The semantic version from portal/apps/package.json, passed in by the image build; the portal shows it as "Version v<semver>" in each signed-in page's footer.
ARG PORTAL_VERSION=
ENV PORTAL_VERSION=$PORTAL_VERSION

# A numeric uid, as CON-4 requires; uid 1000 is the `node` user of the base.
USER 1000

# The shell's /healthz, on the port the container sets (both entry points serve
# it). The same probe as the other images; a compose file may override it.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

# Each container sets its own PORT; the image publishes nothing itself.
CMD ["node", "dist/tenant/main.js"]

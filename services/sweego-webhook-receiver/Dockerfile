# syntax=docker/dockerfile:1
# The directive above has to be the first line -- a comment before it makes
# it an ordinary comment. It pins the stable frontend, which is what
# guarantees `RUN --mount=type=secret` below rather than leaving it to
# whichever frontend the local daemon happens to bundle.
#
# Built from this directory:
#   docker build --secret id=node_auth_token,env=NODE_AUTH_TOKEN .
#
# Run it as a non-root user on a read-only root filesystem with no
# capabilities and a single writable volume for WEBHOOK_STATE_DIR, for example:
#   docker run --read-only --cap-drop ALL --security-opt no-new-privileges \
#     --user node -v STATE_VOLUME:/state ...
# The service dials nothing: it has no outbound dependency to allow.

# Alpine: the service has no native dependency, so musl is no obstacle, and
# the Alpine image carries far fewer packages than the Debian one, which keeps
# the scan free of unfixed libc, util-linux and gcc rows.
FROM node:26.15.1-alpine3.24@sha256:dd6f241b9c59c6b93629e3b597f4581a834bce342b9834a68cd6cb264abe113f

# Alpine 3.24, pinned by digest. The base has not been rebuilt against the
# current package fixes: zlib 1.3.2 carries a Critical advisory fixed in 1.4,
# libcrypto3 and libssl3 carry high advisories fixed in 3.5.9-r1, and busybox,
# busybox-binsh and ssl_client 1.37.0-r31 carry high CVE-2026-140044, fixed in
# 1.37.0-r32. Remove this line once the pinned base carries the fixed packages.
RUN apk upgrade --no-cache zlib libcrypto3 libssl3 busybox busybox-binsh ssl_client

# pnpm is installed at the version package.json pins, then npm is removed: the
# image only runs node, and npm's bundled packages carry fixable advisories.
# Node 26 ships without corepack.
RUN npm install --global pnpm@11.28.11 \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

WORKDIR /app
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./

# `@branchleft/tsconfig` is a build-time dependency hosted on GitHub Packages,
# which rejects anonymous reads even for a public package. The token arrives
# as a BuildKit secret and is written to a userconfig that lives and dies
# inside this one RUN, so it never becomes part of a layer and is not
# reachable from the built image. `pnpm install` fails closed if the secret is
# absent, rather than falling back to an anonymous request.
#
# --ignore-scripts: no install script is needed to build or run this image.
RUN --mount=type=secret,id=node_auth_token \
    sh -eu -c 'printf "//npm.pkg.github.com/:_authToken=%s\n" "$(cat /run/secrets/node_auth_token)" > /tmp/npmrc; \
      NPM_CONFIG_USERCONFIG=/tmp/npmrc pnpm install --frozen-lockfile --ignore-scripts; \
      rm -f /tmp/npmrc'

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm run build

# Dev dependencies are only needed for the build above; the service itself
# imports Node's built-ins alone, so the shipped image carries no packages.
RUN pnpm prune --prod && rm -rf src

# The state directory is the one path the non-root process writes to. The image
# creates it owned by the runtime user, so a fresh named volume mounted here
# inherits that ownership rather than root's.
RUN mkdir -p /state && chown node:node /state

# Numeric, so the user is checkable without reading the image's /etc/passwd:
# 1000 is the base image's node user, which owns /state above.
USER 1000:1000

# The webhook listener and the drain listener. Both bind to the addresses in
# WEBHOOK_HOST and WEBHOOK_DRAIN_HOST, which the operator sets to private
# addresses; neither is meant to be published on a wider network than that.
EXPOSE 8080 8081

# One authenticated read of the drain listener's /stats, using the same host,
# port and token file the service was started with: it fails if the process
# is not serving, or cannot read its queue to answer. The shell form is
# deliberate, so the runtime environment is expanded when the check runs.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD wget -q -O /dev/null --header "Authorization: Bearer $(cat "$WEBHOOK_DRAIN_TOKEN_FILE")" "http://$WEBHOOK_DRAIN_HOST:$WEBHOOK_DRAIN_PORT/stats"

CMD ["node", "dist/server.js"]

# syntax=docker/dockerfile:1
# Built from the repository root so the invocation matches the other services':
#   docker build -f services/odask/Dockerfile --secret id=node_auth_token,env=NODE_AUTH_TOKEN .
# Dockerfile.dockerignore beside this file narrows that context to the service
# alone. render-core is not in the context: the service installs the version
# its package.json pins from GitHub Packages.

# Alpine (musl), not Debian: the Debian trixie base carried about 74 high findings
# with no fix in its packages, and Alpine's carry none once upgraded (issue #4267).
FROM node:26-alpine@sha256:0b8e30cad39525bc7475b098af04fae90f37a981945a51bc129288087ec9129f

# Take the release's security fixes for the base packages (openssl, zlib). The
# fixes land in every build.
RUN apk upgrade --no-cache

# Node 26 ships without corepack, so pnpm is installed at the version the
# package.json files pin.
RUN npm install --global pnpm@11.17.0

# `@branchleft/tsconfig` and `@branchleft/ghost-platform-render-core` are
# dependencies on GitHub Packages. The token arrives as a BuildKit secret
# written to a userconfig that lives and dies inside one RUN, so it never
# enters a layer. `pnpm install` fails closed if the secret is absent.
WORKDIR /app/services/odask
# pnpm-workspace.yaml carries the overrides the lockfile was resolved with;
# without it the frozen install refuses the lockfile.
COPY services/odask/.npmrc services/odask/package.json services/odask/pnpm-lock.yaml services/odask/pnpm-workspace.yaml ./
RUN --mount=type=secret,id=node_auth_token \
    sh -eu -c 'printf "//npm.pkg.github.com/:_authToken=%s\n" "$(cat /run/secrets/node_auth_token)" > /tmp/npmrc; \
      NPM_CONFIG_USERCONFIG=/tmp/npmrc pnpm install --frozen-lockfile; \
      rm -f /tmp/npmrc'
COPY services/odask/tsconfig.json services/odask/tsconfig.build.json ./
COPY services/odask/src ./src
RUN pnpm run build

# The runtime needs the compiled output and the production dependencies:
# no sources, no toolchain.
RUN pnpm prune --prod && rm -rf src

# Runtime hardening: the container runs `node dist/server.js` and nothing
# else. The package managers this build installed or the Node image carries
# (npm, pnpm, yarn, corepack) ship their own bundled dependency trees, which
# the image scan reads as runtime findings (tar, undici). Nothing in the
# running container calls them, so they go after the last pnpm call.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/pnpm /usr/local/lib/node_modules/corepack /opt/yarn* \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/pnpm /usr/local/bin/pnpx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg \
    && if command -v pnpm >/dev/null 2>&1 || [ -e /usr/local/lib/node_modules/npm ]; then echo "ERROR: a package manager survived the runtime hardening step" >&2; exit 1; fi

USER 1000

# Reachable only from its own edge (LLD-5 E2) -- the bind address is the
# one thing this image never sets a default for (see src/config.ts):
# whoever runs the container must set BIND_HOST explicitly, and the process
# refuses to start without it.
EXPOSE 9000

# Liveness: GET /healthz on the bind address the operator set (BIND_HOST, a
# specific address, never a wildcard -- src/config.ts refuses one). Uses node,
# which the image has; the base has no curl.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "const h=process.env.BIND_HOST;const p=process.env.PORT||'9000';fetch('http://'+(h.includes(':')?'['+h+']':h)+':'+p+'/healthz').then(r=>process.exit(r.status===200?0:1),()=>process.exit(1))"]

CMD ["node", "dist/server.js"]

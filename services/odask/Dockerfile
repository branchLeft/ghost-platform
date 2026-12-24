# syntax=docker/dockerfile:1
# Built from the repository root so the invocation matches the other services':
#   docker build -f services/odask/Dockerfile --secret id=node_auth_token,env=NODE_AUTH_TOKEN .
# Dockerfile.dockerignore beside this file narrows that context to the service
# alone. render-core is not in the context: the service installs the version
# its package.json pins from GitHub Packages.

# Alpine (musl), not Debian: the Debian trixie base carried about 74 high findings
# with no fix in its packages, and Alpine's carry none once upgraded (issue #4267).
# Two stages: `build` holds the toolchain and the dev dependencies; `runtime` is
# the image that ships and receives only the compiled output and the production
# dependencies copied out of `build`, so pnpm's install layers never reach it.
FROM node:26.15.1-alpine3.24@sha256:dd6f241b9c59c6b93629e3b597f4581a834bce342b9834a68cd6cb264abe113f AS build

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

FROM node:26.15.1-alpine3.24@sha256:dd6f241b9c59c6b93629e3b597f4581a834bce342b9834a68cd6cb264abe113f AS runtime

# Take the release's security fixes for the base packages (openssl, zlib). The
# fixes land in every build.
RUN apk upgrade --no-cache

# The base image itself carries npm, npx, corepack and yarn. Nothing in the
# running container calls them, and the image scan reads their bundled
# dependency trees (tar, undici) as runtime findings, so they go here. The
# final check fails the build if any of them, or any of their paths, survives.
RUN for bin in npm npx pnpm pnpx corepack yarn yarnpkg; do rm -f "/usr/local/bin/$bin"; done \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/pnpm /usr/local/lib/node_modules/corepack /opt/yarn* \
    && for bin in npm npx pnpm pnpx corepack yarn yarnpkg; do \
         if command -v "$bin" >/dev/null 2>&1; then echo "ERROR: $bin survived the runtime hardening step" >&2; exit 1; fi; \
       done \
    && if ls -d /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/pnpm /usr/local/lib/node_modules/corepack /opt/yarn* >/dev/null 2>&1; then \
         echo "ERROR: a package manager path survived the runtime hardening step" >&2; exit 1; \
       fi

WORKDIR /app/services/odask
COPY --from=build /app/services/odask/package.json ./
COPY --from=build /app/services/odask/node_modules ./node_modules
COPY --from=build /app/services/odask/dist ./dist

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

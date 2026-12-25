# syntax=docker/dockerfile:1
# Pinned to the same stable base as services/mailgun-shim. The directive above has to stay the first line.

FROM node:26.15.1-alpine3.24@sha256:dd6f241b9c59c6b93629e3b597f4581a834bce342b9834a68cd6cb264abe113f

# Same zlib and busybox upgrade as services/mailgun-shim; the image installs nothing after this layer.
RUN apk upgrade --no-cache zlib busybox busybox-binsh \
 && apk del --no-cache apk-tools libapk ssl_client libssl3 libcrypto3

RUN npm install --global pnpm@11.17.0 \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /root/.npm

WORKDIR /app

COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./

# The @branchleft/tsconfig build dependency is on GitHub Packages; the token is a BuildKit secret that never
# reaches a layer. --ignore-scripts: no native module is used here.
RUN --mount=type=secret,id=node_auth_token \
    sh -eu -c 'printf "//npm.pkg.github.com/:_authToken=%s\n" "$(cat /run/secrets/node_auth_token)" > /tmp/npmrc; \
      NPM_CONFIG_USERCONFIG=/tmp/npmrc pnpm install --frozen-lockfile --ignore-scripts; \
      rm -f /tmp/npmrc'

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm run build

RUN pnpm prune --prod \
 && rm -rf /usr/local/lib/node_modules/pnpm /usr/local/bin/pnpm /usr/local/bin/pnpx /root/.local/share/pnpm /root/.cache/pnpm

# Fails the build if a module the service imports was pruned away.
RUN node --input-type=module -e "await import('/app/dist/classify.js'); await import('/app/dist/smtp.js'); await import('/app/dist/mailgun.js')"

# 1000 is the base's `node` user.
USER 1000
EXPOSE 25 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.HEALTH_PORT || 8080) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
CMD ["node", "dist/server.js"]

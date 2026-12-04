# syntax=docker/dockerfile:1
# Proof-only image: a real authenticated SMTP listener standing in for mx1.
# Both dependencies are public npm packages -- no GitHub Packages secret
# needed here, unlike the collector's and the shim's own Dockerfiles.
FROM node:26.5.0-bookworm-slim@sha256:2d49d876e96237d76de412761cf05dbfe5aee325cc4406a4d41d5824c5bb8beb
# Node 26 ships without corepack, so pnpm is installed here.
RUN npm install --global pnpm@11.17.0
WORKDIR /app
COPY package.json ./
RUN pnpm install --prod
COPY sink.mjs deliveries.mjs ./
USER 1000
EXPOSE 2525
# The sink listens on 2525 and nothing else; a TCP connect is its liveness (CON-14).
HEALTHCHECK --interval=5s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "-e", "require('node:net').connect(2525, '127.0.0.1').on('connect', () => process.exit(0)).on('error', () => process.exit(1))"]
CMD ["node", "sink.mjs"]

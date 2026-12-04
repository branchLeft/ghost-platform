# Adds the upstream licence to an upstream image, built from the pinned source
# by the image workflow. The upstream Dockerfiles do not copy their licence into
# the image, so this overlay does, and keeps the upstream entrypoint, command,
# port and user unchanged.
#
# It also lifts the image's OS packages to their fixed releases, and removes npm.
# The service runs `node dist/app.js` and never calls npm, and the npm that the
# node image bundles carries high findings with no fix on the npm line: npm 12.2.3,
# the latest release, still pins tar ^7.5.22, and the scan blocks on tar 7.5.22
# (fixed in 8.0.0). Removing npm, as services/storage-gateway does, clears those
# findings with nothing needed at runtime. Both are in this overlay, not the
# upstream Dockerfile, so the pin stays one commit. The upstream images set no
# USER, so these steps run as the user the upstream image already runs as. The
# removal runs only where npm is.
ARG UPSTREAM_IMAGE
FROM ${UPSTREAM_IMAGE}

RUN apk upgrade --no-cache \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /root/.npm

COPY LICENSE /licenses/LICENSE

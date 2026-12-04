# Adds the upstream licence to an upstream image, built from the pinned source
# by the image workflow. The upstream Dockerfiles do not copy their licence into
# the image, so this overlay does, and keeps the upstream entrypoint, command,
# port and user unchanged.
#
# It also lifts the image's OS packages to their fixed releases, and npm (the
# node image bundles an npm whose undici and brace-expansion carry high findings
# with fixes). Both are in this overlay, not the upstream Dockerfile, so the pin
# stays one commit. The upstream images set no USER, so these steps run as the
# user the upstream image already runs as. The npm step runs only where npm is.
ARG UPSTREAM_IMAGE
FROM ${UPSTREAM_IMAGE}

RUN apk upgrade --no-cache \
    && if command -v npm >/dev/null 2>&1; then \
         npm install --global --ignore-scripts npm@12.2.3; \
       fi

COPY LICENSE /licenses/LICENSE

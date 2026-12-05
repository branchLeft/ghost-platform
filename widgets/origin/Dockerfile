# A proof-of-concept origin: serves the pinned widget bundles (widgets/dist/,
# content-addressed against widgets/pins.json) and reverse-proxies everything
# else to the Ghost container, so both are the same origin to a reader's
# browser. See widgets/README.md for why this exists and why it is not the
# production edge.
#
# Pinned by digest, like the Ghost image itself, so a rebuild is
# reproducible and a base-image swap is a visible, reviewed diff.

# The registry comes from one build argument whose default is the public
# source, so a local build pulls this exact digest with no credential. CI alone
# passes IMAGE_REGISTRY=ghcr.io/branchleft/mirror-private2; the digest, and so the
# bytes, are the same either way.
ARG IMAGE_REGISTRY
FROM ${IMAGE_REGISTRY:-docker.io/library}/caddy:2-alpine@sha256:6aeddd44c3078b0f9a35206472a11420648a79c184603ef95957d0a20044cb2b

COPY widgets/origin/Caddyfile /etc/caddy/Caddyfile
COPY widgets/dist/ /srv/bl-assets/
COPY widgets/proof/signup-embed.html /srv/proof/signup-embed.html

# The image runs as a numeric, non-root user. The listener is :8080, so no
# privileged port is needed, and the base image's file capability for binding
# one is removed: with it left on, the binary cannot start for a process that
# has no capabilities. /data and /config are the base image's volumes, and the
# runtime user owns them so Caddy's saved configuration can be written.
RUN setcap -r /usr/bin/caddy && chown 10001:10001 /data /config
USER 10001:10001

# One request to a vendored bundle through this container's own listener: it
# fails if Caddy is not serving or the bundles did not land.
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
    CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/bl-assets/LICENSE"]

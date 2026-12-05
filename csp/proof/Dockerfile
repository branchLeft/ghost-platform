# The live-proof origin: same base and same vendored bundles as
# widgets/origin/Dockerfile (self-hosted Portal etc., so the strict policy's
# script-src has nothing but our own origin to allow), with this story's
# Caddyfile instead -- the header this story's proof needs, on top of an
# otherwise identical origin.
FROM caddy:2-alpine@sha256:6aeddd44c3078b0f9a35206472a11420648a79c184603ef95957d0a20044cb2b

COPY csp/proof/Caddyfile /etc/caddy/Caddyfile
# Empty by default; csp-regression-gate.sh mounts the real guard over it.
RUN : > /etc/caddy/upload-guard.caddy
COPY widgets/dist/ /srv/bl-assets/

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

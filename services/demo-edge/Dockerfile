# syntax=docker/dockerfile:1
# Caddy 2.11.9 with the Hetzner DNS module compiled in, for the demo edge's
# wildcard certificate (DNS-01). .github/workflows/demo-edge-image.yml builds
# and publishes it; see README.md beside this file.

# Both base images are pinned by digest so a re-pointed tag cannot change
# what is built. Re-read the digests when the Caddy tag is bumped.
# The builder digest is the one the 2.11.9-builder-alpine tag serves with Go
# 1.27.5 (GOLANG_VERSION): the earlier digest carried Go 1.27.3, whose stdlib
# findings GO-2026-7037, 7038, 7051 and 7052 blocked the image scan.
# The --replace flags move Go modules that Caddy 2.11.9 resolves to older
# releases onto their patched versions (GO-2026-6860, GO-2026-6865, and
# GO-2026-7051, GO-2026-7052 for golang.org/x/net v0.64.0). The smallstep
# certificates replace takes v0.31.0, the first release that no longer needs
# go-jose/v3 (GHSA-mgcc-cww5-fp2q, which has no patched v3); v0.30.2, which
# Caddy 2.11.9 requires, pulls go-jose/v3 v3.0.4 into the binary.
FROM caddy:2.11.9-builder-alpine@sha256:9b3b78b3c3217d80a9c3b1ed0bef225f88a08b13b6ab49d2acb9c25236ce2d8b AS builder
RUN xcaddy build v2.11.9 --with github.com/caddy-dns/hetzner/v2@v2.0.1 --replace golang.org/x/net=golang.org/x/net@v0.64.0 --replace github.com/klauspost/compress=github.com/klauspost/compress@v1.20.2 --replace github.com/smallstep/certificates=github.com/smallstep/certificates@v0.31.0 --output /usr/bin/caddy

FROM caddy:2.11.9-alpine@sha256:fc9cbc100585871d18d4e451cca7021785c90a7006087427ae5ceb3e4efe6424
COPY --from=builder /usr/bin/caddy /usr/bin/caddy

# The base's zlib 1.3.2 carries CVE-2026-4738 (Critical). 1.4-r0 is the Alpine
# 3.24 release that fixes it, pinned exactly so the build installs the version
# the scan was run against.
RUN apk add --no-cache zlib=1.4-r0

# The base's OpenSSL 3.5.9-r0 and BusyBox 1.37.0-r31 carry high findings that
# Alpine 3.24 has fixed (OpenSSL 3.5.10-r0, BusyBox 1.37.0-r32). Only those
# packages are raised; the scan decides whether anything else needs it.
RUN apk upgrade --no-cache libcrypto3 libssl3 busybox busybox-binsh ssl_client

# The base ships curl 8.23.0-r0 (15 High findings, and Alpine 3.24 has no
# later curl). Nothing in this image or its callers runs it: the HEALTHCHECK
# uses nc, the Caddyfile is rendered by demo-host, and the probes use docker
# exec with nc. So it is removed with its library, not patched.
RUN apk del --no-cache curl libcurl

# Its own RUN so the build fails when the module is missing from the binary.
RUN caddy list-modules | grep -qx 'dns.providers.hetzner'

# Runs as 65532, not root. The COPY above dropped the base binary's file
# capability, so it is set again: it lets this user bind 80 and 443. The user
# owns /data and /config, where Caddy keeps certificates. README.md has the flags.
RUN setcap cap_net_bind_service=+ep /usr/bin/caddy \
 && chown -R 65532:65532 /data /config
USER 65532:65532

# Caddy listens on its HTTP port whatever the Caddyfile serves, so a connection
# to it shows the process is up and accepting. The admin endpoint is no use
# here: the rendered Caddyfile turns it off.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ["nc", "-z", "127.0.0.1", "80"]

# branchLeft db1 recovery image.
#
# Recovery does not run on the tenant database host -- in the scenario this
# image exists for, that host is gone. This image is the pinned, pre-tested
# alternative to assembling `mysql`, `mysqldump` and `mysqlbinlog` by hand on
# whatever machine the drill or an incident stands up: pull one image rather
# than repeat db1's own bootstrap under worse conditions. See
# db/recovery/README.md and design 09-backup-and-recovery.html §05 (R5).
#
# Base pinned to an explicit tag *and* digest (not `latest`, not a bare major
# tag) so a rebuild is reproducible and a base-image swap is always a
# visible, reviewed diff -- same convention as the tenant Ghost image
# (../../Dockerfile). Verified locally: `docker pull debian:trixie-slim`
# resolved to this digest on 2026-11-10. trixie, not bookworm: db1 itself
# runs Debian 13 (shared-infra/hetzner/estate/Pulumi.production.yaml), and
# install_host_prereqs.py below is written and tested against trixie
# specifically -- it pulls the MySQL client packages from the apt.mysql.com
# **bookworm** component (trixie has none) while everything else about the
# base OS, including the libaio1 gap it works around, is trixie's.
#
# Build with `--platform linux/amd64` explicitly. db1 and every other
# estate host (`infra/hosts/Pulumi.production.yaml`'s `cx23` server type)
# are amd64; a recovery host is provisioned the same way. Without the flag,
# an arm64 build machine (this was built and proven on one) silently
# produces an arm64 image whose `libaio1` `.deb` -- itself pinned by
# filename in install_host_prereqs.py -- is amd64-only and fails the build,
# which is the good outcome; a base image that happened to ship an arm64
# `libaio1` would instead produce a recovery image that boots and passes
# every version check on the build machine while being unusable on the
# amd64 host it exists to recover.
# age is built from pinned source, not taken from Debian: Debian's age was
# built with a Go toolchain that carries stdlib findings with fixed versions.
# The upstream release binary embeds go1.27.0, which is below those fixes, so
# it is built here with the Go 1.27.5 builder, pinned by digest, from the
# v1.3.2 tag commit. x/crypto is bumped to the fixed v0.56.0 for the build.
# Go 1.27.5 is the release that clears the stdlib findings GO-2026-7037,
# GO-2026-7038, GO-2026-7051 and GO-2026-7052 that the 1.27.3 builder carried.
FROM golang:1.27.5-trixie@sha256:9e90ede802d84ae4c908cea5ebd9751386bd5c925d94e51c45b38844341e4e50 AS age-build
ENV GOTOOLCHAIN=local CGO_ENABLED=0 GOOS=linux GOARCH=amd64
RUN git clone --depth 1 --branch v1.3.2 https://github.com/FiloSottile/age.git /src/age \
    && test "$(git -C /src/age rev-parse HEAD)" = "b74dce4cdbe35b5e5f66c06d9612b72f89028758"
WORKDIR /src/age
RUN go get golang.org/x/crypto@v0.56.0 && go mod tidy \
    && go build -trimpath -ldflags='-s -w' -o /out/age ./cmd/age \
    && go build -trimpath -ldflags='-s -w' -o /out/age-keygen ./cmd/age-keygen

FROM debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2

# python3, gnupg and ca-certificates are what install_host_prereqs.py needs
# to run at all (it shells out to gpg, apt-get and dpkg, and fetches over
# https via the standard library) -- nothing here is part of the toolchain
# the image exists to carry. zlib1g is pinned to the fixed version the base
# digest's zlib finding needs, and libc6 and libc-bin to the glibc release
# that clears the glibc findings which have a fix. passwd and login.defs are
# pinned to the trixie-security release that clears CVE-2026-150246.
# libssl3t64 and openssl-provider-legacy are pinned to the OpenSSL 3.5.10 that
# clears the nine High findings the base's 3.5.7 carries (checked 2026-12-31).
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    gnupg \
    ca-certificates \
    zlib1g=1:1.3.dfsg+really1.3.1-1+deb13u1 \
    libc6=2.41-12+deb13u6 \
    libc-bin=2.41-12+deb13u6 \
    passwd=1:4.17.5-0+deb13u1 \
    login.defs=1:4.17.5-0+deb13u1 \
    libssl3t64=3.5.10-1~deb13u1 \
    openssl-provider-legacy=3.5.10-1~deb13u1 \
    && rm -rf /var/lib/apt/lists/*

# The exact script db1 itself runs (the operational runbook, kept privately §1) to converge onto
# `age` and a MySQL-8.0-matched client toolchain -- copied rather than
# re-derived, so this image and the host it recovers for can never pin the
# toolchain two different ways. Its own `verify()` step runs as part of this
# RUN, so a base-image or upstream-package change that breaks the version
# match fails the build here rather than shipping an unmatched image.
# The script installs Debian's `age` as part of that; this RUN then purges it,
# so the image carries only the pinned build below. It purges Python as well:
# python3 exists only to run the script above, and nothing the image is used for
# (mysql, mysqldump, mysqlbinlog, age, and the checks of their versions) runs it,
# so the image carries no interpreter and none of its libraries.
COPY db/provision/install_host_prereqs.py /opt/branchleft/install_host_prereqs.py
RUN python3 /opt/branchleft/install_host_prereqs.py \
    && apt-get purge -y --auto-remove age python3 python3-minimal \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

COPY --from=age-build /out/age /out/age-keygen /usr/local/bin/

# A toolbox image: nothing to serve, no default command that does anything
# on its own. The runbook and the drill both invoke `mysql`/`mysqldump`/
# `mysqlbinlog`/`age` inside it directly.
#
# Numeric and not root: nothing here needs root at run time. A command that
# reads or writes a bind-mounted directory passes --user "$(id -u):$(id -g)",
# as the operational runbook (kept privately) does, so what it writes belongs to the operator.
USER 10001:10001

# With no server to ask, the check is that every program the image exists to
# carry still starts and reports its version.
HEALTHCHECK --interval=60s --timeout=10s --start-period=5s --retries=3 \
    CMD mysql --version && mysqldump --version && mysqlbinlog --version && age --version

CMD ["bash"]

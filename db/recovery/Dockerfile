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
FROM golang:1.27.5-trixie@sha256:9e90ede802d84ae4c908cea5ebd9751386bd5c925d94e51c45b38844341e4e50 AS age-build
ENV GOTOOLCHAIN=local CGO_ENABLED=0 GOOS=linux GOARCH=amd64
RUN git clone --depth 1 --branch v1.3.2 https://github.com/FiloSottile/age.git /src/age \
    && test "$(git -C /src/age rev-parse HEAD)" = "b74dce4cdbe35b5e5f66c06d9612b72f89028758"
WORKDIR /src/age
RUN go get golang.org/x/crypto@v0.56.0 && go mod tidy \
    && go build -trimpath -ldflags='-s -w' -o /out/age ./cmd/age \
    && go build -trimpath -ldflags='-s -w' -o /out/age-keygen ./cmd/age-keygen

FROM debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2

# python3 is the interpreter install_host_prereqs.py runs under; it is purged
# again in the RUN that runs it. gnupg is what that script shells out to at
# build time; the removal step below takes it out again. ca-certificates stays
# because it is the system trust store the tools' TLS reads by default. zlib1g
# is pinned to the fixed version the base digest's zlib finding needs, and
# libc6 and libc-bin to the glibc release that clears the glibc findings which
# have a fix.
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    gnupg \
    ca-certificates \
    zlib1g=1:1.3.dfsg+really1.3.1-1+deb13u1 \
    libc6=2.41-12+deb13u6 \
    libc-bin=2.41-12+deb13u6 \
    && rm -rf /var/lib/apt/lists/*

# The exact script db1 itself runs (db/RUNBOOK-db.md §1) to converge onto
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

# The packages the image does not run are removed as packages, with dpkg
# (never by deleting files or editing /var/lib/dpkg, so the scan still reads
# every package that is left). What stays, and why:
#  - mysql-community-client (mysqladmin and the other client tools),
#    mysql-community-client-core (mysql, mysqldump) and mysql-community-server-core
#    (mysqlbinlog), with their declared dependencies.
#  - libtirpc3t64, which mysqlbinlog links. It declares libgssapi-krb5-2, so the
#    Kerberos libraries stay. mysql and mysqldump link no Kerberos, SASL or LDAP library.
#  - libmecab2, libnuma1 and libaio1, which the server core declares.
#  - bash, dash, coreutils, grep, dpkg, libc-bin (ldd), ca-certificates, openssl,
#    tzdata, mysql-common, and every Essential package not removed below.
# Removed: the MySQL client plugins package, whose Kerberos, LDAP, OCI and FIDO
# logins nothing here uses. mysql-community-client-core declares that package as a
# Depends, so it is purged with --force-depends, and nothing else is forced there.
# Also removed: the GnuPG family, the util-linux family, login, passwd, login.defs,
# the mecab dictionary, ncurses-bin, and apt with the libraries only it needed.
# apt is purged with its libraries in one dpkg call, after the apt cache is cleared.
# bsdutils, ncurses-bin, util-linux and perl-base are Essential and need
# --force-remove-essential. perl-base goes last, alone, after every other
# removal, so the maintainer scripts that run before it still have a perl.
#
# The same RUN proves what is left. Every program the image exists to carry
# starts, the MySQL programs and each plugin under /usr/lib/mysql/plugin have no
# library reported "not found", and every removed package is no longer installed.
RUN set -eu; \
    REMOVED="adduser apt bsdutils debian-archive-keyring dirmngr gnupg gnupg-l10n \
      gpg gpg-agent gpgconf gpgsm krb5-locales libapt-pkg7.0 libassuan9 \
      libaudit-common libaudit1 libblkid1 libbsd0 libcap-ng0 libcrypt1 libdb5.3t64 \
      libffi8 libgcrypt20 libgnutls30t64 libgpg-error0 libhogweed6t64 libidn2-0 \
      libksba8 liblastlog2-2 libldap2 liblz4-1 libmount1 libncursesw6 libnettle8t64 \
      libnpth0t64 libp11-kit0 libpam-modules libpam-modules-bin libpam-runtime \
      libpam0g libreadline8t64 libsasl2-2 libsasl2-modules-db libseccomp2 \
      libsemanage-common libsemanage2 libsepol2 libsmartcols1 libsqlite3-0 \
      libtasn1-6 libudev1 libunistring5 libuuid1 libxxhash0 login login.defs \
      mecab-ipadic mecab-ipadic-utf8 mecab-utils mount ncurses-bin passwd \
      pinentry-curses readline-common sqv util-linux"; \
    apt-get clean; \
    rm -rf /var/lib/apt/lists/*; \
    dpkg --purge --force-depends mysql-community-client-plugins; \
    dpkg --purge --force-remove-essential $REMOVED; \
    dpkg --purge --force-remove-essential perl-base; \
    for pkg in mysql-community-client-plugins perl-base $REMOVED; do \
      if dpkg-query -W -f='${Status}' "$pkg" 2>/dev/null | grep -q '^install ok installed$'; then \
        echo "removal failed: $pkg is still installed" >&2; exit 1; \
      fi; \
    done; \
    for prog in mysql mysqldump mysqlbinlog age; do "$prog" --version >/dev/null; done; \
    age-keygen </dev/null >/dev/null; \
    bash --version >/dev/null; \
    sh -c 'exit 0'; \
    ls --version >/dev/null; \
    for f in /usr/bin/mysql /usr/bin/mysqldump /usr/bin/mysqlbinlog /usr/lib/mysql/plugin/*.so; do \
      if ldd "$f" | grep -q 'not found'; then \
        echo "missing library for $f:" >&2; ldd "$f" | grep 'not found' >&2; exit 1; \
      fi; \
    done

# A toolbox image: nothing to serve, no default command that does anything
# on its own. The runbook and the drill both invoke `mysql`/`mysqldump`/
# `mysqlbinlog`/`age` inside it directly.
#
# Numeric and not root: nothing here needs root at run time. A command that
# reads or writes a bind-mounted directory passes --user "$(id -u):$(id -g)",
# as db/RUNBOOK-db.md does, so what it writes belongs to the operator.
USER 10001:10001

# With no server to ask, the check is that every program the image exists to
# carry still starts and reports its version.
HEALTHCHECK --interval=60s --timeout=10s --start-period=5s --retries=3 \
    CMD mysql --version && mysqldump --version && mysqlbinlog --version && age --version

CMD ["bash"]

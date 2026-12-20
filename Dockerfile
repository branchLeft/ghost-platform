# branchLeft tenant Ghost image
#
# One image, identical for every tenant, configured entirely by environment
# variables at deploy time (see README.md for the full list). No secrets,
# no tenant-specific values, and no writable local disk assumptions for
# anything that must survive a restart — a container is replaced, not
# repaired, so its local disk is not durable storage.
#
# Base image pinned to an explicit version *and* digest (not `latest`, not
# a bare major tag) so a rebuild is reproducible and a base-image swap is
# always a visible, reviewed diff. Verified locally: `docker pull
# ghost:6.76.0-alpine` resolves to this digest as of 2026-11-11.
# The Ghost base, the one line a version bump changes. Both stages below name it
# as ${GHOST_BASE}, so a bump is one diff hunk. The release watcher rewrites this
# ARG and nothing else (services/release-watcher).
ARG GHOST_BASE=ghost:6.78.0-alpine@sha256:baa6dbff91a28ba36c526d1f6e761deb2efe3c238c630c3f318b62f258c2d76e

# The themes stage. Its one RUN runs Node, and under arm64 emulation Node dies
# at random with "Illegal instruction" (exit 132). Everything it writes is a
# plain file (theme sources, fonts, licences, text patches' results) that is
# the same on any processor, so it runs on the build machine's own platform
# and the arm64 image copies the result in. No compiled file is built here or
# copied. Same digest-pinned base as the image below.
FROM --platform=$BUILDPLATFORM ${GHOST_BASE} AS themes

# The bundled themes and the curated fonts (themes/README.md). Every Ghost-
# authored open-source theme without a technical blocker, each fetched at a
# full commit SHA and checked against a pinned content hash, with its licence
# file and copyright kept. The fonts are the open-licence set, fetched the same
# way and served from each theme's own assets/platform-fonts/, so a font is
# always a file on the tenant's origin. After the check, each theme gets the font
# choice (fetch.mjs --platform-fonts): two theme settings and a partial that
# links that theme's own fonts.css only when a font is chosen. verify.mjs fails
# the build if a theme or font differs from its pin, lacks its licence, or
# references any outside origin. Casper and Source ship in the base image and
# are checked in place. Fetching needs the network, like `apk add` in the image;
# the Node already in the base image runs it and nothing is installed. Seeded into
# the content directory by the base image's entrypoint, theme by theme.
# The platform's footer credit goes in after the pins are checked
# (themes/footer-credit/README.md): one patch per theme, applied with no fuzz,
# prints it in place of Ghost's own credit, which it carries as a link. `patch` is a
# build-time tool only: installed, used and removed in this one stage.
COPY themes/fetch.mjs themes/verify.mjs themes/manifest.json themes/shipped-trees.txt /tmp/themes/
COPY themes/lib/ /tmp/themes/lib/
COPY themes/licences/ /tmp/themes/licences/
COPY themes/footer-credit/ /tmp/themes/footer-credit/
RUN set -e \
    && node /tmp/themes/fetch.mjs --out /tmp/themes-bundle \
    && node /tmp/themes/verify.mjs --bundle /tmp/themes-bundle --base-themes /var/lib/ghost/current/content/themes \
    && cp /tmp/themes/shipped-trees.txt /var/lib/ghost/bundled-theme-pins.txt \
    && cp -R /tmp/themes-bundle/themes/. /var/lib/ghost/content.orig/themes/ \
    && apk add --no-cache patch \
    && sh /tmp/themes/footer-credit/apply.sh /var/lib/ghost/content.orig/themes \
    && apk del patch \
    && for theme in /var/lib/ghost/content.orig/themes/*; do \
         mkdir -p "$theme/assets/platform-fonts" || exit 1; \
         cp -R /tmp/themes-bundle/fonts/. "$theme/assets/platform-fonts/" || exit 1; \
         node /tmp/themes/fetch.mjs --platform-fonts "$theme" || exit 1; \
         chown -R node:node "$theme/" || exit 1; \
       done \
    && rm -rf /tmp/themes /tmp/themes-bundle \
    && mkdir -p /var/lib/ghost/theme-seed \
    && cp -a /var/lib/ghost/current/content/themes/casper /var/lib/ghost/current/content/themes/source /var/lib/ghost/theme-seed/

# The image itself: the same digest-pinned Ghost base as the themes stage.
FROM ${GHOST_BASE}

# Alpine 3.24 userland. The Ghost image is built on Alpine 3.23, which carries
# openssl 3.5.9-r0 and will not get a later build; the fixes for four High
# findings (CVE-2026-107496, CVE-2026-88823, CVE-2026-95691, CVE-2026-95692)
# are in 3.5.9-r1, published on Alpine 3.24 only. No Ghost image is built on
# Alpine 3.24 yet, and the release watcher, the pin check and the digest-line
# check all require this to stay a single `ARG GHOST_BASE=ghost:...` line, so the base
# is moved with Alpine's own release upgrade (repositories to v3.24, then
# `apk upgrade --available`), which also makes /etc/os-release say 3.24: the
# image scan reads the distro from it, and on a 3.23 label it matches openssl
# by upstream version and reports the fixed CVEs again. Node is untouched (it
# is a binary under /usr/local, not an apk package). The asserts fail the
# build if the upgrade did not land, instead of shipping a 3.23 userland.
# Remove this block when the pinned Ghost image is itself built on 3.24.
RUN set -eux; \
    sed -i 's#/alpine/v3\.23/#/alpine/v3.24/#' /etc/apk/repositories; \
    apk upgrade --no-cache --available; \
    grep -q '^3\.24\.' /etc/alpine-release; \
    grep -q '^VERSION_ID=3\.24\.' /etc/os-release; \
    apk add --no-cache 'libcrypto3>=3.5.9-r1' 'libssl3>=3.5.9-r1'

# Ghost's built-in S3Storage adapter (core/server/adapters/storage/S3Storage.js)
# and its dependency, @aws-sdk/client-s3, already ship inside every official
# Ghost 6.x image — confirmed by inspecting this exact image's
# /var/lib/ghost/current tree (see README.md "Storage adapter" section for
# how that was verified). No package install or adapter registration step is
# needed here: activating it is pure configuration, via the storage__* env
# vars documented in the README. This is why there is no `npm install` /
# `pnpm add` line in this Dockerfile for storage support.

# Entrypoint wrapper: translates the platform's $PORT into Ghost's
# server__port / server__host config, and refuses to start (fail closed)
# unless storage__images__adapter is the scanning decorator (below) wrapping
# a durable adapter with its required config present — Ghost's own compiled
# default is a bare local adapter, which is both silently lost on every
# container replacement and silently unscanned. See
# docker-entrypoint.branchleft.sh for the full guard and its explicit
# local-dev escape hatch, and scripts/test-storage-guard.sh for the
# regression test proving both the blocked and permitted paths actually
# behave as intended.
# The break-glass SSO adapter (adapters/sso/README.md). It goes into Ghost's
# own internal adapters directory, never the bind-mounted content directory: a
# tenant can write to content, and Ghost would load an adapter from there.
# Inert until a tenant's config sets adapters__sso__active=BreakGlassSSO.
COPY --chown=node:node adapters/sso/src/BreakGlassSSO.js adapters/sso/src/break-glass.js /var/lib/ghost/current/core/server/adapters/sso/

# Ghost-core overlay (adapters/sso/ghost-core-overlay/README.md): one file,
# one change, so a break-glass login's session is durably saved before the
# response can reach a client. No copy of Ghost's file is committed: the
# baseline is the file already in the digest-pinned base image above, and
# our change is a patch applied to it here. The build fails if the patch no
# longer applies cleanly (a Ghost version bump changed those lines) or if the
# patched file is not byte-for-byte the one the pinned hash was taken from;
# re-deriving the patch is then a deliberate step, not automatic. `patch` is
# a build-time tool only: installed, used and removed in this one layer, and
# its output is hash-checked, so it never reaches the image.
COPY adapters/ghost-core-overlay/apply-patch.sh adapters/sso/ghost-core-overlay/session-from-token.patch adapters/sso/ghost-core-overlay/session-from-token.patched.sha256 /tmp/session-from-token-overlay/
RUN apk add --no-cache patch \
    && /tmp/session-from-token-overlay/apply-patch.sh /var/lib/ghost/current/core/server/auth/session session-from-token.js /tmp/session-from-token-overlay/session-from-token.patch /tmp/session-from-token-overlay/session-from-token.patched.sha256 \
    && chown node:node /var/lib/ghost/current/core/server/auth/session/session-from-token.js \
    && apk del patch \
    && rm -rf /tmp/session-from-token-overlay

# Ghost-core overlay (adapters/stripe-connect-limit/ghost-core-overlay/README.md):
# one file, one change, so a demo slot cannot store a Stripe key by any route.
# Inert unless the host limit limitStripeConnect is set, so this one image
# still serves every tenant. Built like the layer above: the build fails if
# a Ghost version bump moved the patched lines, or the result differs from
# the pinned hash. `patch` is installed, used and removed in this one layer.
COPY adapters/ghost-core-overlay/apply-patch.sh adapters/stripe-connect-limit/ghost-core-overlay/stripe-connect-limit.patch adapters/stripe-connect-limit/ghost-core-overlay/stripe-connect-limit.patched.sha256 /tmp/stripe-connect-limit-overlay/
RUN apk add --no-cache patch \
    && /tmp/stripe-connect-limit-overlay/apply-patch.sh /var/lib/ghost/current/core/server/models settings.js /tmp/stripe-connect-limit-overlay/stripe-connect-limit.patch /tmp/stripe-connect-limit-overlay/stripe-connect-limit.patched.sha256 \
    && chown node:node /var/lib/ghost/current/core/server/models/settings.js \
    && apk del patch \
    && rm -rf /tmp/stripe-connect-limit-overlay

# The scanning storage decorator (adapters/scanning-storage/README.md). It
# goes into Ghost's own storage adapters directory, alongside the built-in
# LocalImagesStorage/LocalMediaStorage/LocalFilesStorage/S3Storage it wraps
# by name at construction time — resolving a sibling module the same way
# Ghost's own adapter manager resolves any adapter in this directory. It is
# inert until a tenant's config selects it for a storage feature
# (storage__images__adapter=ScanningStorageAdapter and so on).
COPY --chown=node:node adapters/scanning-storage/src/ /var/lib/ghost/current/core/server/adapters/storage/

# The verdict host end (adapters/scanning-storage/verdict-host/verdict-host.md).
# Each tenant slot runs it as a sidecar from this same image:
# `node /opt/branchleft/adapters/scanning-storage/verdict-host/main.js`. It is
# outside Ghost's adapters directory and outside content, and it is inert
# until a slot's compose stack starts it. The layout mirrors the repo, because
# the host end loads two decorator modules as `../src/...`: metrics.js and
# verdict-socket-frame.js. Nothing else under src/ is loaded at run time.
COPY --chown=node:node adapters/scanning-storage/verdict-host/ /opt/branchleft/adapters/scanning-storage/verdict-host/
COPY --chown=node:node adapters/scanning-storage/src/metrics.js adapters/scanning-storage/src/verdict-socket-frame.js /opt/branchleft/adapters/scanning-storage/src/
COPY services/broker/src/signedRequestScheme.ts services/broker/src/auth.ts services/broker/src/nonceStore.ts services/broker/src/signing.ts /tmp/verdict-host-build/services/broker/src/

# The host end's one generated file, verdict-host/generated/signed-request.cjs:
# the broker's signed-request check, bundled from the broker's own source (the
# same `build:shared` step as adapters/scanning-storage/package.json, never a
# second copy). esbuild is the pinned linux-x64 release from the
# adapters/scanning-storage lockfile, fetched and checked against its pinned
# sha512, then run from the extracted package. Both are removed in this layer.
# The build fails if the bundle does not come out.
RUN set -eux; \
    mkdir -p /tmp/esbuild /opt/branchleft/adapters/scanning-storage/verdict-host/generated; \
    cd /tmp/esbuild; \
    wget -q -O esbuild.tgz https://registry.npmjs.org/@esbuild/linux-x64/-/linux-x64-0.28.2.tgz; \
    echo "e314d9af5154992a105b85c85a68addedcd0ad44d933e3773f45d5f3144e298179d177c8ef178ef74fb56d9bcdc3122e7d0f610d0551247e588603d517c03f1d  esbuild.tgz" | sha512sum -c -; \
    tar -xzf esbuild.tgz; \
    chmod +x /tmp/esbuild/package/bin/esbuild; \
    /tmp/esbuild/package/bin/esbuild /tmp/verdict-host-build/services/broker/src/signedRequestScheme.ts --bundle --platform=node --format=cjs --target=node22 --outfile=/opt/branchleft/adapters/scanning-storage/verdict-host/generated/signed-request.cjs --log-level=warning; \
    test -s /opt/branchleft/adapters/scanning-storage/verdict-host/generated/signed-request.cjs; \
    chown -R node:node /opt/branchleft; \
    cd /; rm -rf /tmp/esbuild /tmp/verdict-host-build

# The theme gate (adapters/scanning-storage/ghost-core-overlay/README.md).
# Ghost writes an uploaded theme with a ThemeStorage it constructs itself, so
# no storage__* setting can put the decorator in front of it. Guard first,
# then move the upstream file aside and put a subclass that scans the whole
# tree through the images decorator in its place: if the upstream file has
# changed (a Ghost version bump) the build fails rather than wrapping a
# different class, and re-deriving the pin is a deliberate step.
COPY adapters/scanning-storage/ghost-core-overlay/theme-storage.upstream.sha256 /tmp/theme-storage.upstream.sha256
RUN cd /var/lib/ghost/current/core/server/services/themes \
    && sha256sum -c /tmp/theme-storage.upstream.sha256 \
    && mv theme-storage.js theme-storage.upstream.js \
    || (echo "ERROR: upstream Ghost core file theme-storage.js no longer matches the theme gate's pinned hash -- re-derive adapters/scanning-storage/ghost-core-overlay/ (see its README) before rebuilding" >&2 && exit 1)
COPY --chown=node:node adapters/scanning-storage/ghost-core-overlay/theme-storage.js /var/lib/ghost/current/core/server/services/themes/theme-storage.js

# The export colour's no-op scheduler (services/export-bundler/README.md). Ghost
# has no setting that stops its scheduler; this adapter is the off switch, and
# it is inert until a colour's config sets
# adapters__scheduling__active=SchedulingDisabled -- which only the export
# bundler's colour does. Internal adapters directory, never content: a tenant
# can write to content.
COPY --chown=node:node services/export-bundler/ghost-adapter/SchedulingDisabled.js services/export-bundler/ghost-adapter/scheduling-disabled.js /var/lib/ghost/current/core/server/adapters/scheduling/

# The promotion import runner (services/export-bundler/src/siteImportCli.ts): one file, bundled from
# the package's own TypeScript with the same pinned esbuild as the verdict host above. It runs
# inside a promoted site's container (`node /opt/branchleft/export-bundler/site-import.cjs`) and
# reads the site's migration key through Ghost's own database connection. Both are removed below.
COPY services/export-bundler/src/ /tmp/site-import-build/services/export-bundler/src/
RUN set -eux; \
    mkdir -p /tmp/esbuild /opt/branchleft/export-bundler; \
    cd /tmp/esbuild; \
    wget -q -O esbuild.tgz https://registry.npmjs.org/@esbuild/linux-x64/-/linux-x64-0.28.2.tgz; \
    echo "e314d9af5154992a105b85c85a68addedcd0ad44d933e3773f45d5f3144e298179d177c8ef178ef74fb56d9bcdc3122e7d0f610d0551247e588603d517c03f1d  esbuild.tgz" | sha512sum -c -; \
    tar -xzf esbuild.tgz; \
    chmod +x /tmp/esbuild/package/bin/esbuild; \
    /tmp/esbuild/package/bin/esbuild /tmp/site-import-build/services/export-bundler/src/siteImportCli.ts --bundle --platform=node --format=cjs --target=node22 --outfile=/opt/branchleft/export-bundler/site-import.cjs --log-level=warning; \
    test -s /opt/branchleft/export-bundler/site-import.cjs; \
    chown -R node:node /opt/branchleft/export-bundler; \
    cd /; rm -rf /tmp/esbuild /tmp/site-import-build

# The image editor for the admin post editor (vendor/kalotyp/README.md): Kalotyp
# 0.2.6, MIT, vendored byte-for-byte. Guard first, copy second, as above: the
# build fails if either pinned hash no longer matches the vendored bytes. No
# network at build. Served from the admin app's own /assets path; the config
# keys that point Ghost at it are set elsewhere.
COPY vendor/kalotyp/kalotyp.sha256 vendor/kalotyp/kalotyp.js vendor/kalotyp/kalotyp.css /tmp/kalotyp/
RUN cd /tmp/kalotyp \
    && sha256sum -c kalotyp.sha256 \
    || (echo "ERROR: vendored Kalotyp no longer matches its pinned sha256 (vendor/kalotyp/kalotyp.sha256) -- re-vendor and re-pin it before rebuilding" >&2 && exit 1)
COPY --chown=node:node vendor/kalotyp/kalotyp.js vendor/kalotyp/kalotyp.css vendor/kalotyp/LICENSE /var/lib/ghost/current/core/built/admin/assets/kalotyp/
RUN rm -rf /tmp/kalotyp

# The bundled themes and the curated fonts are built in the themes stage at the
# top of this file, not here: see there for why, and for what each step does.
# They are copied in as the plain files that stage wrote, owned as it left them.
# content.orig/themes/casper and /source are symlinks into the running Ghost's own
# themes, and the stage's footer patch and fonts were written through them: copy
# those two real directories too, or the platform credit and fonts are lost.
COPY --from=themes --chown=node:node /var/lib/ghost/content.orig/themes/ /var/lib/ghost/content.orig/themes/
COPY --from=themes --chown=node:node /var/lib/ghost/theme-seed/ /var/lib/ghost/theme-seed/
RUN set -eux; \
    ghost_dir="$(readlink -f /var/lib/ghost/current)"; \
    case "$ghost_dir" in /var/lib/ghost/versions/?*) ;; *) echo "ERROR: current is not a versions/ directory: $ghost_dir" >&2; exit 1 ;; esac; \
    cp -a /var/lib/ghost/theme-seed/. "$ghost_dir/content/themes/"; \
    rm -rf /var/lib/ghost/theme-seed
COPY --from=themes /var/lib/ghost/bundled-theme-pins.txt /var/lib/ghost/bundled-theme-pins.txt

# Runtime hardening, one layer: what the tenant container runs is Ghost on
# Node and nothing else, so what the base image carries for building or
# installing, and which the image scan flags, is removed rather than kept.
# - zlib: the floor is stated so a base that carries an older one fails the
#   build instead of shipping it.
# - gosu: the base's copy is a Go binary built with an old standard library.
#   su-exec is a small C program with the same `su-exec USER COMMAND`
#   behaviour, and the base's own entrypoint still finds it as `gosu`.
# - pnpm's content store: a build-time download cache (about 560 MB). The
#   running tree under versions/ does not read it.
# - TypeScript's native compiler: a Go binary in a peer dependency tree that
#   nothing loads at runtime (Ghost ships its core compiled).
# - npm: the Node image's own package manager, with its own bundled
#   dependency tree. Nothing in this image runs it: Ghost starts with
#   `node current/index.js`, and the entrypoint never calls npm or npx.
# - ghost-cli: the base image's install-and-manage tool at /usr/local/lib/
#   ghost-cli, with its own pnpm tree (critical cross-spawn, tar, minimatch
#   findings). The entrypoint ends in `exec "$@"` and the CMD is `node
#   current/index.js`, so nothing here calls `ghost`.
RUN apk add --no-cache 'zlib>=1.4' su-exec \
    && ln -sf /sbin/su-exec /usr/local/bin/gosu \
    && rm -rf /var/lib/ghost/.pnpm-store \
    && find /var/lib/ghost/versions -type d -path '*/node_modules/.pnpm/@typescript+typescript-*' -prune -exec rm -rf '{}' + \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
    && rm -rf /usr/local/lib/ghost-cli /usr/local/bin/ghost

# Ghost's own dependency tree in the pinned base carries packages with a fixed
# release that the base's Ghost may not pick up: ws 8.21.0 and 8.22.0 (high,
# fixed in 8.23.0) and minimatch 11.0.5 (high, fixed in 11.0.7), and dompurify
# 3.4.17 (high, fixed in 3.5.0). Each directory is replaced in place with the
# fixed npm release, so pnpm's links from its dependents still resolve. Every
# tarball is checked against its pinned sha512 before it is unpacked. The Ghost
# version path comes from the base's own `current` link, not a literal. A
# directory the base does not carry is skipped with a line in the build log: a
# base that already ships the fixed release has no vulnerable copy to replace.
RUN set -eux; \
    ghost_dir="$(readlink -f /var/lib/ghost/current)"; \
    case "$ghost_dir" in /var/lib/ghost/versions/?*) ;; *) echo "ERROR: current is not a versions/ directory: $ghost_dir" >&2; exit 1 ;; esac; \
    pnpm_dir="$ghost_dir/node_modules/.pnpm"; \
    mkdir -p /tmp/dep-fix; cd /tmp/dep-fix; \
    wget -q -O ws.tgz https://registry.npmjs.org/ws/-/ws-8.23.0.tgz; \
    wget -q -O minimatch.tgz https://registry.npmjs.org/minimatch/-/minimatch-11.0.7.tgz; \
    wget -q -O dompurify.tgz https://registry.npmjs.org/dompurify/-/dompurify-3.5.0.tgz; \
    echo "c029265fc40c3ab2a380ef075b65b20db4d219eaa4a1cc600f34bd891efdac401ec6dcbaff6ab38a5c77020f13a9ff72928a778ab2ca95ed0cb559f9aa3567a1  ws.tgz" | sha512sum -c -; \
    echo "4e793e33d98f8ea28366551defb78c4a33e386794121ad660013b07ad32bc88b215308b562638174615f4271e09f867c03ae9e2d3f0437326bc7062629faab66  minimatch.tgz" | sha512sum -c -; \
    echo "2d80b466413c3f5578d89b11613c0c7667bfd844fc4a939ce4003678e1633ff21a76f45dd9fc224f84d5cf9be47f2d17531d76692d946919139df54f34ebfdbf  dompurify.tgz" | sha512sum -c -; \
    for dir in "$pnpm_dir/ws@8.21.0/node_modules/ws" "$pnpm_dir/ws@8.22.0/node_modules/ws"; do \
      if [ ! -d "$dir" ]; then echo "ws fix skipped: $dir is not in this base" >&2; continue; fi; \
      rm -rf "$dir"; mkdir -p "$dir"; \
      tar -xzf ws.tgz -C "$dir" --strip-components=1; \
      grep -q '"version": *"8.23.0"' "$dir/package.json"; \
    done; \
    dir="$pnpm_dir/minimatch@11.0.5/node_modules/minimatch"; \
    if [ -d "$dir" ]; then \
      rm -rf "$dir"; mkdir -p "$dir"; \
      tar -xzf minimatch.tgz -C "$dir" --strip-components=1; \
      grep -q '"version": *"11.0.7"' "$dir/package.json"; \
    else echo "minimatch fix skipped: $dir is not in this base" >&2; fi; \
    dir="$pnpm_dir/dompurify@3.4.17/node_modules/dompurify"; \
    if [ -d "$dir" ]; then \
      rm -rf "$dir"; mkdir -p "$dir"; \
      tar -xzf dompurify.tgz -C "$dir" --strip-components=1; \
      grep -q '"version": *"3.5.0"' "$dir/package.json"; \
    else echo "dompurify fix skipped: $dir is not in this base" >&2; fi; \
    cd /; rm -rf /tmp/dep-fix

# Two findings the base carries that no Ghost 6.x release has fixed yet
# (workspace#5200), fixed here on top of the base. Each retires itself.
# - node 22.23.5 (four High CVEs, fixed in 22.24.0) is a binary under
#   /usr/local/bin, not an apk package. The official glibc build does not run on
#   Alpine, so this is the musl build from unofficial-builds.nodejs.org, pinned by
#   sha256. It is skipped when the base's node is already 22.24.0 or later on 22.x,
#   or any later major: a newer base must not be downgraded.
# - vite 8.1.6 (critical, GHSA-p4f5-76q4-ffq7, fixed in 8.1.7) is vitest's test
#   tooling inside the base's Ghost tree; no runtime code loads it. Its package
#   directory is replaced in place, as dompurify is above. It is skipped when the
#   base has no vite@8.1.6 directory. More than one is a failed build.
ARG TARGETARCH
RUN set -eux; \
    ghost_dir="$(readlink -f /var/lib/ghost/current)"; \
    case "$ghost_dir" in /var/lib/ghost/versions/?*) ;; *) echo "ERROR: current is not a versions/ directory: $ghost_dir" >&2; exit 1 ;; esac; \
    pnpm_dir="$ghost_dir/node_modules/.pnpm"; \
    node_ver="$(/usr/local/bin/node -v)"; \
    node_ver="${node_ver#v}"; \
    node_major="${node_ver%%.*}"; \
    node_minor="$(echo "$node_ver" | cut -d. -f2)"; \
    if [ "$node_major" -gt 22 ] || { [ "$node_major" -eq 22 ] && [ "$node_minor" -ge 24 ]; }; then \
      echo "node fix skipped: the base's node is v$node_ver, at or above 22.24.0 on 22.x or on a later major" >&2; \
    else \
      case "$TARGETARCH" in \
        amd64) node_arch=x64; node_sha=019204d1e024bf187a9c5e1dd773de795e562fc8e38ba8d768d1abe662fb2b72 ;; \
        arm64) node_arch=arm64; node_sha=8a8dafdc42b6ee3b2a550c21baa6d350a65c8d8d831edd7c8ca66124964f5e52 ;; \
        *) echo "ERROR: no pinned node build for TARGETARCH=$TARGETARCH" >&2; exit 1 ;; \
      esac; \
      mkdir -p /tmp/node-fix; cd /tmp/node-fix; \
      wget -q -O node.tar.xz "https://unofficial-builds.nodejs.org/download/release/v22.24.0/node-v22.24.0-linux-${node_arch}-musl.tar.xz"; \
      echo "$node_sha  node.tar.xz" | sha256sum -c -; \
      tar -xJf node.tar.xz --strip-components=2 "node-v22.24.0-linux-${node_arch}-musl/bin/node"; \
      install -m 0755 node /usr/local/bin/node; \
      /usr/local/bin/node -v | grep -qx 'v22.24.0'; \
      cd /; rm -rf /tmp/node-fix; \
    fi; \
    set -- "$pnpm_dir"/vite@8.1.6_*/node_modules/vite; \
    if [ "$#" -gt 1 ]; then echo "ERROR: more than one vite@8.1.6 directory in the base" >&2; exit 1; fi; \
    if [ ! -d "$1" ]; then \
      echo "vite fix skipped: the base has no vite@8.1.6 directory" >&2; \
    else \
      mkdir -p /tmp/vite-fix; cd /tmp/vite-fix; \
      wget -q -O vite.tgz https://registry.npmjs.org/vite/-/vite-8.1.7.tgz; \
      echo "5547d28543b324f1d7cf5a3a629032f769246ee91edd259f1271f314a83aa0873eb5f5c7812888cf7e9184a47850fd05bc9698f0abbf34f163311a1d01c7165a  vite.tgz" | sha512sum -c -; \
      rm -rf "$1"; mkdir -p "$1"; \
      tar -xzf vite.tgz -C "$1" --strip-components=1; \
      grep -q '"version": *"8.1.7"' "$1/package.json"; \
      cd /; rm -rf /tmp/vite-fix; \
    fi

COPY docker-entrypoint.branchleft.sh /usr/local/bin/docker-entrypoint.branchleft.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.branchleft.sh

# Numeric non-root user (CON-4). The uid is the base image's `node` user. The
# platform's compose already runs tenants as their own uid, which overrides
# this, so the root-only chown path in the entrypoint is not the deployed one.
USER 1000

# The admin API's unauthenticated site endpoint answers 200 once the server is
# listening and its config loaded (CON-14). It needs no database credentials to
# answer. With an https `url` Ghost redirects any request that lacks
# X-Forwarded-Proto: https, so the probe sends it, as render-core's compose does.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD wget -q -O /dev/null --header 'X-Forwarded-Proto: https' "http://127.0.0.1:${PORT:-2368}/ghost/api/admin/site/" || exit 1

ENTRYPOINT ["docker-entrypoint.branchleft.sh"]
CMD ["node", "current/index.js"]

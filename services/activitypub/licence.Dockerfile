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

# Two packages the pinned lockfile holds at versions the scan blocks on, moved to
# fixed ones. No other package changes.
# - domutils 4.1.1 replaces 3.2.2 and 4.0.2. Fixed in 4.1.0; 4.1.1 is the newest that
#   takes the dom-serializer the lockfile has. css-select (for node-html-parser) asks for
#   ^4.0.2. htmlparser2 10 (for html-to-text) asks for ^3.2.2: it only loads the module
#   for getFeed, which 4.x still exports, and html-to-text never calls it.
# - es-toolkit 1.46.1 goes, and its users take the 1.54.0 the image already has. Fedify
#   names 1.46.1 exactly, so the contract test runs against this image.
# The step runs only in the service image, the one with Node. It stops the build when an
# old version is not there, so a newer upstream commit makes someone remove it, and it
# ends by loading and using each package that holds a changed one.
RUN if command -v node > /dev/null; then set -eu; \
        cd /opt/activitypub/node_modules/.pnpm; \
        test -d domutils@3.2.2; test -d domutils@4.0.2; \
        test -d es-toolkit@1.46.1; test -d es-toolkit@1.54.0; \
        wget -qO /tmp/domutils.tgz https://registry.npmjs.org/domutils/-/domutils-4.1.1.tgz; \
        echo "fb6c2763b2ad2916ddfec1f32acacd1caece66b9b292456b64c6d7a4114403e2830f1700cd504087dbc40e4710245a3a3515ce34533d382aa0775beef0a1e762  /tmp/domutils.tgz" | sha512sum -c -; \
        mv domutils@4.0.2 domutils@4.1.1; \
        rm -rf domutils@4.1.1/node_modules/domutils domutils@3.2.2 es-toolkit@1.46.1; \
        mkdir domutils@4.1.1/node_modules/domutils; \
        tar xzf /tmp/domutils.tgz -C domutils@4.1.1/node_modules/domutils --strip-components=1; \
        rm /tmp/domutils.tgz; \
        for link in $(find . -maxdepth 3 -type l \( -name domutils -o -name es-toolkit \)); do \
            case "$(readlink "$link")" in \
                *domutils@3.2.2/*|*domutils@4.0.2/*) fixed=domutils@4.1.1/node_modules/domutils ;; \
                *es-toolkit@1.46.1/*) fixed=es-toolkit@1.54.0/node_modules/es-toolkit ;; \
                *) continue ;; \
            esac; \
            ln -sfn "/opt/activitypub/node_modules/.pnpm/$fixed" "$link"; \
        done; \
        test -z "$(find . -type l \( -name domutils -o -name es-toolkit \) ! -exec test -e {} \; -print)"; \
        cd /opt/activitypub; \
        node --input-type=module --eval " \
            import { convert } from 'html-to-text'; \
            import { parse } from 'node-html-parser'; \
            await import('@fedify/fedify'); \
            await import('@fedify/vocab'); \
            await import('@fedify/webfinger'); \
            const page = parse('<div><p><a href=\"#x\">one</a></p><p>two</p></div>'); \
            if (page.querySelectorAll('div > p a[href]').length !== 1) throw new Error('css-select'); \
            if (convert('<p>one</p><p>two</p>') !== 'one\\n\\ntwo') throw new Error('html-to-text'); \
        "; \
    fi

COPY LICENSE /licenses/LICENSE

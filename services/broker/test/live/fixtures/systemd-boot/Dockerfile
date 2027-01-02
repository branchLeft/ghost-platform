# A real systemd as PID 1, so the operational runbook's install steps and
# the unit's own hardening directives (`../../../../systemd/branchleft-broker.service`)
# can be proven against real `systemctl`, not a stand-in -- the boot proof
# `broker-systemd-boot-ci.yml` runs. Throwaway container, not the runner's
# own init, for the same reason `demo-host-sudoers-ci.yml` gives for its own
# throwaway container: this installs a sudoers rule and a system user,
# neither of which belongs on whatever runs this build.
#
# Built with the repo ROOT as context (`docker build -f
# services/broker/test/live/fixtures/systemd-boot/Dockerfile .`, from the
# repo root) so this Dockerfile can COPY the real `demo-host/provision/`
# wrapper -- the exact files the operational runbook's install steps 1-3
# use, never a copy -- alongside `services/broker`'s own built bundle.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e

RUN apt-get update -qq \
 && apt-get install -y -qq systemd sudo python3 python3-yaml curl ca-certificates xz-utils libatomic1 \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/*

# The standard "run systemd as PID 1 in a container" trim: nothing here
# needs a getty, udev (no real hardware), or the other targets a bare-metal
# boot wants. Documented pattern (e.g. Red Hat's "Running systemd within a
# Docker Container"), not specific to this repo.
RUN (cd /lib/systemd/system/sysinit.target.wants/; for unit in *; do \
      [ "$unit" = systemd-tmpfiles-setup.service ] || rm -f "$unit"; \
    done) \
 && rm -f /lib/systemd/system/multi-user.target.wants/* \
 && rm -f /etc/systemd/system/*.wants/* \
 && rm -f /lib/systemd/system/local-fs.target.wants/* \
 && rm -f /lib/systemd/system/sockets.target.wants/*udev* \
 && rm -f /lib/systemd/system/sockets.target.wants/*initctl* \
 && rm -f /lib/systemd/system/basic.target.wants/* \
 && rm -f /lib/systemd/system/anaconda.target.wants/* 2>/dev/null || true

# Node, pinned exactly as the operational runbook's install step 1 does
# (arch mapping and checksum verification: see systemd/README.md).
ARG NODE_VERSION=v26.5.0
RUN case "$(dpkg --print-architecture)" in \
      amd64) NODE_ARCH=x64 ;; \
      arm64) NODE_ARCH=arm64 ;; \
      *) echo "unsupported dpkg architecture: $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac \
 && curl -fsSLO "https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz" \
 && curl -fsSLO "https://nodejs.org/dist/${NODE_VERSION}/SHASUMS256.txt" \
 && grep " node-${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz\$" SHASUMS256.txt | sha256sum -c - \
 && mkdir -p /opt/branchleft/broker/node \
 && tar -xJf "node-${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz" --strip-components=1 -C /opt/branchleft/broker/node \
 && rm "node-${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz" SHASUMS256.txt \
 && /opt/branchleft/broker/node/bin/node --version

# The real wrapper and sudoers generator (the operational runbook, kept privately step 3),
# straight from the repo-root build context -- never a copy pasted into
# this fixture.
COPY demo-host/provision/render_slot_sudoers.py demo-host/provision/branchleft_slot.py demo-host/provision/render_colour_units.py /repo-demo-host-provision/

RUN useradd --system --home-dir /var/lib/branchleft-broker --shell /usr/sbin/nologin broker \
 && python3 /repo-demo-host-provision/render_slot_sudoers.py --install /etc/sudoers.d/branchleft-slot \
 && install -o root -g root -m 0755 /repo-demo-host-provision/branchleft_slot.py /usr/local/sbin/branchleft-slot \
 && visudo -c

# A trivial, real (not faked) systemd template unit standing in for the
# per-colour Ghost compose unit `branchleft_slot.py` starts/stops --
# content and delivery owned by the per-colour unit/uid-claim work, out of
# this issue's scope. Without it, `systemctl stop
# branchleft-compose@demo-0-a.service` exits 5 ("not loaded") and the
# wrapper reports failure -- not a defect in this deployment form, just the
# next story's own unit not existing yet. `RemainAfterExit=yes` so `start`
# leaves it genuinely `active`, provable the same way a real compose unit
# would be.
# No `systemctl daemon-reload` here: no systemd instance is running during
# `docker build` at all (PID 1 in a build step is the shell) -- the real
# PID 1 systemd reads every unit fresh from /etc/systemd/system/ when the
# container actually boots (`ENTRYPOINT`, below).
RUN printf '[Unit]\nDescription=stand-in for the per-colour compose unit\n\n[Service]\nType=oneshot\nRemainAfterExit=yes\nExecStart=/bin/true\nExecStop=/bin/true\n' > /etc/systemd/system/branchleft-compose@.service

# The bundle: built on the host by `pnpm run bundle` (the operational runbook, kept privately
# step 4) and copied in exactly as the runbook's rsync step would ship it --
# this Dockerfile never runs `pnpm install`/`pnpm run bundle` itself, so it never
# needs the GitHub Packages token render-core's own registry requires.
RUN mkdir -p /opt/branchleft/broker/releases/proof
COPY services/broker/dist/bundle/ /opt/branchleft/broker/releases/proof/
RUN ln -s /opt/branchleft/broker/releases/proof /opt/branchleft/broker/current \
 && chown -R root:root /opt/branchleft/broker/releases/proof

# All four plugin seams are the shipped modules already in that bundle:
# the env file below is the shipped template itself, so this proof boots
# exactly what a real install boots. No test stand-in is copied in.
COPY services/broker/test/live/fixtures/systemd-boot/make-verify-key.mjs services/broker/test/live/fixtures/systemd-boot/sign-request.mjs /opt/branchleft/broker/proof/

# Stand-ins for what a real start needs and this container cannot run. The
# container runtime (no daemon, no images) answers only the volume create and
# the mail spool's register that the slot wrapper makes on a start; each
# colour's Ghost Admin API is served per slot port by the workflow. The wrapper,
# the broker and the unit are the real files, never stood in.
COPY services/broker/test/live/fixtures/systemd-boot/docker-stand-in.py /usr/local/bin/docker
COPY services/broker/test/live/fixtures/systemd-boot/ghost-stand-in.py services/broker/test/live/fixtures/systemd-boot/reconcile-body.py /opt/branchleft/broker/proof/
COPY services/broker/test/live/fixtures/systemd-boot/occupancy-not-writable.conf /opt/branchleft/broker/proof/
RUN chmod 0755 /usr/local/bin/docker /opt/branchleft/broker/proof/ghost-stand-in.py /opt/branchleft/broker/proof/reconcile-body.py

# The slot directories the host build makes (demo-host/provision/slot-dirs.golden.json),
# owned by the broker so its reconcile can write a slot's rendered stack there. The
# wrapper reads them as root.
RUN install -d -o broker -g broker -m 0750 /opt/branchleft/demo-1 /opt/branchleft/demo-2 /opt/branchleft/demo-3
# root:broker 0640, and a non-empty slots.json seeding a real leased slot
# "0": see systemd/README.md for why (ownership found by EACCES, the
# `{"slots": []}` shape found by a 500, and the non-empty seed added after a
# review round found `/reset` on an empty slots file never exercises the
# real write-rename against the ProtectSystem=strict mount at all).
# The gate's traffic-counter directory exists before the broker starts, as
# the gate's tmpfiles.d entry makes it on a real host: the broker only reads
# it, and under ProtectSystem=strict it could not create it.
RUN mkdir -p /etc/branchleft /var/lib/branchleft/broker-slots /var/lib/docker/volumes \
 && /opt/branchleft/broker/node/bin/node /opt/branchleft/broker/proof/make-verify-key.mjs /etc/branchleft/broker-verify-key.bin /opt/branchleft/broker/proof/signing-key.bin \
 && chown root:broker /etc/branchleft/broker-verify-key.bin \
 && chmod 0640 /etc/branchleft/broker-verify-key.bin \
 && printf '{"slots": [{"host": "proof-leased.demo.trypublicpress.co.uk", "slot": "0", "gate": {"kind": "passphrase", "argon2idHash": "$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaA"}}]}' > /var/lib/branchleft/broker-slots/slots.json \
 && chown root:root /var/lib/branchleft && chmod 0755 /var/lib/branchleft \
 && install -d -o root -g root -m 0700 /var/lib/branchleft/demo-occupancy \
 && chown -R broker:broker /var/lib/branchleft/broker-slots \
 && mkdir -p /var/lib/branchleft/demo-gate \
 && install -d -o 1000 -g 1000 -m 0755 /var/lib/branchleft/demo-gate/traffic

# A tenant volume with content in it, laid out as Docker's local driver does
# (`<volume root>/<name>/_data`): the data volume of slot 0, whose name the
# wrapper derives from the slot (uid 30001 + 0). A plain file, a dotfile and a
# nested directory with a file inside it, so a reset has real entries to unlink
# and a subdirectory to remove, which is what a read-only volume root breaks.
RUN mkdir -p /var/lib/docker/volumes/ghost-demo-30001-data/_data/nested/deeper \
 && echo seeded > /var/lib/docker/volumes/ghost-demo-30001-data/_data/tenant.db \
 && echo seeded > /var/lib/docker/volumes/ghost-demo-30001-data/_data/.hidden \
 && echo seeded > /var/lib/docker/volumes/ghost-demo-30001-data/_data/nested/deeper/inner.txt

COPY services/broker/systemd/broker.env.example /etc/branchleft/broker.env
RUN chown root:root /etc/branchleft/broker.env && chmod 0600 /etc/branchleft/broker.env

COPY services/broker/systemd/branchleft-broker.service /etc/systemd/system/branchleft-broker.service
COPY services/broker/systemd/branchleft-broker.tmpfiles.conf /etc/tmpfiles.d/branchleft-broker.conf
RUN systemctl enable branchleft-broker.service

# The fixture's one service is the broker unit enabled above: healthy means
# systemd reports it active. This image runs as root on purpose, because
# systemd has to be PID 1 to be the thing under proof.
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=6 \
    CMD ["systemctl", "is-active", "--quiet", "branchleft-broker.service"]

STOPSIGNAL SIGRTMIN+3
ENTRYPOINT ["/lib/systemd/systemd"]

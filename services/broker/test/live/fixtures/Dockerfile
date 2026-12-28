# The "host" container for imagePush.live.test.ts: enough to run this
# service's own compiled receiver (Node), the real root-side wrapper
# (`demo-host/provision/branchleft_slot.py`, mounted in by the test) that
# actually calls `docker load`, and the `docker` CLI itself, talking to the
# daemon shared over a bind-mounted socket -- never a registry. Built once,
# locally, before the isolated no-egress network in the live test even
# exists; nothing about running a container from this image later needs to
# reach anywhere.
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a
# GNU coreutils, not busybox: the real wrapper runs
# `timeout --signal=KILL`, a long option busybox's `timeout` refuses, and
# production hosts (Debian) ship GNU coreutils.
# py3-yaml: the real wrapper does `import yaml` (production hosts ship PyYAML
# for Python 3), so the test container must provide it too.
RUN apk add --no-cache docker-cli python3 py3-yaml coreutils

# The host runs as a real, fixed, non-root account named "broker" (uid
# 10001), not as root. The real wrapper's own `pwd.getpwnam("broker")`
# ownership check then resolves to the uid that actually staged the file
# (the receiver runs as this same account), so the check runs unmodified
# and proves the same thing it proved as root. The Docker socket's group is
# added at `docker run` time by imagePush.live.test.ts, not as root.
RUN addgroup -g 10001 -S broker \
 && adduser -D -u 10001 -G broker -h /home/broker broker \
 && mkdir -p /home/broker

# The one fixed path `render_slot_sudoers.IMAGE_LOAD_INVOCATION` and
# `branchleft_slot.IMAGE_LOAD_PATH` both name -- baked into the image so it
# exists before `hostReceiver.mjs` ever stages a push there, and owned by
# the broker account that stages into it.
RUN mkdir -p /var/lib/branchleft-broker/image-tmp \
 && chown broker:broker /var/lib/branchleft-broker/image-tmp \
 && chmod 0755 /var/lib/branchleft-broker/image-tmp

USER 10001

# CON-14: the image declares a health check. It probes the receiver's own
# listening socket (the port the test sets, default 8099), so a host that
# died before listening reads as unhealthy rather than as a silent hang.
HEALTHCHECK --interval=5s --timeout=3s CMD node -e "require('node:net').connect(Number(process.env.PORT || 8099), '127.0.0.1').on('connect', () => process.exit(0)).on('error', () => process.exit(1))"

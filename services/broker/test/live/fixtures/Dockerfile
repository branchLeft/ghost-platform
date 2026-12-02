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
RUN apk add --no-cache docker-cli python3 coreutils

# This container has no `sudo` and runs everything as its one built-in
# `root`, so there is no separate unprivileged "broker" account here the
# way the sudoers CI job (`demo-host-sudoers-ci.yml`) creates a real one --
# aliasing the name to uid 0 lets the real wrapper's own
# `pwd.getpwnam("broker")` ownership check see a name that resolves to
# whichever uid actually staged the file (root, in this container), rather
# than this test needing its own copy of that check to skip. The check
# itself still runs unmodified; only the account this container calls it by
# is a root alias, not a code change.
RUN echo "broker:x:0:0:broker (root alias for this test image only):/root:/bin/sh" >> /etc/passwd

# The one fixed path `render_slot_sudoers.IMAGE_LOAD_INVOCATION` and
# `branchleft_slot.IMAGE_LOAD_PATH` both name -- baked into the image so it
# exists before `hostReceiver.mjs` ever stages a push there.
RUN mkdir -p /var/lib/branchleft-broker/image-tmp

# CON-14: the image declares a health check. It probes the receiver's own
# listening socket (the port the test sets, default 8099), so a host that
# died before listening reads as unhealthy rather than as a silent hang.
HEALTHCHECK --interval=5s --timeout=3s CMD node -e "require('node:net').connect(Number(process.env.PORT || 8099), '127.0.0.1').on('connect', () => process.exit(0)).on('error', () => process.exit(1))"

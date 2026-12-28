# demo_sidecar.py

## Overview

Called by a colour's unit (see `render_colour_units.md`), as root, installed
at `/usr/local/lib/branchleft/demo_sidecar.py`:

```sh
demo_sidecar.py start     <slot> <colour>   # ExecStartPost
demo_sidecar.py stop      <slot> <colour>   # ExecStop and ExecStopPost
demo_sidecar.py stop-ghost <slot> <colour>  # ExecStop and ExecStopPost, after stop
```

`start` runs one container, `demo-<slot>-<colour>-sidecar`, from the image
pinned in `DEMO_SIDECAR_IMAGE` (read from `/etc/branchleft/demo-sidecar.image.env`
by the unit), with `docker run --network container:<that colour's Ghost>`. It
runs as the router's uid (30008), read-only, all capabilities dropped,
`no-new-privileges`, never pulling, and opens no port: it listens on
`/run/sidecar/health.sock` inside the colour's own directory.

## What start mounts

- `<root>/<slot>/<colour>` at `/run/sidecar`, read-write. Nothing else of the
  socket tree: colour a's sidecar never sees `b/` or the slot directory.
- the drain-flag directory at `/run/drain`, read-only, with
  `DRAIN_FLAG_PATH` naming this colour's own flag.

`<root>` is `/var/lib/branchleft/demo-router`; `provision_socket_dirs.py`
creates it.

## What start refuses, creating nothing

- an image that is not `name@sha256:<64 hex>`: a tag can be moved after it
  was approved, a digest cannot;
- a slot or colour directory that is a symlink, missing, not owned by uid
  30008 or not exactly mode 0700;
- a Ghost that is not exactly one running container for this colour, found
  by its Compose labels (`com.docker.compose.project` set to `demo-<slot>`
  or `slot-<slot>`, and `com.docker.compose.service` set to `ghost-<colour>`),
  so the sidecar joins exactly one Ghost's network namespace.

## How Ghost is found and stopped

Both start and stop-ghost ask Docker for containers by those two labels, not
by a Compose file in the slot directory, and run in no working directory.
Slot 0's Compose project is `slot-0`; every other slot's is `demo-<slot>`.

`stop-ghost` finds every container for the colour in either project, running
or not, checks that each id is hex (refusing before it stops any), then runs
`docker stop <id>` for each, with no `-t`: the container keeps its own 60
second grace period, and the call is given 75 seconds. None found is success.
Both unit stop phases run it, after `stop`.

## When Docker restarts Ghost

Ghost's Compose service restarts by Docker's own policy, which the colour's
unit cannot see, and a restarted Ghost gets a new network namespace. The
sidecar is therefore started with `--restart on-failure` and
`EXIT_AFTER_GHOST_UNREACHABLE_MS=15000`: after fifteen seconds with nothing
answering on Ghost's address it exits non-zero, and Docker starts it again
into Ghost's current namespace (see `services/drain-sidecar/README.md`). The
colour reads 503 meanwhile, the safe state. `stop` removes the container
whatever state it is in, so a unit stop is not undone by the restart policy.
The behaviour comes with the pinned sidecar image: a host whose
`DEMO_SIDECAR_IMAGE` digest predates it ignores the variable.

## A failed start leaves nothing running

Once a container may exist, any failure (non-zero `docker run`, timeout,
interrupt) removes it before the error is reported, and the unit's
`ExecStopPost=` removes it again. `stop` treats an absent container as
success and a present one it cannot remove as a failure. `stop-ghost`
likewise treats no Ghost found as success.

## What it does not do

It does not fetch or load the image: `--pull never`, so the digest must
already be present on the host. Image delivery is tracked separately. It
does not touch the router, and nothing here is reachable from the router's
unit, which never sees the container runtime's socket.

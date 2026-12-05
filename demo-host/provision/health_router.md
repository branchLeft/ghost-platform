# health_router.py

## Overview

One router per slot, installed at `/usr/local/lib/branchleft/health_router.py`
and run by `branchleft-health-router@<slot>` (see `render_router_unit.md`).
It listens on the slot's one loopback health port (`10100 + slot`) and is the
only thing there. The edge's check is `GET /healthz` with
`X-Colour-Upstream: 127.0.0.1:<colour port>`; the router asks that colour's
drain sidecar over a unix socket and answers 200 only if the sidecar did. The
same port also relays that colour's `GET /metrics` (see "The metrics path"),
so the one health port carries the colour's version reading as well as its
health.

```text
edge -> 127.0.0.1:<health> -> router (uid 30008)
          header names a  -> <root>/<slot>/a/health.sock -> colour a's sidecar
          header names b  -> <root>/<slot>/b/health.sock -> colour b's sidecar
          anything else   -> 503
```

`<root>` is `/var/lib/branchleft/demo-router`.

## What is answered 503, and why

Every one of these is a state where a 200 could describe the wrong colour or
no colour, so none is repaired or guessed past.

- No `X-Colour-Upstream`, more than one, or a value that is not exactly one
  of this slot's two `127.0.0.1:<port>` upstreams. The value is looked up
  whole in a two-entry table; it is never split, joined or turned into a path.
- A socket path on which any link is not what the router trusts: root, slot
  or colour directory that is a symlink, not a directory, not owned by the
  router's uid or not mode 0700; the root, or the directory holding it,
  writable by anyone but root or the router (whoever can write either can
  rename the router's directory); the socket not a socket (a symlink counts) or not owned by the
  router's uid. Checked on every request, never cached.
- A socket that is missing, refuses the connection (a stale file from a
  stopped sidecar), does not finish connect, send and the status line within
  1.5 s in total (a peer dripping a byte at a time is cut off at the same
  moment as a silent one), or answers something that is not an HTTP status
  line.
- A sidecar status other than 200.

A path other than `/healthz` and `/metrics` is 404, compared whole: a query
string, a trailing slash or another case is a different path. Only `GET` is
served.

## The metrics path

`GET /metrics` with the same `X-Colour-Upstream` header asks the same colour's
sidecar for `GET /metrics` over the same verified socket and answers with the
sidecar's text, unchanged, as `text/plain; version=0.0.4`. That text is the
colour's `drain_sidecar_drained`, and, for an undrained colour,
`drain_sidecar_ghost_version_info` and `drain_sidecar_version_match`. It is how
the portal's collector (`portal/host/branchleft-health-collect.py`) reads a
tenant's Ghost version and whether it is the intended one, with no port of
its own and no sidecar published outside its colour.

The path has every refusal `/healthz` has (the header, the socket and its
directories, the sidecar's status), and answers 503 with a fixed body and none
of the sidecar's text for each. Beyond them, an answer is relayed only when it
is one plain, complete text:

- the sidecar's status is 200 (a drained colour answers `/metrics` 200 with its
  drain flag, which is the point of reading it);
- no `Transfer-Encoding` or `Content-Encoding`, and a `Content-Length`, if
  given, equal to the body that arrived;
- the head is within 4 KiB and the body within 16 KiB (the collector's own
  limit), never cut to fit;
- the body is UTF-8.

The whole exchange has 3.5 s, not 1.5 s: a sidecar waits for its probe of
Ghost (2 s by default) before it answers `/metrics`. The collector gives up at
5 s. The router never reads, parses or adds to the text; what it means is the
collector's and the portal's to decide, and a text that is not a sidecar's is
refused there.

A tenant host's health router answers the same two paths on the tenant's health
port (`app_host_port + 2`) with the same header, so the collector reads a tenant
host the way it reads a slot.

## How the check and the connect stay one

Each directory is opened once with no symlink followed, the next one
relative to it (the parent of the root first, then the root, the slot and
the colour), and every check runs on the open descriptor. The connect goes
through the colour directory's descriptor (`/proc/self/fd/<n>/health.sock`),
so renaming or replacing any directory between the check and the connect
cannot send the router to a different socket. The descriptors close when the
check ends. On a machine without `/proc` (a developer's laptop) the plain
path is used; the router only runs on the Linux demo host.

## Connection cap

At most 32 client connections are in flight at once. One past the cap is
answered 503 on the accept path and closed, with no thread started, so a
flood of idle connections to the health port cannot grow the router's
threads without bound. The edge reads that 503 as unhealthy, like any other
refusal here. A client that holds a connection without sending a request is
dropped after 3 s.

## What it never does

It holds no state, so a colour's start, stop or failure cannot leave it
wrong: with both colours down every check is 503, the same answer the edge
already treats as unhealthy. It opens no port but the health port, makes no
outbound connection but the two sockets, and has no access to the container
runtime's socket (the unit hides it).

## Drift guards

Ports, header name, address and the slot and colour tables are duplicated
from `render_demo_edge.py` and `render_slot_sudoers.py` because this file
runs alone. `test_health_router.py` fails if any copy drifts.

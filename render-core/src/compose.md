# compose.ts

## Two services, not one

`TenantDescriptor.ports` is a `PortTriple` rather than a single port because
two Ghosts run over one database, so blue/green applies everywhere, demos
included. Every kind gets a colour pair (`ports.a`,
`ports.b`) so a reconciler can start the new colour, verify it and only then
retire the old one — this module renders both services from one descriptor
rather than one service per render call, so a single `render()` output is a
complete, swappable stack.

`ports.health` is not a Compose port at all: the drain-flag health sidecar is
a separate, already-shipped process the edge probes directly, not a service
this file defines.

## Demo bind address

A demo binds to loopback, never `appHostIp`. Publishing the slots on a
non-loopback address would put every demo's Ghost on the shared demo host's
network, around the gate. A paying tenant keeps publishing on `appHostIp` —
`infra/tenant`'s existing, unchanged posture, needed because a tenant's app
host and edge host are different machines reached over the private network.
A demo's broker, edge and Ghost all run on the same host, so loopback is both
sufficient and the thing that keeps every demo's Ghost from being reachable
at all except through the gate (and the broker's own `adminApi.configure`
call, `services/broker/src/app.ts`, which is itself a loopback call for
exactly this reason).

## The mail network

With mail enabled, both colours join two networks: the stack's own `default`
network, which carries their published port as before, and the host spool's
internal network for this tenant (`spool.ts#mailSpoolNetworkName`). The mail
network is `external` here because the spool's own stack creates and owns it.
So a Ghost started before its host's spool fails to start, rather than
starting with nowhere to send mail. `default` has to be named once any
network is listed, or Compose drops it and the published port with it.

## The metrics volume

A paying tenant mounts a third named volume, `ghost-<slug>-metrics`
(`naming.ts#metricsVolumeName`), read-write at `/var/lib/ghost/metrics` in
both `ghost-a` and `ghost-b`, and declares it `external`. It is the
directory the scanning adapter writes its Prometheus textfile into
(`environment.md#scanner-metrics-export`). The container root is read-only,
so the adapter needs a writable mounted volume to write at all. It is a
named volume of the tenant's own, never a shared directory and never a host
path: a shared directory would let one tenant overwrite another's file, and
`assertRuntimePosture` refuses a host path.

The tenant writes the volume and the host only reads it. A demo mounts
nothing there: the condition is `kind !== 'demo'`, the same one that
selects the object-storage environment that names the file.

**Rollout hazard.** The volume is `external`, so on a host where it does not
exist Compose refuses to start the stack. Before a render containing this
volume is deployed to a host, run `app/provision/provision_tenant_volume.py`
again for each existing tenant on it. The script is idempotent and creates
only the missing volume. The tenant image must carry the adapter's
unique-temporary-name write (`adapters/scanning-storage/src/metrics.md`) with
or before that render, because both colours now write into one directory.

## The verdict volume

When the descriptor names the production verdict source
(environment.md#verdict-source), both colours mount a fourth named volume,
`ghost-<slug>-verdict` (`naming.ts#verdictVolumeName`), **read-only** at
`/var/lib/ghost/verdict`, and declare it `external`. The slot's verdict host
end creates its unix socket there, and the scanning adapter dials it.

Read-only is enough to dial: connecting to a unix socket needs write
permission on the socket file, which a read-only mount does not remove. It
stops Ghost replacing the socket or writing anything beside it. One volume
per slot, never shared, so one slot cannot ask or answer through another's
channel.

What runs the host end is the verdict host sidecar, below. What creates the
volume is not in this module. With the switch off, nothing here changes and
every golden is byte-identical.

## The verdict host sidecar

With the same switch on, the stack carries a third service, `verdict-host`,
beside `ghost-a` and `ghost-b`, rendered whichever colours are (both colours
use it, and a one-colour render must not remove it as an orphan). It runs the
same digest-pinned `${IMAGE}` as Ghost, with its own `entrypoint`
(`VERDICT_HOST_ENTRYPOINT`), because the image's own entrypoint starts Ghost.

**The network deny.** The sidecar has no network: `network_mode: none`, and no
`networks` key beside it. Its container has a loopback interface and nothing
else, so it has no gateway, no address on any bridge and no route off the
machine: a connect to the host-gateway address, to the default bridge's gateway
or to a public address fails with "network unreachable". The in-process egress
guard (`adapters/scanning-storage/verdict-host/verdict-host.md`) is only a
guard; this is the control that does not depend on the process's own code.

An `internal: true` bridge network was the first design and is refused. It
removes the route off the host but not the host: Docker still gives the host the
bridge's first address, and it answers a connect from the container, so any
service on the app host that listens on every address (sshd, for one) is
reachable from the sidecar, and the app hosts' own firewall covers only the mail
spool's bridge. Docker's isolated gateway mode on the bridge (Docker Engine 28.0
and later) would remove that address, but `none` needs no minimum version and
leaves nothing to answer, so it is the one used. The host end needs no network:
its inbound end is a unix socket in its own hop subpath (`#the-hop-socket`),
which `none` leaves. No Ghost service shares the sidecar's namespace: Ghost
reaches the host end by the verdict socket, not a network.

**The rest of the posture.** No published port and no `expose`. `read_only`,
`init`, `cap_drop: [ALL]`, `no-new-privileges`, a numeric `user`, a `/tmp`
tmpfs, and limits of its own (`VERDICT_HOST_LIMITS`: a small queue process,
not a Ghost) with swap bounded and logs bounded. The healthcheck asks whether
the socket exists. `assertRuntimePosture` holds the sidecar to all of it, and
refuses one with a port, with any `networks`, `links`, `dns` or `extra_hosts`,
or with a `network_mode` other than `none`; a Ghost service that sets any
`network_mode` at all (which would put it in the sidecar's namespace); a verdict
volume declared or mounted with no sidecar to make the socket; Ghost mounting
the verdict volume without `:ro`; and any Ghost service that holds a `group_add`
or mounts the hop volume (`#the-hop-socket`).

**Identity.** The sidecar runs as `user: "<uid>:<uid>"`, the slot's own uid,
and is given `VERDICT_HOST_SOCKET_UID` and `VERDICT_HOST_SOCKET_GID` of the same
value. The host end makes its socket as itself, refuses to start as any other
user or group, and reads the socket back to check its owner
(`adapters/scanning-storage/verdict-host/verdict-host.md#the-local-socket`).

**Volumes.** The verdict volume read-write (the host end creates the socket;
Ghost still mounts it read-only), a second external volume,
`ghost-<slug>-verdict-journal`, for the queue journal and metrics textfile, and
the machine's hop volume at its own subpath (`#the-hop-socket`). Only the
sidecar mounts the journal and the hop volume.

**Not here.** A uid of its own for the sidecar and a group Ghost shares for the
socket are the per-slot socket identity's. The verify key file is the
descriptor's, and the host end refuses to start without it. The image does not
yet carry the host end at `VERDICT_HOST_ENTRYPOINT`. Until both exist the
sidecar does not start, which is why the descriptor switch stays off. The proof
that an outbound connect fails is `test/verdict-host-network.test.ts`.

## The hop socket

The inbound end of the verdict host end is a unix socket, not a port. The
listener on the machine (a later part) reaches it through the machine's hop
volume, and no site's container does.

- **One volume per machine.** `verdict-hop` is one external volume, created by
  the machine's set-up. Each slot's sidecar mounts only its own subpath,
  `slot-<uid>`, at `/var/lib/verdict-hop`, read-write. It creates its socket
  there as `inbound.sock`. No other subpath of the volume is mounted into
  anything this render produces.
- **One group per machine.** The sidecar is given the machine's hop group as
  `VERDICT_HOST_HOP_GID` and as its only supplementary group (`group_add`). The
  host end reads the socket back and refuses to start unless its owner is the
  slot's uid and its group is the hop group, so the group must come from the
  directory (the set-up's own check).
- **Given, not defaulted.** `RenderOptions.verdictHopGid` supplies the group.
  It is required when the descriptor names the production verdict source, and
  a render without it fails. There is no default group.
- **Ghost has none of it.** No Ghost service mounts the hop volume or holds a
  `group_add`. Only the sidecar does.
- **No network change.** The sidecar keeps `network_mode: none`. A socket is a
  file, not a route.
- **The mount's shape.** Compose's long syntax with `volume.subpath` is the one
  volume form `assertRuntimePosture` admits, and only for the sidecar's own uid.
  Whether Docker creates a missing `slot-<uid>` directory is not verified here;
  the machine's set-up is to create it.

Tests: `test/verdict-hop-mount.test.ts` (each widening refused, red, and the
render green), `test/verdict-host-sidecar.test.ts`.

## The stop grace period

Each Ghost service sets `stop_grace_period` to `GHOST_STOP_GRACE_PERIOD`
(60 seconds). Without it Docker waits 10 seconds after SIGTERM and then sends
SIGKILL, which can cut a send batch in half. The value is provisional: the
issue names no batch duration, so 60 seconds is an assumption, six times
Docker's default. The two-instance harness measures the real batch, and that
measurement replaces this constant.

`assertRuntimePosture` refuses a Ghost service without a whole-seconds
`stop_grace_period`, so dropping the line fails the render rather than
shipping a stack that is killed mid-batch.

Every tenant rendered by this module gets the setting: the entry and
professional tenants, tenant zero, and each demo slot. The mail spool is not
a Ghost service and keeps its own stop behaviour.

## One running colour

`activeColour` (`'a'` or `'b'`) is an optional input. When present, the
document carries only that colour's Ghost service; the idle colour is omitted
outright, not parked behind a Compose profile, because a profile still leaves
the service one flag away from starting beside the other. The shared volumes,
the mail network and every posture control are unchanged. When absent, the
output is byte-identical to a render that never knew the option, which is what
every existing golden pins.

The option is deploy-time state, so it is an input to `render()` (a fourth
argument, `{ activeColour }`) rather than a descriptor field: the descriptor
stays the tenant's desired state and the broker's request schema does not
change. A value other than `'a'` or `'b'` is refused with a named error.

Why it makes one Ghost run at a time: the generic unit runs
`docker compose up -d --remove-orphans --wait` with no service name. On a
one-service document that starts the named colour and stops and removes the
other colour's container as an orphan, with no change to the unit.

What this does not do: it does not refuse a second simultaneous start. That
refusal is the broker's apply step, which is not built here. A caller that
names a service on the command line (the demo host's per-colour drop-ins run
`up -d --wait ghost-<colour>`) must keep rendering both colours.

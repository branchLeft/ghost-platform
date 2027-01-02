# spool.ts

## Overview

LLD-6 §03 puts exactly one mail spool on every tenant host and demo host. It
is the queue Ghost hands mail to on both of its paths, and it never dials out.
ops1's collector drains it and submits what it drains to mx1. This module
renders that spool as its own Compose stack, run by the same
`branchleft-compose@` template as every other stack on the host. The stack is
`mail-spool` on the demo host and `mail-spool-for-all-tenant-sites` on the customers' host
(see the two host forms below). The service is `mail-spool` in both, because
each site calls it by that name.

The spool is per host, not per tenant, so `render()` (one descriptor, one
tenant) does not emit it. `renderMailSpoolStack` takes the uid of every tenant
or demo slot on the host instead, the same fleet-level shape as
`renderDrainList`.

What it does not touch: mx1, its shim and the blog's mail path. The blog keeps
sending through mx1's shim. Nothing here renders anything for mx1.

## One network per tenant

Each tenant (or demo slot) gets its own internal network,
`branchleft-mail-<uid>`. That tenant's Ghost colours and the spool are on it,
and nothing else is. A single network shared by every tenant would let one
tenant's Ghost open connections to another tenant's Ghost, which the host's
policies otherwise prevent. One network per tenant keeps that boundary, and
the spool, which routes nothing between its interfaces, is the only thing two
tenants' networks have in common.

Every one of these networks is `internal: true`. Docker gives an internal
network no gateway, so the spool's SMTP front door and API have no route off
the host through any network a tenant can reach. The spool stack owns and
creates them, and each Ghost stack names its own one as `external`, so a
Ghost whose spool stack is not up fails to start rather than starting
without mail.

The network is keyed on the uid, never the slug: a demo's slug changes every
lease, and its slot's uid does not.

## The two host forms

A host gets one of two forms of this file, chosen by `MailSpoolStackArgs.form`.
Absent is `demo`, so every call that existed before the field renders the same
bytes. The demo host's file is `render-core/test/golden/mail-spool-compose.demo1.yml`.

- **`demo`** (the demo host). Each slot's network is `internal: true` and takes
  its addresses from Docker's own pools. The drain token is
  `SHIM_DRAIN_TOKEN_SHA256`: the SHA-256 of the token, written into
  `/etc/branchleft/mail-spool.env` by that host's delivery.
- **`customer`** (the customers' host, `render-core/test/golden/mail-spool-compose.appt1.yml`).
  Its stack is `mail-spool-for-all-tenant-sites`: the Compose project name, the directory, the
  `branchleft-compose@` unit and the env file all take that name, because the
  demo role already owns the `mail-spool` paths and a path has one writer. The
  file lists every slot number from `MAIL_SPOOL_CUSTOMER_FIRST_UID` (30000)
  to `MAIL_SPOOL_CUSTOMER_LAST_UID` (30063), each network `internal: true` with a
  fixed `/29`. The drain token is `SHIM_DRAIN_TOKEN_SHA256`: the SHA-256 of the
  token, written into the host's root-owned env file by the host's delivery.
  The token itself is never on this host.

The customer range is a function of the slot number alone, so a network never
moves when the list changes: 30000 gets `10.231.204.0/29`, 30001 gets
`10.231.204.8/29`, and so on up to 30063 at `10.231.205.248/29`. The 64 blocks
fill `10.231.204.0/23` (`MAIL_SPOOL_CUSTOMER_RANGE`) exactly; the range is
`mailSpoolCustomerSubnet(uid)`.

Why a fixed range: Docker's own default pools (172.16/12, 192.168/16) end at
about 30 networks, so auto-assigned pools cannot give 64 slot networks.

A number is never used twice. The renderer refuses a number outside 30000 to
30063, a number listed twice, and any list that is not all 64 numbers. The
posture check refuses a customer network with no range, a range that is not
the one its number gives, a range outside `10.231.204.0/23`, two ranges that
share an address, a slot number with no network, and a network that is not
internal.

## The drain port

ops1's collector reaches the spool through an SSH local forward it dials,
which lands on the spool's port on the host's loopback (LLD-6 addendum
`06a-ops1-reaches-spools.md` in the operations records, the owner's ruling on
ops1's tunnel). That note requires the drain listener to be bound to
`127.0.0.1`, never a public or wildcard address. So the spool publishes
exactly one port, `127.0.0.1:<drainPort>:8081`, and the posture check refuses
any other.

The drain handover has a listener of its own. Inside the container the mail API
listens on 8080 (`PORT`), which every tenant network reaches, and serves no
`/drain` route: it answers 404 whatever token a caller holds. The drain
handover listens on 8081 (`SHIM_DRAIN_PORT`) and is the port that is published.
The posture check refuses a spool with no `SHIM_DRAIN_PORT`, with either port
set to anything but its constant, or that publishes the mail API port, because
each leaves `/drain` on the listener the tenant networks reach. The shim
itself refuses to start with `SHIM_DRAIN_PORT` equal to `PORT`.

The drain listener binds one address, never every interface: `SHIM_DRAIN_HOST`,
which is rendered as `MAIL_SPOOL_DRAIN_ADDRESS` (`10.231.200.2`), the spool's
fixed address on the drain network. The shim refuses to start with
`SHIM_DRAIN_PORT` set and no host, and refuses a hostname or a wildcard. So the
drain listener is not reachable on a tenant network's address for the spool at
all, whatever the drain token. It cannot bind loopback: Docker forwards the
published port to the container's address on the one non-internal network, so
the listener must bind that network's address, which is why that address is
fixed (see the next section).

Rollout order matters. A shim image from before this change ignores
`SHIM_DRAIN_HOST` and still listens on every interface, so rendering the host
for it breaks nothing and fixes nothing; a shim image from after it, run from a
file with no host, refuses to start. The rendered file and the image digest
therefore move together, in one gated apply.

## The outcomes route

The shim serves `POST /drain/outcomes`, where the collector reports recipients
it dropped, only when `SHIM_DRAIN_OUTCOMES` is the string `true`
(`env.SHIM_DRAIN_OUTCOMES === 'true'`); with it unset the route answers 404 and
the collector's reports are inert. It is opt-in, because most hosts have no
Sweego tenant and an always-on key would change every reviewed spool file.

- **Opt-in.** `MailSpoolStackArgs.drainOutcomes` is `true` to render
  `SHIM_DRAIN_OUTCOMES: 'true'` straight after `SHIM_DRAIN_HOST`. Absent or
  `false` renders nothing: the file is byte-identical to the one an earlier
  release rendered (`test/spool.outcomes.test.ts` against the committed golden).
- **Who sets it.** The spool is per host and takes no descriptor, so the caller
  asks `mailSpoolNeedsDrainOutcomes(mails)` with the `mail` of every descriptor
  on the host: true when any of them routes through Sweego (`mailRouteOf`),
  false for an empty list and for `mx1` or route-less specs.
- **Exactly `true`.** The value is a quoted string, never a YAML boolean, and
  `True`, `1` and `yes` leave the route off while looking as if it were on. A
  non-boolean `drainOutcomes` is refused by `renderMailSpoolStack`.
- **Out of scope.** mx1's shim environment is rendered by a script on mx1, which
  this package does not touch.

## The drain network

Docker publishes no port for a container whose only networks are internal,
so the published drain port needs one network with a gateway. That network
is `branchleft-mail-spool-drain`, and it is constrained three ways:

- its bridge interface is named `br-mailspool`, so a host policy can match it
  by name. On demo1 it is inside the existing `br-+` egress policy
  (`demo-host/provision/branchleft_demo_egress.py`), which refuses every
  connection a bridged container opens off its own bridge.
- IP masquerade is off, so a packet the spool sends towards the gateway
  leaves with a container address nothing outside the host routes back to.
- no tenant's Ghost is on it.
- it has one fixed pool: subnet `MAIL_SPOOL_DRAIN_SUBNET` (`10.231.200.0/29`),
  gateway `MAIL_SPOOL_DRAIN_GATEWAY` (`.1`), and the spool pinned to
  `MAIL_SPOOL_DRAIN_ADDRESS` (`.2`) by `ipv4_address`. The range is outside
  Docker's default pools (172.16/12, 192.168/16) and the estate's 10.20.1.0/24.
  The mail gate's own network (`scripts/mail-gate`) uses a different subnet on
  purpose.

The service's `networks` is therefore a map, not a list. A tenant network's
entry is `aliases: [mail-spool]`, the name Ghost already resolves (Compose adds
it anyway); the emitter cannot write an empty mapping, so an entry needs a
value.

On an app host, which has no equivalent of demo1's egress policy, the
"no route off the host" property for this one network rests on a host rule
outside this package. That host's spool must not be delivered without it.

## The posture check

`assertSpoolPosture` re-reads the rendered document, the same pattern as
`compose.ts`'s `assertRuntimePosture`, and `renderMailSpoolStack` runs it
before returning. It refuses:

- any network other than the drain network that is not `internal: true`, or
  that the file does not own;
- a missing `networks` list (Compose would join the default network, which
  has egress);
- `enable_ipv6` on any network the spool joins, anything but absent or a
  literal `false`: the routing reasoning and the host's drain-bridge egress rule
  are about IPv4, and an IPv6 network is a route they do not cover;
- the drain network without its fixed bridge name or with masquerade on;
- the drain network without exactly the fixed ipam pool above;
- any port other than the one loopback drain port, and any `expose`;
- `/drain` on the listener the tenant networks reach: a missing or altered
  `PORT` or `SHIM_DRAIN_PORT`, or the mail API port published;
- a drain port with no `SHIM_DRAIN_HOST`; a wildcard host (`0.0.0.0`, `::`, any
  all-zero spelling); any host other than `MAIL_SPOOL_DRAIN_ADDRESS` (an exact
  match, so no copy of the shim's own address classifier is needed); and a
  service `ipv4_address` on the drain network that is missing or differs from
  `SHIM_DRAIN_HOST`;
- `SHIM_DRAIN_OUTCOMES` as anything but the string `true`; and, when the
  caller states whether the host needs it, a file that disagrees (the variable
  missing when asked for, present when not);
- the drain token as anything but its form's `${VAR:?...}` reference: the
  both forms carry `SHIM_DRAIN_TOKEN_SHA256` alone, so the plain
  `SHIM_DRAIN_TOKEN` is refused on either form, and so is a file with both
  or neither;
- on the customer form, a slot network with a missing, altered or overlapping
  range, a range outside `10.231.204.0/23`, and a slot number with no network;
- an ephemeral queue, an overridden SMTP bind, an image not pinned by digest,
  any mount but the spool's own data volume;
- the usual runtime hardening missing (`read_only`, `init`, `cap_drop`,
  `no-new-privileges`, limits).

## What Ghost is given

`environment.ts` points Ghost at the spool from the constants here, so the two
cannot disagree: the bulk sender's Mailgun base URL is `MAIL_SPOOL_BASE_URL`,
and a `queue` transport's SMTP host and port are `MAIL_SPOOL_SERVICE` and
`MAIL_SPOOL_SMTP_PORT`. The SMTP username is the tenant's credential domain
(its own sending domain, or `slot-<uid>.<demoMailDomain>` for a demo slot; see
mail.md#credential-domain) and the password is the same per-tenant key the
bulk path already uses, which is how the spool's SMTP front door authenticates
a submitter.

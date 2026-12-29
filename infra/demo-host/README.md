# infra/demo-host

One Pulumi program, one stack (`branchleft-ghost-platform-demo-host/production`),
for the demo host `demo1` in the `branchLeft demos` Hetzner project: the
server, its primary IPv4 and IPv6, and its firewall. Nothing here installs the
broker, the slots, the demo edge or the container egress policy; those reach
the host over SSH from edge1.

On a push to `main`, `infra-demo-host-ci.yml` plans this stack and skips its
apply job when the plan changes nothing, so no `production-demo-host` approval
is asked for a no-op push. A change to this README alone is such a push, since
it sits under the trigger path and changes no resource. Pull requests run only
the typecheck and unit tests. The apply job is skipped only when the plan
changes no resource and no stack output, so a README-only push is the check.

## Why its own stack, and not `infra/hosts`

A Hetzner token has full power over its project. `infra/hosts` runs with the
estate project's token, so a `demo1` declared there would be created inside
the estate project. The demos project gets its own stack and its own token.

## Why not `@branchleft/hetzner-host`'s `Host`

`Host` attaches every host to the estate network, opens SSH to the internet
and installs a CI deploy account. demo1 needs none of those: networks do not
span projects, its SSH is open to edge1 alone, and nothing deploys to it from
CI. The program keeps `Host`'s create-time decisions instead:

- the firewall is declared on the server, the only form in effect from first
  boot;
- the primary IPs are their own resources with `autoDelete: false`, so the
  address survives a rebuild of the server;
- delete and rebuild protection are on;
- `userData`, `image` and `sshKeys` are in `ignoreChanges`, because the
  provider treats each as replacing.

## The firewall (`firewall.ts`)

Exactly four inbound rules, three from the owner's ruling of 2026-09-28 and
the metrics port added for monitoring:

| Port | Source | Why |
|---|---|---|
| 22/tcp | edge1's public IPv4, `/32` | The owner reaches demo1 by jumping through edge1. ops1 has no public address and leaves through edge1's NAT, so its SSH tunnel to the broker arrives from the same address. |
| 9100/tcp | edge1's public IPv4, `/32` | The host's metrics. ops1 has no public address and is scraped through edge1's NAT, so the source is the same address as SSH. The exporter serves TLS and accepts only a client certificate signed by the estate's monitoring CA; that certificate check is the control, the firewall narrows who can try. Never open to anywhere. |
| 80/tcp | anywhere | The demo edge: HTTP-01 and the redirect. |
| 443/tcp | anywhere | The demo edge. |

Nothing else: no ICMP and no UDP 443 (Caddy falls back from HTTP/3 to TCP).
There are no outbound rules. Hetzner switches a firewall to default-deny
outbound as soon as it carries one outbound rule, and the host has to keep NTP
and its security updates. Container egress is denied on the host instead, by
`demo-host/provision/branchleft_demo_egress.py`.

edge1's address is read from the estate stack's applied `edge1PublicIpv4`
output rather than configured. A hand-copied value would go stale unnoticed.
The output is read only when this stack runs, and CI runs it only when
`infra/demo-host/**` changes. So if edge1's address ever changed, demo1's rule
would stay stale, and the owner and ops1 would be locked out, until the next
apply of this stack corrects it. edge1's primary IP survives a server rebuild,
which keeps this unlikely. `edge1SshSource` accepts one public dotted-quad IPv4 address
only. It refuses a CIDR, IPv6, private, loopback, link-local, CGNAT,
documentation and multicast addresses, each of which is a plausible wrong
value to wire here.

## The project guard (`projectGuard.ts`)

It passes only when the token can see `project-marker-demos` and cannot see
any other project's marker or hosts. Both halves are needed:

- **Its own marker.** Before its first apply the demos project holds no
  server, and neither do tenants, dns, backup or demo-dns. A check that only
  rules other projects out passes all five alike, and the wrong one gets a
  clean create of demo1. The marker firewalls come from shared-infra's
  `hetzner/RUNBOOK-seven-projects.md`.
- **No other project's marker or host.** A marker is only a firewall, and a
  copy of it in the wrong project would pass the first half alone.

Every resource awaits the guard, so a wrong token plans no Hetzner resource at
all. `index.guard.test.ts` proves that through the program. The inventory is
duplicated from shared-infra's `hetzner/projects.ts`, because
`@branchleft/hetzner-host` does not export it, and the two must match.

## First-boot user-data (`cloudInit.ts`)

It is deliberately almost empty. It sets the host's name and closes SSH to
passwords, and does nothing more. Hetzner refuses user-data over 32 KiB, and
the demo host's provisioning scripts come to about twice that, so they cannot
ride here. Cloud-init runs once, and everything that must stay true over the
host's life is delivered afterwards over SSH and can be re-run. The tests hold
the document under a quarter of the limit.

## Operating it

State is in the same Hetzner Object Storage bucket as every other Hetzner
stack. The stack config carries no salt and no token (PUL-12). The owner sets
up the token, the passphrase and `stack init` by hand. The first apply then
runs from CI after merge, held for approval by an environment gate (`production-free` for a plan the
spend gate calls free, `production-demo-host` otherwise).
Pull requests run typecheck and unit
tests only (`.github/workflows/infra-demo-host-ci.yml`), and no cloud
credential touches PR code.

## Rolling back

A push to `main` applies its head. To apply an older commit on purpose, dispatch
`infra-demo-host-ci.yml` from `main` with the full sha of a commit that is on `main`:

```bash
gh workflow run infra-demo-host-ci.yml --ref main -f commit=<SHA> -f allow-older-commit=true
```

or use the Run workflow button with `main` selected and the same two inputs. The
plan and apply run on that commit only, and the apply still waits for its
environment's approval (`production-free` or `production-demo-host`). It refuses
to run unless the plan and the apply name the same commit.

A rollback does not last by itself. A deploy of `main`'s head that is still waiting, or is
re-run later, puts the rolled-back change back. Reject or cancel any waiting deploy first,
do not re-run one afterwards, and revert the change on `main` before the next merge.

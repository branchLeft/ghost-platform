# test-demo-mail-spool.sh

## What this proves

LLD-6 §03: the demo host runs one mail
spool, a slot's Ghost submits to it on both paths, it has no route off the
host, and its queue survives a reboot. The proof runs the stack
`render-core` renders (`renderMailSpoolStack`) in a privileged
Docker-in-Docker stand-in named `demo1`, with the real
`branchleft_demo_egress.py` policy applied, installed the way
`ghost-platform-docs/demo-host-mail-spool-runbook.md` installs it.

Asserted, each from inside a container rather than from the Compose file:

- control first: a container of the spool's image on an ordinary bridge reaches
  the outside, so the probe can see a route when there is one
- the spool cannot open a TCP connection to a host outside, nor to a service on
  its own host
- a slot's Ghost network, being `internal`, gives the Ghost no route off the host
- Ghost's SMTP path and its Mailgun-shaped path are each accepted, and the
  queue's `mailgun_shim_undrained_recipients` reads 2
- the two messages drained are the two that were sent: each subject carries a
  marker unique to the run, `drainack.js` prints every subject it is handed
  before acking it, and that set must equal the two sent subjects, so a dropped
  message replaced by another cannot keep the count at 2
- with the spool stopped, both paths raise an error in under 3 seconds; with it
  frozen (`docker pause`, sockets still held) both paths raise only when the
  client's own timeout fires. In neither case does a message appear or vanish
  from the queue
- the drain and ack run inside the spool's container (`drainack.js`, the same
  block the delivery runbook runs, its bearer passed in the exec's environment
  and never the container's, which holds only the token's hash), and the queue
  then reads 0. The drain
  listener binds the one address `SHIM_DRAIN_HOST` names, not loopback, so the
  probe dials that address and port from the container's own environment
- `GET /drain` on the mail API listener a slot's Ghost reaches answers 404
- the drain port is published on `127.0.0.1` only (from the drain listener's own
  container port), and refuses a caller with no token
- after `docker restart` of the whole stand-in (dockerd included, the policy
  re-run as the boot unit does), the spool is healthy, still holds both
  messages, and still cannot reach the outside

## Running it

`./scripts/test-demo-mail-spool.sh` must exit 0. It needs `pnpm install --frozen-lockfile && pnpm run
build` in `render-core` first, and creates only containers and a network under
one prefix. `SABOTAGE=open-route`, `SABOTAGE=no-spool` and
`SABOTAGE=wrong-message` each must exit 1.

## Sabotage

Each run must exit non-zero, and CI also checks that the named assertions are
the ones that failed, so a crash cannot pass for a red.

- `SABOTAGE=open-route` turns masquerade on for the spool's drain network (the
  render-level control turned off) and removes the egress policy's jump from
  `DOCKER-USER`. Either alone leaves the other layer holding; together they open
  a real route, so it takes both. The no-route assertions must fail.
- `SABOTAGE=no-spool` stops the spool just before Ghost submits. Both
  "accepted" assertions and the "queue holds both messages" assertion must fail.
- `SABOTAGE=wrong-message` sends the bulk message under a different subject.
  The count still reads 2, so only the identity assertion may fail.

## Limits

- The spool image is pulled by digest from GHCR by the stand-in host, as the
  real host will. `SPOOL_IMAGE` overrides the pin. The package is private, so
  the script needs `GHCR_USER` and `GHCR_TOKEN` (a token with `packages: read`)
  in its environment and refuses to start without them. It sends the token to
  the stand-in host's `docker login` on stdin, pulls, then logs out; the
  token is never an argument, never echoed and never written to a file in the
  repository. A refused login or pull stops the run with a `FAIL:` line.
  The workflow passes the run's own `GITHUB_TOKEN`.
- The spool's pin may be `name@sha256:<digest>` or `name:<tag>@sha256:<digest>`;
  the proof pulls and runs it by the digest either way. When the spool does not
  come up healthy, the script prints the container's state and log before it
  exits, and it prints the drain probe's output, and the spool's log when that
  probe fails, so a red run says why.
- Docker-in-Docker is not demo1: its kernel, its systemd units and its
  Hetzner firewall are not exercised. The runbook's read-backs on the real host
  are the proof that it holds there.
- Docker's embedded DNS resolver runs in dockerd, outside the FORWARD policy.
  The proof observed the spool resolving a public name through it. That is a
  name-lookup channel off the host that the egress policy does not fence; the
  script reports it but does not assert on it, and it is filed as its own item.
- The client is a Python script, not Ghost. It proves what the spool does with a
  well-formed submission on each path. It does not prove Ghost's own transport
  configuration: the nodemailer options Ghost builds from `mail__options__*`,
  the Mailgun client's base URL handling, or any timeout Ghost applies. Those
  are proved only by a run against a real Ghost.
- A down or hung spool is measured from the stand-in client. Ghost awaits a
  transactional send inside the reader's request. The rendered Ghost environment
  now sets explicit connection (5 s), greeting (5 s) and socket-idle (10 s)
  timeouts for a spool, and this proof does not exercise them; only a run
  against a real Ghost does. The 6 second timeout above is the stand-in's own.

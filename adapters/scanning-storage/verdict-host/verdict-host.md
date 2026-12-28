# The verdict channel host end

## What it is

A small process on a demo or tenant host. The scanning decorator writes PDQ
hashes to it over a local unix socket (`../src/verdict-socket.md`). The safety
service, which holds the hash-source credential, reaches it over a second unix
socket, the inbound hop socket, through the machine's listener. **The host
answers; it never calls.** The wire contract is `docs/verdict-channel.md` in
`branchLeft/content-safety`, version 1, and this process implements its host
side.

```
decorator --local socket--> [ local socket | queue (journal) | inbound hop socket ] <--listener-- safety service
```

Start it with `node verdict-host/main.js`. Settings come from the environment,
read once at start; a missing or malformed value stops the process with a
message naming the variable.

| Variable | Meaning |
| --- | --- |
| `VERDICT_HOST_SOCKET` | Absolute path of the local unix socket. |
| `VERDICT_HOST_SOCKET_UID` | Required. The slot's own numeric user id, 1 or more. The process must run as it. |
| `VERDICT_HOST_SOCKET_GID` | Required. The slot's own numeric group id, 1 or more. The process must run as it. |
| `VERDICT_HOST_SOCKET_MODE` | Three octal digits, default `600`. |
| `VERDICT_HOST_INBOUND_SOCKET` | Required. Absolute path of the inbound hop socket. Must not be `VERDICT_HOST_SOCKET`. |
| `VERDICT_HOST_HOP_GID` | Required. The machine's hop group, 1 or more: the group the listener and every slot share. The hop socket must end up in it. |
| `VERDICT_HOST_JOURNAL` | Absolute path of the queue journal. |
| `VERDICT_HOST_VERIFY_KEY_FILE` | Absolute path of the service's public key: base64 of 32 bytes, the form the channel key role prints. |
| `VERDICT_HOST_METRICS_FILE` | Absolute path, ending `.prom`, for the collector's textfile. |
| `..._HOLD_MS`, `..._LEASE_MS`, `..._REOFFER_DELAY_MS`, `..._VERDICT_TTL_MS`, `..._ASK_WAIT_MS`, `..._MAX_QUEUED`, `..._REPLAY_WINDOW_SECONDS` | Limits, defaults below. |

## The local socket

Owned by the slot's own uid and gid, and by nobody else. A process makes its
socket as itself, so the unit (a container's `user: "<uid>:<gid>"`) sets who
that is, and `VERDICT_HOST_SOCKET_UID` and `_GID` say who it must be: the host
end refuses to start as any other user or group, and reads the socket file back
after it binds, refusing and removing it if the owner is not exactly that (a
directory that hands new files to another group would do it). The scanning
decorator of the same slot runs as the same uid and gid, so it can dial the
socket; no other slot's does. Nothing here changes an owner: the process holds
no privilege to, and none is needed. The role that delivers a slot's stack
refuses one whose host end is not given its own uid and gid
(`tenant_compose_check`, `ansible/roles/tenant_compose` in `shared-infra`).
Tests: `test/unit/verdict-host-channel.test.mjs`, "the socket's owner".

Created `0600` from the instant it exists, then set to the configured mode. A
stale socket from a run that was killed is replaced; anything at the path that
is not a socket stops the start. At most 64 connections, one ask each, one line
of at most 1024 bytes read within 2 seconds, else the connection is dropped.
The host end waits `ASK_WAIT_MS` (default 1 second, under the client's budget)
for a verdict and then replies `unavailable`; the hash stays queued. A verdict
that arrives later is kept for `VERDICT_TTL_MS` (default 10 minutes), so the
decorator's next ask for the same hash is answered at once and a held upload
can be promoted.

## The queue

An append-only journal, `0600`, in a `0700` directory, replayed at start and
rewritten small. Every queued hash and every verdict is synced before the
call returns. If the journal cannot be written the ask is refused rather than
accepted, so a hash is never "queued" without being on disk. A restart loses
nothing that was waiting, and the age of a waiting hash carries across it. A
half-written last record is dropped and a damaged one skipped, with a count
logged. The queue holds at most 10,000 hashes; past that an ask is refused
(`busy`).

## The inbound end

`GET /safety/v1/pending` and `POST /safety/v1/verdicts`, nothing else; any other
path, a query string or a method gets 404.

The inbound end is served on a unix socket only, at `VERDICT_HOST_INBOUND_SOCKET`.
There is no TCP listener and no TLS in this process. The safety service never
reaches it directly: the machine's listener (a later part) accepts the service's
TLS connection and forwards each request, unchanged, over this socket.

The socket is bound as the slot's uid and the hop group. It is created `0660`
from the instant it exists, then read back: its owner must be
`VERDICT_HOST_SOCKET_UID` and its group `VERDICT_HOST_HOP_GID`. Otherwise the
socket is removed and the start is refused, with a message giving the owner and
group found and the ones required. A directory that hands new files to another
group is caught by this read-back; the process does not change owners. Tests:
`test/unit/verdict-host-hop-socket.test.mjs`.

- **Who may call.** Every request carries the broker's three signed-request
  headers. Checks run in this order, and the order is a control: format, the
  replay window (60 seconds back, 5 forward, nothing at or before the process
  start), the Ed25519 signature over `METHOD\nPATH\nTIMESTAMP\nNONCE\n` and the
  body, and only then the nonce claim, so a forged request cannot burn the real
  signer's nonce. Refusal is 401 with no body and a fixed reason in the log.
- **Bounds.** Bodies are read byte by byte and cut off at 262144 (413). Headers
  and body must arrive within 10 seconds. At most 32 connections and 4 held
  polls at once (a fifth gets 503).
- **The poll.** Held up to 30 seconds. It answers with at most 500 hashes under
  a fresh batch name, or an empty list. A caller that goes away is not served.
  A batch is a lease of 120 seconds.
- **The verdicts.** A batch is answered once. 204 takes it; 409 means the lease
  is over or the batch is unknown; 400 means the body did not read. The reader
  is strict: a wrong version, a missing or extra field, or one bad entry makes
  the whole body unreadable, and an unreadable body settles nothing.
- **What settles a hash.** A match (`csam`, `harmful-abusive-material`, `test`)
  settles it. `no-known-match` settles it only when the service also allowed
  it. Everything else, `unavailable` and every hold included, settles nothing:
  the hash returns to the queue and is offered again after 30 seconds. A hash
  the body does not name, or names twice, is treated the same. A verdict naming
  a hash outside its batch is read, records no verdict for that hash, and
  returns the batch's own unanswered hashes to the queue as above.
- **Silence is never a pass.** The decorator holds an upload on any reply that
  is not a clean verdict.

`verdicts-body.js` is a port of the strict reader in `content-safety`
(`src/verdict-schema.ts`), which the contract says a host runs. It is a port
because that package is private and TypeScript, and this one is a Ghost image
dependency in CommonJS. It reads the same field sets; a change to the contract
must change both. The signed-request check is likewise a port of the platform
broker's (`services/broker/src/auth.ts`) with the same order and rules.

`tls-identity.js` is kept in this tree for the listener, which will use it. It
is not used by the host end.

## It never dials out

Three layers inside this process, and one outside it.

1. **No code that dials.** Nothing under `verdict-host/` makes a client
   connection of any kind. `test/unit/verdict-host-no-egress.test.mjs` scans
   every file the process loads and fails on a client API, a `connect` call, a
   module that can reach the network, or a way to start another program.
2. **A guard.** `egress-guard.js` is installed first in `main.js`. It replaces
   the socket `connect`, UDP `send`, and every DNS lookup other than an IP
   literal (which Node does to listen on an address) with a refusal that
   throws `EgressRefusedError`. A refused attempt counts in
   `verdict_host_egress_refused_total`, where any value above zero is a defect,
   and in a process that did not catch it, ends the process.
3. **A run beside a canary.** The same test starts the real process, drives a
   full round through it, and fails on any connection to a canary listener, any
   refusal printed, or an early exit. Two deliberately wrong variants (one with
   the guard, one without) must be flagged by the same run.
4. **Outside this process.** The guard is not a sandbox: code in the process can
   undo it. The load-bearing control is the unit that runs the process denying
   it every network address but its own listener. For a slot that is the
   `verdict-host` sidecar render-core renders with `network_mode: none`, so it
   has no network at all and no address of the host's to reach
   (`render-core/src/compose.md#the-verdict-host-sidecar`), proven by an
   outbound connect from inside it that fails
   (`render-core/test/verdict-host-network.test.ts`).

## Metrics

Written every 15 seconds to the textfile. The names are a contract for alert
rules; change them together.

| Series | Meaning |
| --- | --- |
| `verdict_host_oldest_unverdicted_age_seconds` | Age of the oldest hash without a verdict, handed over or not. Zero when none. Grows while nothing drains. |
| `verdict_host_queued_hashes`, `verdict_host_leased_hashes` | Waiting, and handed over. |
| `verdict_host_last_poll_timestamp_seconds` | Last authenticated poll; 0 since start if none. |
| `verdict_host_polls_total{result}` | `batch`, `empty`, `busy`. |
| `verdict_host_posts_total{result}` | `accepted`, `gone`, `unreadable`. |
| `verdict_host_asks_total{result}` | `verdict`, `queued`, `full`, `error`, `bad`. |
| `verdict_host_refused_total{reason}` | Inbound requests refused as not from the service. |
| `verdict_host_egress_refused_total` | Dial attempts refused by the guard. |

## Not in this change

The image carrying this tree; the machine's listener that terminates the
service's TLS and forwards to the hop socket; the hop group and its volume on
the machine; the descriptor's `safety.inbound`; something that carries the pin
to the safety service and makes it trust only that pin; the route that lets the
safety service reach a machine from outside; a shared home for the signed-request
check and the verdicts reader. The entry file passes the socket transport to the
decorator at `verdictSocketPath` (`../src/verdict-source.md`).

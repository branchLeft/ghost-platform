# demo-gate

The demo edge's admission service: a Caddy `forward_auth` target that checks
a gated slot's `argon2id` passphrase under a per-source attempt ceiling and a
bounded derivation cap, and issues a signed cookie naming the slot and the
lease it was issued against. See
`ghost-platform-docs/19-try-it-now-design/05-gate-and-edge.html` §03 for the
placement this implements, and `proof/Caddyfile` /
`scripts/test-demo-gate.sh` for the smallest edge that exercises the same
contract.

It authenticates a lease, never a person: no account, no personal data ever
enters the cookie.

## The image and its publish path

The image is built from `Dockerfile` on `node:26.15.1-alpine3.24`, pinned by
digest to the same base `portal/Dockerfile` pins. It carries the same OS upgrade
(zlib for CVE-2026-4738, and libcrypto3 and libssl3 for their 3.5.9-r1 fixes).
Its install RUN also removes npm and pnpm, and the pnpm store, so the running
image holds only the compiled gate, its two `link:` packages and no npm package
at run time. The shipped Node is 26.15.1; `.nvmrc` stays at 26.5.0, which is the
version the unit tests run on, so the two differ on purpose.

`demo-gate-image.yml` builds the image, runs the real-Caddy proofs and the three
sabotage runs against that exact image, then saves it. On `main` the push job
loads the saved bytes, checks the image ID, and pushes
`ghcr.io/branchleft/demo-gate` tagged with the commit SHA, with no rebuild. The
pushed digest is scanned, then attested with the signer identity
`branchLeft/ghost-platform/.github/workflows/demo-gate-image.yml`. The reference
to pin is the digest form, which the push job prints. The package stays private:
demo1 takes a `docker save` tar through the broker and never pulls from GHCR.

## Endpoints

- `GET`/`HEAD /__gate/verify` — the `forward_auth` target. `200` only when a
  request cookie names the host's current slot and its current lease, and that
  `200` carries `X-Demo-Slot` with the slot the host name maps to in the slots
  file (never a value the request sent). A host that names no slot, or a
  missing slots file, answers `404`; every other refusal is `401`; any internal
  error is `500`. All of these are non-2xx, which is all the edge admits on.
- `GET`/`HEAD /__gate/jost.woff2` — the one font the gate's pages use, WOFF2,
  `Cache-Control: public, max-age=86400`. It is answered to a visitor with no
  passphrase, so the edge routes this path past `forward_auth` (the edge's
  gate-own paths name it). The stylesheet is not a route: each page carries it
  as its one `<style>` element. The page's Content-Security-Policy is
  `default-src 'none'; style-src 'sha256-…'; font-src 'self'; form-action
  'self'; frame-ancestors 'none'; base-uri 'none'`, where the hash is the
  SHA-256 of that style text, computed in code. The edge may replace this
  policy with the trial site's, which allows inline styles, so the page works
  under either.
- `POST /__gate/login` — the passphrase form's target. Always derives
  exactly one `argon2id` hash per request (the slot's hash when the lease
  just read is tied to it -- see "The recycle contract" below -- a fixed
  decoy otherwise), so a guess against an unknown host, an untied pair, or
  an unleased slot all cost the same as one against a real, current
  tenancy. `303` with the cookie on a match, `401` on anything else, `429`
  past either attempt ceiling, `503` past the derivation cap.

## Environment contract

No default admits: the three inputs that decide who is admitted have none,
and an unset value refuses to start rather than guessing.

| Variable                         | Required | Default       | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------- | -------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GATE_SIGNING_KEY_FILE`          | yes      | —             | Path to the HMAC-SHA256 signing key, ≥32 bytes. Read from a file so the key never enters the process environment.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `GATE_SLOTS_FILE`                | yes      | —             | Path to the slots file (below). Re-read on every request; a parse is reused only while the file's bytes are unchanged.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `GATE_LEASE_DIR`                 | yes      | —             | Directory of per-slot lease records (below). Read fresh on every request — never cached — so a new lease invalidates every cookie issued against the old one at once.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `GATE_TRUSTED_PROXIES`           | no       | `` (none)     | Comma-separated addresses/CIDRs. `X-Forwarded-For` is honoured only from a listed peer, and only its rightmost entry. With none listed, the source is always the socket peer. **Required when `LISTEN_HOST` is a loopback address:** the gate refuses to start there with none listed (a catch, not a control: the peers there are host-local processes, the edge being the one this repo places, and with none trusted every visitor shares one source). See "A trusted-proxy list left empty" below.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `GATE_COOKIE_TTL_SECONDS`        | no       | `43200` (12h) | Bounded `1`–`604800` (7d).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `GATE_CEILING_ATTEMPTS`          | no       | `10`          | Attempts per source (IPv6 /64, or the IPv4 address) per window before `429`. Bounded `1`–`1000`. Counts every attempt that reaches a derivation, right or wrong.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `GATE_CEILING_WINDOW_SECONDS`    | no       | `900`         | Shared by all three ceilings (the narrow, the broad and the malformed). Bounded `1`–`86400`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `GATE_CEILING_MAX_SOURCES`       | no       | `100000`      | Live per-source windows the narrow ceiling's table holds at once. Bounded `1`–`10000000`; a new source is refused once it's full rather than admitted uncounted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `GATE_CEILING_BROAD_ATTEMPTS`    | no       | `1000`        | A second, coarser ceiling: attempts per IPv6 /48 (or the same IPv4 address `GATE_CEILING_ATTEMPTS` already keys on) per window. Bounded `1`–`20000`. Catches a flood spread across many /64s inside one /48, which the narrow ceiling alone cannot see in aggregate. `login()` checks both ceilings before charging either, and charges both together only when both admit — a request either one would refuse costs neither, and creates no new narrow-table entry. **A client that can rotate through many /64s inside its own /48 can still exhaust that /48's own budget** — this tier bounds one /48's contribution to the narrow table, it does not make that /48's visitors immune to each other; `1000` trades off against the narrow table's own `100000` capacity (see `config.ts`'s comment for the reasoning behind the number). |
| `GATE_CEILING_BROAD_MAX_SOURCES` | no       | `20000`       | Bounded `1`–`2000000`. Also bounds the malformed ceiling's table, so tuning it moves both.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `GATE_CEILING_MALFORMED_ATTEMPTS` | no       | `60`          | Malformed requests per source (IPv6 /64, or the IPv4 address) per window before `429`: a wrong content type, an unreadable or oversized body, or an empty or over-long passphrase. Bounded `1`–`10000`. Charged only on those 400 paths, never on a well-formed attempt, so a flood cannot lock a valid login. Shares `GATE_CEILING_WINDOW_SECONDS`; its table is bounded by `GATE_CEILING_BROAD_MAX_SOURCES`. |
| `GATE_ARGON2_MAX_CONCURRENT`     | no       | `3`           | Argon2id derivations allowed in flight at once, across every source together — bounds aggregate cost neither ceiling above does. Bounded `1`–`64`. **Keep this below the process's libuv threadpool size** (Node's own default is 4; `UV_THREADPOOL_SIZE` if it is ever changed) — `crypto.argon2` and `fs` share that pool, and `verify` runs on every forward_auth, so saturating the pool with derivations starves every page and asset behind the gate. Measured at a cap of 4 (equal to the pool): a 112 ms median, 130 ms max added to `verify`'s own file reads under a full queue, against 0.3 ms/1.8 ms at a cap of 3.                                                                                                                                                                                                    |
| `GATE_ARGON2_MAX_QUEUED`         | no       | `64`          | Waiters past the concurrency cap before a login is refused with `503` (the ceiling attempt it already spent is refunded, not left to count against it) rather than queued without limit. Bounded `1`–`10000`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `PORT`                           | no       | `8080`        | Bounded `1`–`65535`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `LISTEN_HOST`                    | no       | `127.0.0.1`   | Set to `0.0.0.0` in the container image; the address only the edge can reach it on is the operator's decision.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

## The arrival link

The demo owner's way in. The portal mints a single-use link and emails it; the
link becomes a gate session, and the same token then signs the owner in to
Ghost admin through the SSO adapter (`adapters/sso/README.md`, "On a demo").
No password is shown, and no mail is sent at sign-in. The route is on where
`GATE_INVITE_STATE_DIR` and `GATE_MAIL_PROOF_DIR` are set. Each demo's link is
checked with that demo's own key: its slots entry's `arrivalPublicKey`, the
public half of its break-glass key, written by the broker when break-glass is
enabled. A host whose entry has no key, or an unreadable one, answers `404` for
the arrival route, as it does when the route is off; its passphrase still works.

- `GET`/`HEAD /__gate/enter?t=<token>` verifies the token (signature, lifetime,
  host, expiry), checks it is unused and that the slot's mail path is proved,
  then shows a form. It spends nothing, so a mail scanner that fetches the link
  cannot burn it.
- `POST /__gate/enter` spends the token (the ledger, below) and sets the gate
  cookie, then `303`s to `/ghost/?bl_break_glass=<token>`, where the adapter
  makes the admin session. Both are routed to the gate by the edge directly,
  like `/__gate/login` (`render_demo_site.py`).
- Refusals: `401` invalid or expired, `410` already used, `503` not ready
  (`Retry-After: 30`, the link is not spent), `429` once invalid attempts from a
  source pass the malformed ceiling.

| Variable                          | Required         | Default | Notes                                                                                                 |
| --------------------------------- | ---------------- | ------- | ----------------------------------------------------------------------------------------------------- |
| `GATE_INVITE_STATE_DIR`           | no               | —       | Where the single-use ledger lives. Must outlive the process. Setting it, or `GATE_MAIL_PROOF_DIR`, enables the route; both are then required. |
| `GATE_MAIL_PROOF_DIR`             | no               | —       | Where `<slot>.mail.json` proofs are read from. Setting it, or `GATE_INVITE_STATE_DIR`, enables the route; both are then required.           |
| `GATE_MAIL_PROOF_MAX_AGE_SECONDS` | no               | `3600`  | Bounded `1`–`86400`. A proof older than this stops counting.                                          |
| `GATE_TRIAL_PAGE_URL`             | no               | —       | The portal's "Your trial" address. An expired or used link's notice links to it. https only, with no user name, password, query or fragment; a bad value stops the gate at start, naming this variable, not its value. Unset, both notices are as before. |

A link lives at most 900 seconds (a longer claim is refused) and is bound to
the demo's host. Single use is `usedTokens.md`; the readiness proof is
`mailProof.md`. The gate only reads the proof: whatever proves that a message
from the slot's Ghost went through writes `<slot>.mail.json`
(`{slot, lease, provedAt}`), and it counts only for the slot's current lease.

`test/image/reader-link.image.test.ts` follows a reader's emailed log-in link on a site
behind the passphrase, before and after the passphrase has been given. Ghost mails a test
sink there: the mail collector, which delivers a trial's mail only to the address the trial
was claimed with, is not part of it.

A newsletter's unsubscribe link is behind the passphrase as well: without a gate cookie it shows
the passphrase page, and a mail program's one-click unsubscribe, which never carries one, gets
`401`.

`test/image/arrival.image.test.ts` runs the whole arrival against a real Ghost
from the built image, with a sabotaged ledger and a broken mail path, and scans
the edge access log with `demo-host/provision/scan_edge_access_log.py`
(`pnpm run test:image`, `IMAGE` names the Ghost image).

## The signing key file

The container runs as `node` — uid 1000, the user baked into the
`node:26.15.1-alpine3.24` base image (`USER node` in the Dockerfile). It never
runs as root. A real host gives the key file to the gate's own uid, **mode
`0400`**: readable by the gate and nobody else, not even its own group.
`scripts/test-demo-gate.sh` mounts a throwaway key world-readable instead,
because its fixtures are disposable and the point there is the contract, not
the file's permissions.

## The slots file

```json
{
  "slots": [
    {
      "host": "a1b2.demo.example",
      "slot": "0",
      "gate": { "kind": "passphrase", "argon2idHash": "$argon2id$v=19$m=65536,t=3,p=4$..." }
    }
  ]
}
```

One entry per gated host. An optional `arrivalPublicKey` (base64 SPKI DER) is that demo's
arrival key; see [the arrival link](#the-arrival-link). `gate.kind` must be `"passphrase"` — a `"none"` gate
reaching this service is a rendering mistake upstream, since every host sent
here is gated by definition, and admitting on it would open the host rather
than refuse it. Capped at 256 KiB.

Each entry stands or falls alone. The file as a whole is refused only when it
is not JSON or has no `slots` array (every trial is then refused). Within a
valid file, an entry that is malformed (a bad host, slot or gate, an unknown
key) is skipped, and so is every entry whose `host` or `slot` another valid
entry also names: both members of a duplicate pair are refused, never one of
them. The other entries are loaded. Each skip writes one log line giving the
entry's index and the reason only; it never carries a host name, a slot or a
hash. A file that does not exist names no host.

## The lease directory

One file per slot, named `<slot>.json`, written by the broker on reconcile
and reset (`render-core`'s `leaseRecordFileName`/`parseSlotLeaseRecord` — the
same functions and the same on-disk record the mail spool purges on at
recycle, LLD-6 M7):

```json
{ "slot": "0", "lease": "01J9F4Q7ZC3M8V2K6X0R5T1B9D", "hashId": "b13f00734cd8ad07" }
```

The reader opens with `O_NOFOLLOW`: a symlink where a record should be is
not a record. Any failure to read or parse it — missing, unreadable,
malformed, a symlink — is treated as "no current lease", and every caller
denies rather than falling back to an earlier answer. The broker writes the
record beside its final name and renames it into place, so a reader never
sees a half-written file.

## The recycle contract

`slots.json` (the hash) and a slot's lease record are two files the broker
writes independently, at different moments, with no shared transaction
between the two writes. `login()` reads both on every attempt, so a hash
and a lease read a moment apart can belong to two different tenancies
unless the broker honours this contract (adversarial review, PR
branchLeft/ghost-platform#236 cycle 1, finding 1 — reproduced as a
regression test against the real file-backed readers in
`test/unit/app.test.ts`, "the recycle race"):

1. **The slot's `argon2id` hash must be replaced on every recycle.** A
   lease that outlives the passphrase it was issued under is not a recycle
   at all — the previous visitor, and anyone they shared the passphrase
   with, simply logs in again. Nothing downstream of the broker can detect
   an unrotated hash; this is broker discipline, not a checkable invariant.
2. **Every lease record the broker writes on recycle must carry
   `hashIdOf(the hash it just wrote for this tenancy)`**
   (`render-core`'s own function — the broker must compute it the exact
   same way, not re-derive it). `login()` admits only when the lease
   record's `hashId` matches the hash actually in hand; an untied pair is
   refused exactly like no lease at all, never derived against. This is
   what makes the check correct regardless of which file the broker
   happens to write first, or how a read lands relative to either write —
   unlike trusting a write order, which only holds if the broker's actual
   order matches what was assumed.

## The traffic counter

`trafficCounter.ts`'s store is a per-slot count of real reader requests:
incremented once for every `verify()` call that ends up admitting the
request (a `200`, meaning Caddy's `forward_auth` will proxy it on to the
slot's own colour pair -- LLD-5 §03's placement). This is the one place in
the estate that sees every real request to a gated host before it reaches
Ghost, which is exactly why `services/broker`'s pre-stop check reads this
file rather than anything Ghost or the drain sidecar can report: a
sidecar answers for a colour's own health, never for whether a reader has
actually been admitted, and the falsification clause (LLD-4 §04) is
explicit that "reported healthy" must never stand in for that.

It is colour-blind by construction: this file never learns which colour
ultimately serves an admitted request (`$SLOT_UPSTREAM` in the proof
Caddyfile is the slot's whole colour pair; Caddy's own `lb_policy first`
decides after this check already ran). That is sufficient for
`services/broker`'s use of it, not a gap -- at every instant only the
slot's one preferred, undrained colour can actually be selected
(LLD-4 §U3b: "exactly one flag change moves the traffic"), so a count
taken after a swap has finished moving traffic is, by that invariant, a
count of requests the new colour alone received.

## Minting a hash

`node dist/hashCli.js` reads a passphrase on stdin and writes its
`argon2id` PHC string to stdout, at `DEFAULT_PARAMETERS` (RFC 9106's second
recommended option: 64 MiB, 3 passes, 4-way parallel). It never touches the
slots file or the lease directory — the descriptor is rendered from its
output, not the other way round.

## Resolving the request source

The attempt ceiling, the request-source resolver and their `peek`, sweep and
overflow rules live in `../request-guard/README.md`, shared with the portal.

## A trusted-proxy list left empty

`GATE_TRUSTED_PROXIES` unset behind a real edge pools every visitor into
Caddy's own address — the per-source ceilings above would then count the
whole demo estate's traffic as one source, refusing everyone once any of
it trips the limit. The default stays empty, which trusts nobody: this
service cannot know which peer address is really the edge, and guessing
wide would let a visitor choose their own source.

Two things address the gap; the second is the one that sets the value:

- On a loopback `LISTEN_HOST` (the default) an empty list is refused at
  start-up. This is a catch for a misconfiguration, not a control. The
  peers on a loopback listener are host-local processes, the edge being the
  one this repo places, and with none trusted every visitor would share one
  source. It refuses an empty list only: `0.0.0.0` alone is accepted, and
  the image's own `LISTEN_HOST=0.0.0.0` means a launch with no environment
  file never reaches it. It recognises a dotted-quad address in 127/8,
  `localhost`, `::1` and its expanded forms, and `::ffff:` plus a
  dotted-quad loopback. It does not recognise integer, hex or short IPv4
  (`2130706433`, `0x7f.1`, `127.1`), hex-mapped IPv6 (`::ffff:7f00:1`),
  `localhost.` or a zone id (`::1%lo0`); each of those binds loopback and
  falls back to the pooled bucket, never to a spoof.
- The demo edge's renderer writes the gate's environment file:
  `demo-host/provision/render_demo_site.py --gate-env-out FILE` sets
  `GATE_TRUSTED_PROXIES` to the one address the edge dials the gate
  from, taken from the same constant the Caddyfile's upstreams use. It
  trusts that single address, not the 127/8 range or a wildcard.

Trust is by address: any process in the host's network namespace that can
open the gate's port is a trusted peer and can set its own source with
`X-Forwarded-For`. A visitor cannot.

## The broad ceiling's default of 1000

`GATE_CEILING_BROAD_ATTEMPTS` buckets one bucket per IPv6 /48 rather than
/64, so a flood spread across many /64s inside a single /48 (a block
routinely allocated whole to one customer) still exhausts a bucket instead
of multiplying past the per-/64 limit uncounted. `login()` checks both
tiers without charging either, and charges both together only when both
admit -- a request either tier refuses costs neither, and creates no new
narrow-table entry, so one /48's own narrow-limited attempts are the only
thing that can ever spend its broad budget, never someone else's refused
attempts.

1000 is a compromise, not a proof: low enough that one /48 can add at most
~1% to the narrow table (needing on the order of 100 /48s to fill it,
versus one before this tier existed), high enough that ordinary
shared-allocation traffic to a low-volume demo estate is very unlikely to
hit it. A client that can rotate through many /64s inside its own /48 can
still exhaust that /48's own budget -- this tier bounds the blast radius to
one /48, it does not make that /48's visitors immune to each other.

## The argon2 concurrency cap's default of 3

`GATE_ARGON2_MAX_CONCURRENT` is bounded at 3, one below Node's default
libuv threadpool size (4): `crypto.argon2` and `fs` share that pool, and
`verify` -- which runs on every forward_auth, every page and every asset --
does several `fs` calls of its own (the slots read; open/read/close on the
lease record).

Measured on the reference machine: with the cap at 4, saturating it pushed
`verify`'s own file operations from a 0.13 ms idle median to a 112 ms
median (130 ms max) -- the whole pool was busy deriving. At 3, one thread
stays free for `fs` work and the same measurement holds at a 0.3 ms median
(1.8 ms max).

The fix is the cap sitting below the pool, not above or equal to it;
raising `UV_THREADPOOL_SIZE` instead would also work but adds a second
place to keep in sync, so this config does not do that. `GATE_ARGON2_MAX_QUEUED`'s
64 concurrent waiters is the queue's own cap, so a flood is refused once it
would hold more pending derivations than that.

## Why a derivation gate exists

The per-source ceiling (`request-guard`'s `ceiling.ts`) limits attempts from one source over
time, but places no limit on how many distinct sources can be
mid-derivation together, and each derivation the slot's own hash allows can
hold up to 256 MiB and run for as long as its parameters ask. A flood
spread across many addresses that never each trip their own ceiling would
otherwise queue an unbounded number of derivations, unbounded in memory as
much as in count.

A slot past the concurrency cap waits in a queue rather than running
immediately; a slot past the queue's own cap is refused outright, so the
bound holds under load instead of shifting into an unbounded backlog of
waiters.

## The derivation concurrency cap (design amendment)

LLD-5 does not mention argon2id derivation concurrency; the cap in
`src/derivationGate.ts` and `GATE_ARGON2_MAX_CONCURRENT` above is an
incidental amendment, recorded in `ghost-platform-docs`'s
`19-try-it-now-design/05-gate-and-edge.html` under a dated note. It bounds
a _count_, not memory directly — a slot's hash may ask for up to 256 MiB
(`argon2id.ts`'s `LIMITS.memoryKiB`), so the real ceiling on live
derivation memory is the concurrency cap times 256 MiB: 768 MiB at the
default of 3, 16 GiB at the configurable maximum of 64.

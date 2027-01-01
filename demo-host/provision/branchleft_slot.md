# branchleft_slot.py

## Module overview

The forced-command wrapper `render_slot_sudoers.py` enumerates.

Installed at `/usr/local/sbin/branchleft-slot`, root-owned and executable,
and invoked only through the sudoers rules that file generates: `broker
ALL=(root) NOPASSWD: /usr/local/sbin/branchleft-slot <invocation>`, one
literal line per enumerated invocation.

## Why this file exists, given the sudoers file already enumerates every legal invocation

Measured against real `sudo -n`: sudo compares the *space-joined text* of
the argv it receives against each configured command as a literal string,
not argv element by element. So `sudo branchleft-slot '0 reset'` -- one
shell-quoted argument holding a space -- produces the same space-joined
text as the intended two-argument `<slot> reset` invocation and is equally
permitted by the sudoers file, but this process then receives ONE argument
(`"0 reset"`), not two. The sudoers file and this wrapper are the boundary
*together*: sudoers can only ever prove an invocation is on the list once
its arguments are already split into how many the wrapper expects, and
splitting is exactly the step sudo does not do. So `parse_invocation`
checks argv's own length first and then each element against its own
closed set -- it is never given cause to join or re-split anything, and it
must never gain one: joining argv into a string and matching a pattern
against it is the exact defect this module exists to not have.

## What this process does

Per LLD-2 §02: validate that argv is exactly the enumerated shape, take an
exclusive lock on the named slot so two reconciles cannot interleave, then
start or stop the one systemd unit that shape names -- or for `reset`,
stop both of a slot's colour units, purge the occupant's mail and credential,
and wipe the slot's own state: the slot directory, the two env files, and the
contents of the slot's Ghost data volume and content volume, unless the content
volume's upload quarantine holds a refusal record, in which case the reset
refuses and wipes nothing (see "Content volume emptying" below; the adapters
volume is never touched). For every
slot/colour/reset invocation it never touches the Docker socket directly, with
three exceptions: `reset` stops any container of the slot still running (see "No
container is left running" below), `start` creates the slot's volumes (see "Start creates the slot's
volumes" below), and `start` and `reset` run the mail spool's own CLI inside the
spool container (see "The occupancy record" below), each with an explicit argv
list. systemctl is the privileged primitive everywhere else -- a docker command
is root with no gradation, which is the exact erosion enumeration exists to
avoid. It never accepts a path as an argument, writes
`/etc/branchleft/demo-<slot>-<colour>.env` only as the occupancy's key file at
the first `start` of a new occupant (see "The occupancy record" below), and never
reads or touches anything outside the one slot its argv names.

## The occupancy record

The slot's occupant gets a mail identity that the host mints and the host
purges. The broker never names a lease to this wrapper, and there is no purge
verb: the purge is part of the existing `reset`, and the key is made by the
existing `start`. (Decided 5 Dec.)

**The record.** `/var/lib/branchleft/demo-occupancy/<slot>` (`OCCUPANCY_DIR`)
holds the occupancy id: 26 Crockford characters from `secrets`, the first at
most 7, so it is also a valid ULID and the shape the spool's `--lease` takes. The
directory is created `0700` and the record `0600`, both root-owned, under the
state root the broker cannot write. A record is believed only when the directory
is root-owned and writable by no one else, and the record is a regular file with
one link, root-owned, mode exactly `0600`, holding one well-formed id, opened
`O_NOFOLLOW | O_NONBLOCK` and checked on the open descriptor. A wrong mode, a
wrong owner, a link, a hard link, a FIFO or a malformed id refuses the `start`
or `reset` with nothing started and nothing purged.

**`start <slot> <colour>`, before the unit starts** (`_provision_occupancy`):

1. No record: read the slot's `compose.yml` for the From local part
   (`_mail_local_part`), mint an id, write the record, register the slot's
   credential in the spool for that id, and write the printed key into **both**
   colours' key files, so a swap that starts the other colour finds it.
2. A record: keep it. Mint nothing, register nothing. A key file for the started
   colour must exist; a record with a key file for one colour and not the other
   is refused.
3. The one exception is a record with no key file for either colour. Only a first
   `start` that failed after writing the record leaves that, and no unit ever
   started, so no Ghost holds a key to lose: the credential is registered again
   under the same id so the slot is not stuck until a reset.

**The credential.** `register slot-<uid>.<DEMO_MAIL_DOMAIN> --sender-domain
<DEMO_MAIL_DOMAIN> --lease <id> --rotate`, plus `--sender-local-part <local>` when
the compose file names a From address, run inside the spool container:
`docker compose -f /opt/branchleft/mail-spool/compose.yml --env-file
/etc/branchleft/mail-spool.env exec -T mail-spool node dist/cli.js ...`, an argv
list under `timeout`, stdin closed, output captured. `--rotate` replaces a row an
earlier occupant or an operator left. The compose file is the broker's, so it is
input to a root process: its credential domain must be this slot's own, its From
address a plain local part at `DEMO_MAIL_DOMAIN`, and both the same in both
colours, or the `start` is refused before a record is written. This is also the
drift guard for `DEMO_MAIL_DOMAIN`, which equals the broker's
`BROKER_DEMO_MAIL_DOMAIN`: a mismatch is a refusal, not a 401 on every send.

**The handover.** The key reaches the slot's Ghost through the colour unit's own
`EnvironmentFile=-/etc/branchleft/demo-<slot>-<colour>.env`, which Compose
substitutes into `GHOST_BULK_EMAIL_API_KEY`. The file is written whole
(`GHOST_BULK_EMAIL_API_KEY=<key>`), by a new file made exclusively beside it at
`0600`, flushed, and renamed over it, so a link planted at the name is replaced
and never written through. The key is never in argv (the shim prints it, the
wrapper reads it from the captured output), never printed, never in an error
message (a failed spool call names the command and its exit status and nothing it
printed), and never in a log. It exists in the shim's output, in this process's
memory, and in the two key files.

**`reset <slot>`**, once both colours are stopped and the compose file has been
read, and before anything is wiped: read the record (a bad one refuses here);
`purge-lease <id>` deletes that occupancy's unsent mail; the slot's credential
row is removed by `remove <its own credential domain>`; then the record is
deleted. The row is removed only when `list` shows it, so a retry after a failure
part-way finishes the job, and the record outlives the purge so the retry has the
id. No record purges nothing and the reset goes on. The wipe that follows removes
the key files with the rest, as before.

**What this does not cover.** A slot upgraded in place with a running colour and
no record gets a new key at its next `start`, which leaves the running colour on
the old one until it is restarted. Demo slots are reset between occupants, so this
is a one-off at roll-out. Shim calls are bounded at 6 s each, inside the broker's
30 s default for one wrapper call with the volume creates; a reset with a row to
remove makes three calls.

**Sudo.** None of this adds a sudoers line. It is the same `<slot> <colour>
start` and `<slot> reset` invocations; the wrapper runs as root and reaches the
spool itself.

## The email-batches verb

`email-batches` is read-only rather than privileged: it takes no lock and
never calls `systemctl`, only a single fixed `COUNT` query
(`count_submitting_email_batches`) against the named slot's own SQLite
file, printing the bare count to stdout. Enumerated the same way as
`start`/`stop` (see `READ_VERBS`) because sudoers' own boundary has no
notion of "read-only" -- only "on the list" -- so it gets the identical
argv-shape scrutiny `parse_invocation` already gives every other verb.

## The load verb

A fourth verb so the broker can hand a control-plane-pushed image to the
local Docker daemon without ever holding the socket itself. It is a
narrow exception, not a hole in the boundary above, for three reasons
taken together: the argument is not a caller-chosen path but one single
literal string (`IMAGE_LOAD_PATH`, matching
`render_slot_sudoers.IMAGE_LOAD_INVOCATION` exactly) -- anything else is
refused by `parse_invocation` before this process does anything at all;
the sudoers grant itself only ever offers this one process that one
literal invocation to begin with; and what this process does with it does
not trust the path's name a second time -- `RealSlotOps.load_image` opens
that exact path with `O_NOFOLLOW` and `O_NONBLOCK` (a symlink at the leaf
is refused by the kernel rather than followed; a FIFO returns at once
rather than blocking this process, which runs as root, until some writer
chooses to appear), `fstat`s the open descriptor (never a second `stat()`
on the path, which would reopen the TOCTOU window `O_NOFOLLOW` exists to
close) to require a regular file, under `IMAGE_LOAD_MAX_BYTES`, owned by
the broker account, and only then copies the `st_size` bytes read at that
`fstat` from the already-open descriptor into a pipe that is `docker load`'s
stdin. Docker never sees the descriptor itself. `docker load` runs under
`timeout` in its own session, with `IMAGE_LOAD_TIMEOUT_SECONDS`, and that
timeout is enforced outside this wrapper process.

## What load pins, precisely

`IMAGE_STAGING_DIR` is provisioned broker-owned (host build, and
`services/broker/src/server.ts`'s own `mkdir`), so nothing here rules out
the broker renaming that directory and putting a symlink where it was, or
simply writing whatever bytes it likes at the literal path in the first
place -- `O_NOFOLLOW` refuses a symlink at the exact leaf, not a swapped
parent. The check that actually holds the boundary is `st_uid == broker`:
a root-owned file is never reachable this way no matter what the broker
does to the directory, and a broker-owned file is exactly the power the
broker already had before `load` existed. "Loads nothing else" means
precisely that -- never a file the broker does not itself own -- not that
the literal path names one unchanging file on disk.

The root-side byte cap, `IMAGE_LOAD_MAX_BYTES`, is a second bound that does
not rely on the broker. A compromised broker skips its own checks, so this
process cannot rely on `BROKER_IMAGE_MAX_BYTES` or the broker's wrapper
timeout catching anything. The figure duplicates the default in
`services/broker/src/config.ts`: it is not imported, the same as every
literal in this file. `IMAGE_LOAD_TIMEOUT_SECONDS` (300) is generous for a
multi-hundred-MB image and was not tuned to any one measured run.

## Loaded image is tagged by its id

The signed push sends an archive made with `docker save <manifest digest>`
(`services/broker/src/controlPlaneImagePush.ts`), so the loaded image has no
name, and `name@sha256:<digest>`, the reference a slot's `image.env` pins,
does not resolve for an unnamed image (observed with a real Docker,
containerd image store; shared-infra's `demo1_egress_spool` has the same step
for the spool image). After `docker load` exits 0, `load_image` therefore
tags the image, and only then returns:

1. What `docker load` printed (at most `IMAGE_LOAD_OUTPUT_MAX_BYTES`) is
   passed through to this process's stdout unchanged, because the broker's
   `dockerImageLoader.ts` reads the `Loaded image ID:` line from it.
2. It must be exactly one line, `Loaded image ID: sha256:<64 lowercase hex>`.
   No line, a named image (`Loaded image: ...`), several images, or any other
   shape is `RefusedImage` and nothing is tagged.
3. `docker image inspect --format {{.Id}} <id>` must answer that same id. On
   the containerd image store an image's id IS its manifest digest, so this is
   the check that the image is the one the digest names. Another answer is
   `RefusedImage`.
4. `docker tag <id> SLOT_IMAGE_NAME:sha256-<hex>`. `SLOT_IMAGE_NAME` mirrors
   `SLOT_IMAGE_REF` in `controlPlaneSlotImagePush.ts` (a test reads that file
   to keep them equal). The tag carries the digest, so a later load never
   moves it off an image an earlier load left in use. It is local: nothing is
   pulled and no registry is contacted.

The wrapper is given no digest: its argv is one literal. The id is the one
the archive itself holds and the engine confirms, so what makes a tag harmless
is content addressing. `name@sha256:<id>` resolves only to an image whose id
is that digest, and a pin is chosen by the signed request, not by the broker.
The name is the slot image's, with one exception: the drain sidecar. See
"A loaded image is tagged by the reference the host pins".

The refusals come after the load, so a refused archive stays on the host
unnamed, as every pushed image did before this step. On a classic image store
the id is not the manifest digest, so the tag is made but `name@<manifest
digest>` does not resolve; the spool role fails closed the same way.

## A loaded image is tagged by the reference the host pins

The drain sidecar loads unnamed too, and the colour unit starts it from
`DEMO_SIDECAR_IMAGE=branchleft/drain-sidecar@sha256:<digest>` with
`--pull never`, so that reference must resolve locally. The wrapper is still
given no digest, so it reads the one the host already pins: after the load and
the engine's id check, `_name_for_loaded_image` reads
`/etc/branchleft/demo-sidecar.image.env` (`SIDECAR_IMAGE_ENV_PATH`, the file the
colour unit's `EnvironmentFile=` names, written by shared-infra's `demo1_build`
role) and tags the image with `SIDECAR_IMAGE_NAME` when its id is the digest
that file pins, and with `SLOT_IMAGE_NAME` otherwise. The tag is
`<name>:sha256-<hex>`, one per digest, as before.

The file is believed only when `_pinned_sidecar_id` finds it a regular file
opened `O_NOFOLLOW | O_NONBLOCK`, owned by root (`SIDECAR_IMAGE_ENV_OWNER_UID`),
writable by neither group nor others, whose whole content is one line
`DEMO_SIDECAR_IMAGE=branchleft/drain-sidecar@sha256:<64 lowercase hex>`
(at most 4096 bytes are read). The name is the wrapper's own literal, so the file chooses a digest and never a
name. It is the host's own label for the image, the broker's `SIDECAR_IMAGE_REF`
without its registry host: demo1 reaches no registry, and the role that writes the
file names none (the line the push CLI prints, with the registry, is not the line
the host holds). A missing file or any
other shape answers "no pin", and the image is tagged as a slot image as it
was before: nothing new can be named, and the colour unit still refuses to
start a sidecar that does not resolve.

What a tag can do is unchanged: `name@sha256:<id>` resolves only to an image
whose id is that digest. A broker that wrote an archive of the pinned sidecar
gets the sidecar's name for it, which is what that digest is. Any other image
it wrote gets the slot name, as before. The broker cannot write the pin file
(root-owned, under a root-owned directory), so it cannot steer which digest is
named after the sidecar. Order on a host: the pin file is delivered first (the
role), then the signed sidecar push; a push made before the file exists tags
the sidecar under the slot name and must be repeated.

The demo gate is named the same way, by the same rules, from its own pin
file: `/etc/branchleft/demo-gate.image.env` (`GATE_IMAGE_ENV_PATH`, the file
the gate's unit names as `EnvironmentFile=`, see `demo_gate.md`), whose one
line is `DEMO_GATE_IMAGE=branchleft/demo-gate@sha256:<64 lowercase hex>`. A
loaded image whose id is that digest is tagged `GATE_IMAGE_NAME`
(`branchleft/demo-gate`, the broker's `GATE_IMAGE_REF` without its registry
host; the gate push CLI prints the line in this bare form). The sidecar's pin
is read first, so a digest pinned as both stays the sidecar's. Loading the
gate restarts nothing: the role restarts `branchleft-demo-gate.service` after
the push, as it starts the colour units after a sidecar push.

Proof: `test_branchleft_slot.py` (`RealSlotOpsLoadImageTests`,
`SidecarImagePinDriftGuardTests`, `GateImagePinDriftGuardTests`), the sidecar
and gate rows of `sabotage_branchleft_slot.py`, and
`test_branchleft_slot_real_docker.py` against a real engine.

## A loaded spool image is named, pinned and started

The mail spool's image (`ghcr.io/branchleft/mailgun-shim`) is pushed the same
way and loads unnamed too, but the spool runs it from
`/etc/branchleft/mail-spool.image.env` (`SPOOL_IMAGE_ENV_PATH`) as
`name[:tag]@sha256:<digest>` with `pull_policy: never`, so that reference must
resolve locally, the pin file must name it, and the container must be on it.
Before this step none of the three happened: the image was tagged under the
slot image's name (`ghost-tenant:sha256-<hex>`, which a `mailgun-shim@<digest>`
lookup does not find), the pin file the spool role creates once was never
rewritten, and nothing restarted the unit. The digest in the spool's Compose
file is the manifest digest, which on the containerd image store is also the
loaded image's id; that is why one value is both "the pin" and "the image id".

After the load, the id check and the sidecar rule above, `_name_for_loaded_image`
reads `/opt/branchleft/mail-spool/compose.yml` (`SPOOL_COMPOSE_PATH`, the golden
the host's signed commit delivers) through `_pinned_spool_image`. The file is
believed only as `_read_root_owned_text` believes any host file: a regular file,
opened `O_NOFOLLOW | O_NONBLOCK`, owned by root, writable by neither group nor
others, at most 64 KiB. It must hold exactly one `image:` line, and that line must
be `ghcr.io/branchleft/mailgun-shim`, then nothing or a plain tag, then
`@sha256:<64 lowercase hex>`. If that digest is the loaded image's id (and the
sidecar's pin did not claim it first) the image is tagged
`ghcr.io/branchleft/mailgun-shim:sha256-<hex>`, and `_adopt_pinned_spool_image`
then:

1. Asks docker for the Compose file's own reference, tag and all, and requires
   its id to be the loaded id. On a classic image store, or any other mismatch, it
   stops here (`RefusedImage`) with the pin file untouched.
2. Writes `IMAGE=<reference>` to the pin file, atomically (a new `0600` file made
   exclusively beside it, flushed, renamed over it).
3. Runs `systemctl restart branchleft-compose@mail-spool.service` under a
   120-second limit. Compose recreates the container because its image changed.
4. If the restart fails, puts the pin file back as it was (or removes it, if
   there was none) and raises `SpoolRestartFailed`, as `branchleft-deploy` does for
   the stacks it owns. The broker then answers 502 "image failed to load": the
   image is on the host and named, the spool is not moved.

The wrapper is still given no digest. The digest comes from a root-owned file the
signed commit delivered, never from the broker, so a broker that writes any other
archive gets the slot name and moves nothing. The pin file is only ever pointed at
the line the Compose file already carries. Order on a host: the commit's Compose
file is delivered first, then the signed push; a push made while the host's
Compose file still pins another digest names the image under the slot name, moves
nothing, and must be repeated after the delivery.

Proof: `test_branchleft_slot.py` (`RealSlotOpsLoadImageTests`,
`SpoolImagePinDriftGuardTests`), eleven rows of `sabotage_branchleft_slot.py`, and
`test_branchleft_slot_real_docker.py`, which loads a real archive and resolves the
Compose file's own reference.

## _data_directory

The one, slot-derived path to the colour pair's shared SQLite data volume
-- never a caller-supplied path. Mirrors `render-core`'s `demoDataMount`
(`render-core/src/render.ts`): the volume is named `ghost-demo-<uid>-data`,
and `uid` is `UID_BASE + int(slot)` -- the one field
`services/broker/src/app.ts`'s `handleReconcile` enforces must equal the
slot's own allocation before any render happens, so it is safe to
re-derive here from the slot literal alone.

Colour-blind on purpose: `render-core/src/compose.ts`'s `composeDocument`
mounts this same volume into *both* `ghost-a` and `ghost-b` -- one shared
SQLite file per slot, not one per colour -- so a colour argument changes
nothing about which file this opens. `reset` empties this same directory
unless it refuses, see the next section.

## Start creates the slot's volumes

The rendered `compose.yml` declares the slot's three volumes `external: true`
(content, adapters, and the colour pair's shared data volume), so `docker
compose up` fails on one that does not exist. Nothing else in the slot route
creates them, so `start` does, before it starts the unit:
`RealSlotOps.ensure_slot_volumes` reads `<slot dir>/compose.yml` (the same
guarded reader `reset` uses) and runs `docker volume create <name>` for each
name `_slot_volume_names` returns. `docker volume create` on a volume that
exists exits zero and changes nothing, so a second lease, and the colour swap's
`start`, repeat it harmlessly. A create that fails, times out or cannot run
raises and the unit is never started.

The creates run inside the broker's one wrapper call, which it kills at
`BROKER_WRAPPER_TIMEOUT_MS` (30 s by default, `services/broker/src/config.ts`,
the same figure for every verb). `start` runs up to three creates in a row and
then `systemctl start`, so each create gets `_VOLUME_CREATE_TIMEOUT_SECONDS`
(5 s): 15 s at worst, half the default, with the other half left for the unit.
A create on a healthy daemon takes well under a second. A deploy that lowers
the broker's figure has to lower this one with it.

A failed or timed-out create raises `VolumeCreateFailed`, whose message names
the volume and the exit status (or the timeout) and carries docker's stderr on
the same line: whitespace runs collapsed to one space, anything outside
printable ASCII written as `?`, cut at 300 characters. The argv is fixed words
and a validated name, so the output holds no value this process was given
beyond that name; the cut and the plain-ASCII rule keep one bad reply from
filling or forging a log line. `main` prints it as the one stderr line, and the
broker puts that stderr in its log, never in an HTTP body.

This is the one place besides `load` that this process runs the Docker CLI,
and it is narrow on the same terms: the argv is the fixed three words plus a
name that has passed an anchored pattern; there is no shell; there is no path.
`_slot_volume_names` returns only this slot's own `ghost-demo-<uid>-data`
(never another slot's), one `ghost-<slug>-content` and one
`ghost-<slug>-adapters` with a legal slug (the grammar `reset` already
reads), and refuses a file naming two of either kind. Any other key, such as
the mail spool, is never named: those are created elsewhere.

Residual risk, as for `reset`: the names come from a broker-written file, so
a compromised broker can make this process create an empty volume with a legal
content or adapters name. It cannot name another slot's data volume, replace
or empty an existing volume, or reach a path. The data volume is created
root-owned, as `docker volume create` by hand makes it.

A volume `docker volume create` makes has a root-owned `_data` directory,
mode 0755, and the slot's Ghost runs as `<uid>:<uid>` with every capability
dropped, so it could not create its SQLite file in the data volume. After the
creates, `RealSlotOps._own_data_directory` gives that one directory,
`DOCKER_VOLUME_ROOT/ghost-demo-<uid>-data/_data`, to the slot's own `uid:uid`
(`_slot_uid`, the `UID_BASE + slot` the email-batches read already drops to,
and the `user:` the compose file runs the slot as). The name is the slot's own,
never taken from the compose file. The volume directory and `_data` are each
opened `O_NOFOLLOW | O_DIRECTORY` relative to the one before and the owner is
set with `fchown` on the open descriptor, so a link, a non-directory or a swap
after the open is not followed; a link or non-directory raises `RefusedVolume`,
a missing directory raises `VolumeCreateFailed`, and either stops the start.
Only the directory is changed, never what is inside it. A directory the slot
already owns is not touched, so a repeat `start` and the colour swap's `start`
change nothing.

Content and adapters are left alone on purpose: docker copies the image's own
content directory into a fresh content volume with its ownership and mode, which
the slot's uid can write (checked by mounting one that way), and the adapters
volume is mounted `:ro`, so the slot never writes it. If either changes, so
must this.

`reset` never creates a volume, never removes one and never changes an owner:
a slot that was never started has none, and the reset skips a volume directory
that is missing (see below), so it finishes and the next `start` creates them.

## No container is left running

`reset` stops both colour units and then, before anything is read or wiped, asks
Docker which containers of the slot's Compose projects (`demo-<slot>`,
`slot-<slot>`) are still running, stops each, and asks again. It refuses, wiping
nothing, when a container is still listed, a `docker` call fails, or the listing
is not container ids. A unit that reports stopped is not proof: its stop commands
may not have run, and the data under a running Ghost must not be emptied.

## Content volume emptying

`reset` empties the contents of two Docker volumes, after both colours are
stopped and inside the per-slot lock, before it empties the slot directory.
It first refuses, without emptying anything, if the content volume holds an
upload the scanner refused (see "The held-evidence check" below).
A colour unit that is not loaded (never installed, so `systemctl stop` exits
non-zero) or already inactive counts as stopped; any other stop failure aborts
the reset before anything is emptied:

- **The data volume**, `_data_directory(slot)`: the SQLite database and local
  media both colours share.
- **The content volume**, `ghost-<slug>-content`: the rest of Ghost's content
  directory.

Without this a reset handed the next lease the last lease's site: either the
admin plugin could no longer sign in (the site was already set up and the
admin key was forgotten), or, where it has no `forget`, the next visitor was
served the previous visitor's site and personal data.

What it never does:

- It never removes a volume. Both are declared `external: true` in the
  slot's `compose.yml`, so a removed volume breaks the next `docker compose
  up`. Only what is inside `_data` goes; `_data` itself stays.
- It never touches the adapters volume (`ghost-<slug>-adapters`). That is
  read-only platform code, not tenant state. The adapters name is not computed
  anywhere in this file, and a test pins that a reset never names the
  adapters volume in any call it makes.
- The emptying never uses the Docker CLI or socket. The volumes are emptied by direct
  filesystem access under `DOCKER_VOLUME_ROOT`, the same way
  `_data_directory` is already read.

### How the content volume is found

The slug in `ghost-<slug>-content` is not derived from the slot. It comes from
the control plane with each lease, and `handleReconcile` checks only the uid
against the slot. So the wrapper reads the name from the slot's rendered
`compose.yml`, the file the broker writes under the slot directory, before
`reset` empties that directory. This was chosen over pinning a slot-derived
name in `render-core` because the rendered file already carries the name in a
form the standard library can read, so no published package changes.

`_content_volume_name` reads only the top-level `volumes:` block and keeps a
key only if it is exactly `ghost-<slug>-content` with a legal slug (the
`render-core` slug grammar, mirrored here and guarded by a drift test). The
`-data` and `-adapters` volumes, a name holding `/` or `..`, an upper-case or
over-long slug are not candidates. The result is only ever
`DOCKER_VOLUME_ROOT/<name>/_data`, a direct child of the root.

The file is written by the broker, so it is input to a root process.
`read_content_volume_name` opens it `O_NOFOLLOW | O_NONBLOCK`, requires a
regular file of at most 1 MiB, and reads it once. Then:

- No file, a link, a FIFO, an oversize file, unparseable text, or no content
  key: the content volume is skipped. The slot was never configured, and the
  wrapper does not guess a name.
- Two different content-volume keys: `reset` refuses with a nonzero exit
  before it empties anything. It will not pick one.

The name is read before any wipe, so a refusal wipes nothing.

### How the contents are removed

`remove_volume_contents` walks by file descriptor, never by path. The volume
directory and `_data` are each opened `O_NOFOLLOW | O_DIRECTORY` relative to
the one before, then every entry is removed with `unlink` or `rmdir` relative
to its parent's descriptor. A real directory is opened `O_NOFOLLOW`, must be
on the same device as `_data` (so a mount point inside is not crossed), is
emptied, then removed. Anything else, a symlink included, is unlinked as the
link it is: its target is not followed or touched. A directory swapped for a
symlink between the listing and the open fails the `O_NOFOLLOW` open and is
unlinked as a link. A path-based `shutil.rmtree` was rejected because the
tenant's own container writes into these volumes, so the check-then-use race
is the case to expect. Nesting deeper than 64 directories is refused rather
than recursed into.

A missing volume directory or `_data` means the volume was never created and
is skipped. A volume directory or `_data` that is a symlink or not a
directory is refused with a nonzero exit and nothing is removed from it. The
data volume is emptied first: if it is refused, the slot directory and env
files are left in place, so the reset fails closed and the lease is not
handed over. A retry still finds `compose.yml`.

### The held-evidence check

The upload scanner keeps the refused bytes of an upload, and a refusal record
beside them, in the content volume's `_data/quarantine` directory. Those bytes
are evidence, so `reset` refuses if that directory holds any entry whose name
contains `.refused.json`. "Contains", not "ends with": the scanner writes a
record through a temporary file named after it, and a crash can leave only
that file.

It refuses on a `sealed-item-<n>.claim` file too. The scanner creates that
empty file to number a sealed match just before it writes the match's record,
so a claim with no record means a seal was cut short.

- The check runs after both colour units are stopped and the content volume's
  name is read, and before the occupant's mail is purged, the occupancy record
  is deleted, or anything is wiped. The stops are the only change made before
  it, so an upload refused between the check and the wipe cannot be lost.
- Any entry counts, whatever it holds. No record is opened or parsed.
- A missing volume, `_data` or quarantine passes: a demo that never had an
  upload has none. A quarantine holding only the scanner's bytes and sidecars
  (`<digest>`, `<digest>.holds.json`, `<digest>.copies.json`) passes too.
- A link, a non-directory, or any failure to open or list the quarantine
  refuses. An unreadable quarantine is not an empty one, and a wipe that cannot
  see a record would destroy the evidence it was asked to keep.
- The refusal exits non-zero with a fixed sentence that names no digest, file
  or count. Nothing is emptied, and the slot directory and env files stay where
  they were.

For an operator: the reset fails, the slot's files stay as they were, and the
slot is not reset for a new lease. The wrapper does not remove the record. The
record is for someone to read, and clearing it is a decision, not a retry.

### Residual risk

The content volume name comes from a broker-written file, and the slug is not
fixed per slot, so the wrapper cannot check that the named volume belongs to
this slot. A compromised broker could write another demo slot's content volume
into this slot's `compose.yml` and have that emptied by a reset. The broker
already writes every slot's artefacts. The name can never reach a `-data` volume, an `-adapters`
volume, or anything outside `DOCKER_VOLUME_ROOT`. The pattern does not require
a `demo-` prefix: a demo's slug changes every lease, so a prefix would be a
guess and could skip a wipe it should have made.

## _open_slot_db_no_follow

Opens `path` read-only, refusing anything but a plain regular file owned
by `expected_uid` -- and never the file a second lookup might resolve to.

**What this is, and what it is not.** The volume this path lives in is
written by the tenant's own Ghost container (`render-core/src/compose.ts`
runs it as `user: "<uid>:<uid>"`), so the *name* `email-batches` opens is
chosen by code the tenant controls. This check screens the *first* open,
and only the first: `O_NOFOLLOW` refuses a symlink outright here;
`O_NONBLOCK` means opening a FIFO or several device types returns
immediately rather than blocking (a documented no-op for a regular file,
so it costs a correct caller nothing); `fstat` on the already-open
descriptor -- never a second `stat()` on the name, which a rename could
race -- proves what this call actually opened is a regular file owned by
exactly `expected_uid`.

**It does not bind sqlite to this exact descriptor.**
`_count_submitting_from_fd` hands sqlite this fd's own `/dev/fd/<n>` path
rather than `path` again, which looks like it should be equivalent to
querying the descriptor directly -- it is not: sqlite's own unix VFS
canonicalises that path back to a name (`readlink`s through it) and
reopens *that*, so a rename raced in between this check and sqlite's own
open can still swap what actually gets read. This function is a
first-open pre-screen, never sqlite's binding guarantee. **The privilege
drop is what actually matters here** (`_read_submitting_count_as_uid`'s
own doc comment): by the time this runs, the caller already has no rights
beyond the slot's own uid, so the *worst* a won rename race achieves is a
wrong count for the tenant's own already-owned data -- never a read of
anything owned by another slot or by root. A FIFO or device swapped in
after this check is still caught: sqlite's own open has no `O_NONBLOCK` of
its own, so it can block, but `_read_submitting_count_as_uid`'s hard
wall-clock timeout kills a wedged child regardless, fail-closed.

Returns an open fd the caller owns and must close.

## _count_submitting_from_fd

Runs `_SUBMITTING_COUNT_QUERY` via `fd`'s own `/dev/fd/<n>` path --
**not a guarantee that sqlite reads exactly the descriptor
`_open_slot_db_no_follow` already validated.** `/dev/fd/<n>` looks like a
bound alias for the open file, but sqlite's own unix VFS canonicalises
every path it is given, `/dev/fd/<n>` included: it `readlink`s through to
the underlying name and reopens *that*, not the file descriptor number. A
rename raced in between the fstat check and this call can therefore still
change what sqlite actually reads. See `_open_slot_db_no_follow` above for
why this is a first-open pre-screen rather than sqlite's own binding
guarantee, and why the privilege drop -- not this function -- is what
actually keeps the read inside the slot's own rights.

## _read_submitting_count

The core, privilege-agnostic check: select the one candidate path by name,
open it refusing anything but a regular file owned by `expected_uid`
(`_open_slot_db_no_follow`'s own first-open pre-screen), then run the one
fixed count query (`_count_submitting_from_fd`, whose own section above
covers what that pre-screen does and does not bind). Safe to call directly
when the caller is already running as `expected_uid` -- every test in this
module does, since a test process is never root -- or from inside the
privilege-dropped child `_read_submitting_count_as_uid` forks, which is
what actually keeps a race here confined to the slot's own rights.

## _read_submitting_count_as_uid

Runs `_read_submitting_count` in a forked child that has dropped to
`uid`/`gid` *before* touching anything the tenant's container wrote -- so
root itself never opens a path the tenant chose; only a process with
exactly the tenant's own rights does. **This drop is the binding
control**, not `_open_slot_db_no_follow`'s own O_NOFOLLOW/fstat/owner
checks (see that section above for why sqlite's later reopen-by-name can
still race past them): once privilege is dropped, the worst any such race
can do is hand the tenant a wrong count for its own already-owned data,
never a read of another slot's or root's. The still-privileged parent
never drops anything itself: it enforces `_READ_TIMEOUT_SECONDS` as a hard
wall-clock bound, killing the child outright on a timeout rather than
trusting `O_NONBLOCK` alone to rule out every way this could wedge, and it
never trusts the child's own claim of success without checking the child
actually reports having run as `uid` -- a child that could not drop
privilege (or one that had that call silently disabled) reports its
*real* uid instead, which the parent catches here rather than returning a
count read at the wrong privilege.

## parse_invocation

The one function that decides whether argv is legal.

Checks length first, then membership of each element in its own closed
set -- `argv[i] in ALLOWED_SET`, always. Nothing here calls `.split()`,
`.join()`, `" ".join()` or any string formatting on argv itself before
comparing it; the only formatting in this module happens *after*
validation, when building the unit name or path from an already-checked
slot/colour. That absence is the property under test: a caller that
reduces argv to a string at any point before this function returns
reproduces sudo's own defect on the second layer, in the one place that
exists to not have it.

`load`'s argument is checked by the same discipline as everything else
here: membership in a closed set, just one of size one
(`{IMAGE_LOAD_PATH}`) rather than seven or two. A single shell-quoted
argument `"load /var/.../image.tar"` -- sudo's own `'0 reset'` defect,
reproduced for this verb -- has `len(argv) == 1` and falls straight
through to the final `raise`, exactly like a bare `"0 reset"` does; there
is no separate branch for it to slip past.

## RealSlotOps.load_image

Opens `path` (always `IMAGE_LOAD_PATH` -- `parse_invocation` accepts no
other value) with `O_NOFOLLOW` and `O_NONBLOCK`: a symlink planted at that
exact leaf is refused by the kernel's own open(2) rather than followed,
and a FIFO planted there returns at once instead of blocking this
process -- which runs as root -- until some writer chooses to appear (a
compromised broker can `mkfifo` at this path exactly as easily as it can
write a regular file). `fstat`s the resulting descriptor -- never a second
`os.stat(path)`, which would re-resolve the name and reopen exactly the race
`O_NOFOLLOW` closes -- and requires a regular file, no larger than
`IMAGE_LOAD_MAX_BYTES`, owned by the broker account. The wrapper then reads
exactly the `st_size` bytes recorded at that `fstat`, in chunks, from the
same descriptor and writes them into a pipe that is `docker load`'s stdin.
The copy is capped at that size: a file that grows after the `fstat` is cut
off, and a file that ends early is an error. `O_NONBLOCK` stays set; on a
regular file it does not make reads block, so nothing depends on clearing
it. Docker never sees the descriptor or `path`, so it never resolves `path`
a second time either.

`docker load` runs as `timeout --signal=KILL IMAGE_LOAD_TIMEOUT_SECONDS
docker load`, in its own session and process group. The deadline is enforced
by `timeout`, a process outside this wrapper, so it still holds if the
wrapper is killed. If the file ends early, the wrapper kills docker's process
group before it closes the pipe, so docker never sees a clean end of archive.
If docker exits 0 before it has read every byte, the wrapper raises an error.

Exceptions `load_image` raises, and when:

- `RefusedImage`: a pre-load check above fails (cannot open, not a regular
  file, over `IMAGE_LOAD_MAX_BYTES`, or not owned by the broker account), or
  after the load what docker printed is not exactly one unnamed image id the
  engine confirms (see "Loaded image is tagged by its id").
- `RuntimeError`: the file ends before `st_size` bytes are read, or docker
  exits 0 without reading the whole archive.
- `subprocess.TimeoutExpired`: `docker load` runs out its deadline.
- `subprocess.CalledProcessError`: `docker load` exits non-zero, or the id
  check or the tag does.
- `OSError`: reading the file, or starting `docker load`, fails.

Not guaranteed by this code: that the bytes are the ones the broker intended.
The broker can still write whatever bytes it likes into the file; the owner
check, not the size cap or the timeout, is the content control (see "What
load pins, precisely" above). Whether sudo relays a signal from the broker
through to this wrapper on a real host has **not been verified**; the timeout
above does not depend on that relay.

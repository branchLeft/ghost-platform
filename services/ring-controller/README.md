# ring-controller

The per-tenant bump state machine and its abort flag
(design: the version and upgrades design
§04/§05, with §03 for the gate set and the watcher this component sits
beside). Deterministic software with no model in its path -- it compares
a released digest against a pinned one, drives one tenant's bump through
backup, apply, verify and, on failure or abort, revert, and pages a
person when it runs out of moves. It exercises no judgement of its own:
every genuine decision (a major version, an irreversible migration, a
failed gate) is settled upstream of this module by refusal, never by a
person approving the release.

## What this module is, and is not

`src/bumpStateMachine.ts` is pure sequencing and abort logic. Every side
effect -- taking a backup, running the blue/green migration, checking
health, flipping the traffic flag back, tearing down a colour, paging,
and persisting the current step -- is passed in as a `BumpDependencies`
object, never called directly. That is what keeps this story's own tests
pure-code against a fake slot, and what keeps this module from
reimplementing:

- the backup worker's on-demand, per-tenant dump and its floor assertion
  -- `backup()`'s result shape is modelled on that worker's own dump
  result, not a second implementation of it;
- the broker's colour swap -- `apply()` stands in for whatever call
  starts the swap and is awaited to completion, never interrupted;
- the drained-colour restore -- out of this module's scope entirely.
  `revertTraffic()` is a flag change back to the still-running old
  colour, never a restore; the restore path is the incident branch the
  design keeps unreachable for the whole bake window, and this component
  does not open it.

## No verified backup, no bump

`createVerifiedBackup(tenantId, takeDump)` (`src/verifiedBackup.ts`) is the
`backup()` a tenant's `BumpStateMachine` runs in `backing-up`. It asks for an
on-demand dump of that one tenant and judges it by the dump's floor assertion,
never its exit code: the dump is for this tenant, no floor table is missing,
at least one floor table was seen, the worker reports it ok, and a copy was
stored. Anything else, a throw included, is `backup-failed` and the migration
never starts. `takeDump` is wired to the backup worker's `run_tenant_dump`.

## Rings

`runRelease` (`src/ringController.ts`) takes one already-published image
digest through four rings in a fixed order: slot 0's canaries, the demos,
entry, then professional (LLD-4 §04/§06b). It is the sequencer that sits
above the per-tenant state machine. It decides nothing a person should
decide, and it has no model in its path (D37).

1. **Pre-flight.** It refuses to run if the environment it is handed holds a
   model key or an agent binary is on its `PATH`. A major or irreversible
   release (`route: 'consent'`, the refused route) is refused with no gate
   run and no bump, so tenants stay on the current version. The refusal is
   raised as an operational alert and a filed work item by the hold sink the
   caller injects (`RingControllerDependencies.hold`).
2. **Gates.** The gates run once, on slot 0, and the report must be for the
   release digest. Any red gate, no gates at all, or another digest holds
   the release before any tenant is touched.
3. **Rings, in order, one tenant at a time.** A tenant that does not reach
   `done` stops the release. There is no fleet-wide undo.
4. **Bake, then advance.** A ring advances only when its bake window has
   elapsed, every member is healthy and reports the release digest, and no
   error was reported since the ring started. The timer alone never
   advances a ring. An empty ring still waits out its window.
5. **No ring 2 without MySQL.** The entry ring is not entered unless ring 0
   held a MySQL tenant that reached `done` and stayed healthy (U6).

Who is in which ring is computed each tick, never listed by hand, and never
code in the controller itself. `createRegisterMembership`
(`src/registerRingMembership.ts`) reads the tenant register's export once per
tick and places each tenant by a rule over its `kind`: ring 0 is the committed
list of two canaries (demo slot 0 and tenant zero, as opaque ids,
`RING_ZERO_CANARY_IDS`), ring 1 is every other demo slot, ring 2 is every other
paying tenant (entry and professional together, until the register has a tier
field), and ring 3 is empty. Every tenant in the register must land in exactly
one ring or the tick holds, so a tenant can be neither stranded on an old Ghost
nor bumped twice. `parseRingAssignments` (`src/ringMembership.ts`) refuses
anything but all four rings named once with each tenant in exactly one, and
`createListMembers` turns the result into `listMembers`.

A tenant's engine is read from the running site (the database client Ghost
reports), then checked against the engine its kind implies, so nothing can
satisfy rule 5 by being labelled MySQL: a site that is labelled for MySQL and
is not running it holds the tick. The register export and the site reader are
interfaces (`ReadRegister`, `RunningEngineReader`); until each is delivered the
`unavailable*` stand-ins throw, and every tick holds.

A red gate, a major release or a regression is a hold, not a page: tenants
stay on the current version, and the hold is raised as an operational alert
and a filed work item. No person approves a release to get past it. The only page is the state machine's own `failed-unsafe`.
Everything reaching a host is injected (`RingControllerDependencies`), the
clock included, so the tests drive whole releases against fakes and a fake
clock. `package.json` declares no runtime dependencies, and a test asserts it.
The narrative is in `src/README.md`.

## One Ghost colour at a time (Mode A)

The owner's ruling of 19 November: a tenant never
runs two Ghost colours. Two Ghosts on one database both run
`resumeInterruptedSends()` at boot and both poll for welcome mail, so a
newsletter or a welcome mail can go twice, and nothing in the database refuses
the second set of rows. `src/colourSwitch.ts` is the swap that makes the
overlap impossible, and it replaces the overlap `apply()` was first drawn
with (the new colour booting beside the old one for a bake window).

The sequence, against an injected `ColourHost`: pull the new image and check
its migrations on a scratch copy **while the old colour runs**
(`prepare`); stop the old colour and wait for it to exit; read the host to
confirm no process is left; start the new colour and wait for health. If the
new colour does not come up, it is stopped and confirmed the same way and the
old colour is started again on its old image. Rollback (`rollbackColour`, and
the state machine's `revertTraffic()`) is the same function with the plan
turned round. `colourSwitchDependencies` supplies `apply`, `revertTraffic` and
`stopColour` for `BumpDependencies`; in Mode A `stopColour` only makes sure a
colour is down, which after a switch it already is.

Two layers hold the invariant, and each is tested to be needed: the switch
reads the host and refuses to start a colour while the other has a process
(the guard, in `guardedStart`), and it stops the old colour and reads the host
again before it starts anything (the confirm, in `stopAndConfirm`). The host
side of the contract is that `stop` resolves only once the process has exited,
and `start` is run against a document that carries that colour alone (the
tenant component's `activeColour`, `infra/tenant/index.md#one-colour-at-a-time`),
so even a start that skipped the guard could not leave the old colour's
service in the file.

What this costs, stated plainly: the tenant is down between the stop and the
new colour's first healthy response. That is why the owner asked for swaps in
the 03:00 window, a policy the ring controller's policy file carries. A crash
inside the switch leaves one colour or none, never two; `switchColour` starts
from whatever the host reports, so running it again is safe.

What the tests prove (`test/unit/colourSwitch*.test.ts`): against a fake host
that counts a process from the moment `start` is called, because Ghost's boot
work runs then, the most processes alive at once never exceeds one, across the
happy path, rollback, a broken new image, and every single fault (a call that
throws, fails, or a stop that returns while the process lives) on every call
of a switch followed by its rollback, in both directions. The sabotage pairs
break the stop, the guard and the confirm in a copy of the source and show
two Ghosts up; the real module shows one. The tenant component's own part,
that `compose.yml` never carries two Ghost services, is
`infra/tenant/one-colour.test.ts`.

What is not here: the real `ColourHost` (the docker and systemd calls on the
app host, and the scratch-copy migration check),
and the 03:00 window policy.

## Unattended minors: the decision, switched off

`src/minorEligibility.ts` is a pure function, `decideUnattendedMinor`, that
says whether a release may reach tenants with no person in the loop, and
`src/unattendedMinor.ts` is the thin entry (`runUnattendedMinor`) that asks it
and then hands an eligible release to `runRelease` unchanged. Nothing calls
that entry yet, and the flag is off, so this changes no behaviour.

A release is eligible only when all of these hold, checked in this order:

1. **The flag is on.** `RING_CONTROLLER_UNATTENDED_MINOR` in the environment
   handed to the controller, exactly the word `on`. Absent, empty or any other
   text (`true`, `1`, `ON`) is off. Off returns `declined`: nothing runs and
   nothing is raised, because an off switch is not an incident.
2. **Both versions are plain `X.Y.Z` tags.** A pre-release, a build suffix or
   anything else is unreadable and refused, as an unreadable version is
   treated as a major elsewhere in the upgrade path.
3. **It is not a major.** A higher major is refused even when the route says
   `fast-path`, so a mislabelled route cannot carry a major through.
4. **It is newer than the running version, in the same major.**
5. **The route is `fast-path`.** The release classifier's refusal stands.
6. **A restore drill has passed recently.** The caller supplies the drill's
   latest record (`passed` or `failed`, and when it finished). A missing,
   failed, future-dated or non-finite record is unmet, as is one older than
   `RESTORE_DRILL_MAX_AGE_MS` (eight days, since the drill is weekly).

The rollback route under the owner's forward-only ruling is a restore of the
backup taken just before a tenant's bump, never an automatic migration down.
That is why the drill is a precondition and not a courtesy: while it has not
passed, the controller refuses every release even with the flag on, and the
refusal is a hold (an operational alert and a filed work item, the same sink
as every other hold), not a page. A refusal maps onto the existing hold
reasons (`consent-required` for a major or a consent route) plus two new ones,
`restore-drill-unmet` and `version-not-eligible`.

What this does not do: read the drill's record from wherever it is kept, read
the running version from the fleet, or enable anything. Those are the wiring
the caller supplies, and switching the flag on waits on the drill passing.

## Running this: one long-lived process, not a pipeline job

This runs as a single, long-lived controller process, not as a scheduled
CI job. Two reasons, both structural rather than stylistic:

1. **Every tenant's ring, including private ones, would otherwise have to
   run against a public automation surface.** A workflow triggered from
   this repo executes in the open, and a private tenant's bump has no way
   to stay off it -- the automation itself would be the disclosure. A
   long-lived process run privately has no such leak.
2. **The step this exists to protect is operationally sensitive.** A
   tenant caught mid-`applying` when the runner disappears (a job
   cancelled, a runner evicted, a workflow timeout) is exactly the
   unrecoverable half-applied state the whole design exists to avoid --
   and a triggered job, by construction, can be killed between any two
   steps. A process this repo owns end-to-end can guarantee the one thing
   that matters instead: the migration step is always awaited to
   completion, and a crash anywhere else recovers safely on restart (see
   "Crash recovery" below).

`src/applyLock.ts`'s in-process mutex is therefore sufficient for "at
most one tenant ever in `applying`" only because exactly one process ever
runs it. `src/processLock.ts` enforces that structurally, on a kernel
primitive rather than a lock file: it binds a Unix domain socket in
Linux's abstract namespace (no filesystem entry, identified by a leading
NUL byte). The bind is one atomic kernel call, so there is no window
where a second process could observe the name as unclaimed; a second
`ring-controller` gets `EADDRINUSE` and refuses to run; and the kernel
itself frees the name the instant the holder exits, for any reason
including a crash, so there is nothing stale left to detect or reclaim.

**This targets Linux hosts.** The abstract namespace does not exist on
macOS or other BSDs; `acquireProcessLock`'s `path` option exists so tests
can bind a portable, filesystem-backed Unix socket instead (same
primitive, same guarantees, just visible on disk) and run everywhere,
while production always uses the default abstract path. A second,
coarser layer lives outside this code: deploy as a plain
`ring-controller.service` systemd unit (never a templated
`ring-controller@.service`), so systemd itself only ever manages one
instance.

## Crash recovery

Every state change is durably recorded (`src/tenantStateStore.ts`, an
atomic write -- temp file, fsync, rename, fsync the directory -- so a
reader never observes a half-written record) before the side effect for
that state runs. On restart, `src/recovery.ts` reads every persisted
record and resumes or cancels each one per the same table `abort()`
already drives at runtime:

- `pending` / `backing-up` / `backed-up` -- cancel cleanly; nothing
  uninterruptible was in flight.
- `applying` -- **never re-entered.** `apply()` is not called a second
  time, whatever the crash actually left mid-flight. Recovery first waits
  for `awaitApplySettled()` to confirm, with positive evidence (not
  merely a free `migrations_lock`, which is also true before a migration
  has even started), that *this* apply's migration has actually ended --
  bounded by a timeout, with a throw or a timeout both read as "cannot
  tell". Only once settled does it run the same verify-then-decide tail a
  live, successful `apply()` reaches; an outcome that cannot be confirmed
  settled goes straight to `failed-unsafe`, never to `verify()`,
  `revertTraffic()` or `stopColour()`, any of which could act on a colour
  still mid-migration. A saved abort on the record turns a settled, healthy
  outcome into a revert, never `done`.
- `verifying` / `reverting` -- revert; the process died before finding
  out whether the new colour was healthy, so the same rule as a live
  abort landing here applies.
- `reverted` -- retry the new colour's teardown; a flag change and a
  teardown are both safe to repeat.
- `closing` -- retry the old colour's teardown and record `closed`; the
  bake window had already elapsed clean and `done` had already been
  claimed, so nothing about that decision is re-made.
- `done` -- rehydrated with no action: the bake window is still open and
  the state on disk is already correct, but with no machine reconstructed
  for it, a later `closeBakeWindow()` or `abortAfterDone()` would have
  nothing to act on. A `done` whose record carries a saved abort is
  reverted instead: nobody will watch its bake.
- `closed`, `backup-failed`, `cancelled` -- already resting states; no
  action.
- `failed-unsafe` -- resting only once `pageSent: true`. A record still
  showing `pageSent: false` means the crash landed between recording the
  state and the page actually going out: recovery pages now (see "at
  least once" below), never treating an unpaged failure as settled.

## The state names are incidental; the behaviour is not

Four things are load-bearing, all proven by test
(`test/unit/bumpStateMachine.test.ts`, `test/unit/recovery.test.ts`):

1. A tenant in `applying` is never interrupted -- `apply()` is always
   awaited to completion, abort requested or not -- and never re-entered
   after a crash either.
2. Abort acts per tenant, per the table (`pending`/`backing-up`/`backed-up`
   cancel; `applying` waits; `verifying`/`done` revert). There is no
   fleet-wide undo.
3. At most one tenant is ever in `applying`. `src/applyLock.ts` enforces
   this structurally within the one process that ever runs it -- proven by
   a sabotage pair: the same `apply()` body, run through the lock, never
   overlaps; run directly with nothing serialising it, it does.
   `src/processLock.ts` enforces that there is only ever one such
   process, on a kernel primitive (a bound Unix domain socket) rather
   than a lock file and a reclaim protocol: a second process's bind fails
   with `EADDRINUSE`. Proven against a real, separate process, killed
   with `SIGKILL`, twice: against the portable filesystem-backed seam
   (`test/unit/processLock.test.ts`); and on real Linux, against the
   actual abstract-namespace path production uses, confirmed via
   `/proc/net/unix` -- via a standalone harness run in a `node:26`
   container against the compiled module. The equivalent
   `it.skipIf(process.platform !== 'linux')` test in the suite itself
   passes when run directly on a Linux host or container with its own
   `pnpm install`; it is not run by `vitest` inside the harness above. `recoverFromApplying` holds the same lock for its
   whole settle-and-verify tail, so the invariant holds structurally
   during recovery too, not by convention.
4. `failed-unsafe` pages **at least once**, ever, per bump -- not exactly
   once. A crash between `page()` returning and persisting `pageSent:
   true` pages again on the next restart, rather than risking the one
   page a tenant automation could neither verify nor undo being silently
   lost; the rare duplicate carries a stable per-bump `dedupeKey` so
   whatever real paging system this wires to collapses it. `run()`
   refuses to be called a second time on the same instance -- there is no
   automatic retry of the *bump itself* to disable, because there is no
   path back into `run()` at all once a bump has reached any terminal
   state.

`closeBakeWindow()` and `abortAfterDone()` are the only two calls that
ever act on a tenant sitting in `done`, and a single synchronous claim
(no `await` between the check and the write) guarantees only one of them
ever proceeds, even when both are called in the same tick -- otherwise a
bake-window close and a post-`done` health-regression revert could race
to stop or revert the same colour.

## Promotion record

`src/promotionChainLog.ts` is the controller's own append-only record of
every slot promotion: one Ed25519-signed entry per slot per promotion, each
carrying the hash of the entry before it. `append` verifies the whole file
first and refuses, writing nothing, when the chain or a signature does not
verify. Tests: `test/unit/promotionChainLog.test.ts`, and a sabotage pair for
each check in `test/unit/promotionChainLogSabotage.test.ts`. The format, what
it detects and the one thing it cannot detect alone (removal of the last
entries, closed by a head held elsewhere) are in `src/README.md`.

`runRelease` records each member before it stops that member's old colour
(`recordPromotion`), and holds the release when a record cannot be written.
`src/signingKeyFile.ts` loads the key from a file only the service account
can read, and `src/promotionRecorder.ts` keeps the recorded head beside the
log; the permission model, the four path variables and what the head does and
does not anchor are in `src/README.md`. The role that makes the key and the
copy kept off the host are not built here.

## The hold sink

`createHoldSink` is `RingControllerDependencies.hold`. A hold is an
operational alert and an incident, and never a page: it is not in the page
register and nothing here reaches the pager.

- **Raised means durable.** `hold()` writes a record under `<state>/holds/`
  (atomically, one file per digest, reason and ring) and then rewrites the
  hold gauge. It resolves only after both, and rejects, with nothing counted
  as raised, if either fails. A second hold with the same key writes nothing
  new and files nothing. The record carries no `detail`.
- **The gauge** is a textfile for `node_exporter`, in the directory named by
  `RING_CONTROLLER_HOLD_GAUGE_DIR` (it must exist; the unit must be able to
  write it). `ring_controller_hold_open` counts open holds by reason and ring
  (the warning alert), and `ring_controller_hold_unfiled_age_seconds` is the
  age of the oldest hold with no filed item (the second alert, at an hour).
  `ring_controller_hold_records_unreadable` counts record files on this host
  that cannot be read; the gauge skips each one and still counts the rest, so
  one corrupt file never stops the open-hold series from updating (its own
  alert, at any count above zero). The rules and the route are in `shared-infra`.
- **Filing is `fileUnfiled()`**, called at the start and the end of every
  tick. It retries every record with no filed item, files one incident issue
  in the tracker through a GitHub App, and sets `filed` only from the
  tracker's answer. The filer is write-only: it never lists or reads the
  tracker, and no label is probed. Idempotence is the record's: a record with
  `filed` set is never filed again, so a filing is made once per hold.
- **No GitHub App on the host is a valid state.** Unconfigured is decided by the
  two ids alone (`RING_CONTROLLER_HOLD_APP_ID`,
  `RING_CONTROLLER_HOLD_APP_INSTALLATION_ID`): when both are empty, whatever the
  key file path says, the sink's filer refuses with `not-configured` and makes
  no request. Holds are recorded and alerted, and stay unfiled. Exactly one id
  set is a configuration error and throws, naming the other. With both ids set,
  `RING_CONTROLLER_HOLD_APP_KEY_FILE` must be an absolute path. The App key is
  read from its file each time, under the signing key's permission rules. A key
  that is not placed, or is refused, is a failure: the record stays unfiled and
  the age gauge climbs.
- **A create is never repeated on a lost answer.** Before a create is sent the
  record gets `attemptedAt`. A refused create (a definite answer) clears it, and
  the next tick may file again. A create whose answer is lost, timed out or
  unreadable leaves the mark standing with `lastFailure: unanswered`: the filer
  is not called again for that hold, so a duplicate item is never made by a
  retry. The age gauge shows the hold as unfiled until someone resolves it by
  hand.
- **Labels are not assumed to exist.** A create that the tracker refuses
  because a label is missing is sent once more without labels, and the item
  then carries none of them.
- **The incident lifecycle is the estate's own.** The item is an issue
  labelled `incident` in the tracker, and says it closes only with a link to
  its entry in `INCIDENTS.md` of the operations docs (standards OPS-5), written
  by an agent the owner starts. Filing starts no agent and the controller never
  waits on the item.
- `resolve(digest)` marks a release's open holds resolved, so the gauge stops
  reporting them; the record and the filed item stay.

The sabotage pairs are `test/unit/holdSinkSabotage.test.ts`: a write error
swallowed or not awaited, a hold that ignores its own record, a hold that files
before it returns, a sink that files a filed record again, a filer that reads
the tracker before it files, a filer that carries on without the key, a sink
that records a failed filing as filed, and a sink that throws on empty App
inputs, a sink that ignores the attempted mark, and a filer that does not retry
a refused label each go red in a copy of the source and green in the real one.

## The release it is given

`createReadRelease()` (`src/releaseSource.ts`) reads the one release a tick
takes through the rings: digest, version and route. There is no input ledger.
A candidate is a published GitHub Release tagged `promotion-<digest hex>` with
one `promotion-predicate.json` asset. The tag only says which digest to look at.
The authority is the `promotion/v1` attestation on that digest, verified with
`gh attestation verify` against the `promote-candidate.yml` signer on
`refs/heads/main`, read from the registry's own bundle (no GitHub account is
needed). Digest, version and route come from the verified statement alone, and
the asset must agree with it.

The reading is `release`, `none` (nothing published) or `refused` (published, but
unreadable, unverifiable or malformed). Neither of the last two carries a
release, and there is no default. Only the newest candidate is examined: a
refused newest candidate is never replaced by an older one. The verifier child
gets a minimal environment, no shell, and is killed at its deadline. The
`consent` route is returned as it is signed; `runRelease` refuses it.

Not built here: the workflow that publishes a candidate, the host entry's use
of this adapter (a refused or absent reading must become a hold or a refused
tick), and a hold reason for an unverifiable release.

## What this module deliberately does not build

Resolved by a recorded owner ruling: the controller never undoes a
migration automatically. There is no automatic migration-down, anywhere
in this module. `revertTraffic()` is always a routing decision, never a
schema one. Once `closeBakeWindow()` has run -- the old colour stopped,
nothing wrong found -- a later fault is `failed-unsafe`: it pages, it
does not retry, and it does not reach for the restore path the design
already rules no automation may depend on routinely.

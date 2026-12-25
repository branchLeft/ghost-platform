# store.ts

The shim's storage seam: tenant keys, delivery events, suppressions and the
durable send queue, in one SQLite file reached through Drizzle ORM on the
`better-sqlite3` driver. The driver is synchronous, so every store method and
every transaction is synchronous too.

SQLite is durable across restarts with nothing to provision, which is what a
single host with a persistent disk needs: no cloud database, no separate queue
service. It is not built for multi-instance coordination — a local file is not
shared between hosts — and this service needs none at its single-instance,
single-tenant-credentials scale.

## Opening the file

`createSqliteStore(filename)` opens the file, switches it to write-ahead
logging, then migrates it ([`migrate.ts`](migrate.ts)) before building the
store.

- **The busy timeout (5 seconds) is set when the connection opens**, before any
  statement runs. SQLite's own default is 0 — fail at once on `SQLITE_BUSY` —
  and the `journal_mode = WAL` switch itself takes a lock that another process
  opening the same file (the CLI, run directly against it) can hold at that
  moment. With the timeout already in force, even that first statement waits
  rather than failing.
- **WAL, not SQLite's default rollback journal**: the CLI (`register`, `list`,
  `events`) opens this same file while the service runs, and a
  snapshot-consistent backup must read the file without blocking the service's
  writes. `PRAGMA journal_mode` returns the mode it actually ended up in — it can
  silently fall back, for example on some network filesystems — so the store
  reads it back and refuses to start rather than run every write unprotected
  without saying so. `assertWalEnabled` is exported so that refusal, which a
  real local file never reaches, can be tested directly. `:memory:` databases
  report `memory` and are exempt.
- If the WAL check or the migration throws, the connection is closed before the
  error propagates.

## A replayed batch is refused

`enqueueBatch` drops any recipient already queued for the same domain and
`emailId` (Ghost's newsletter id), in the same transaction as the insert. The
copy it finds must be `pending`, `held`, `sent` or `delivered`: a copy that
`failed` or was `suppressed` is not a copy, so a real retry gets through. A
call whose recipients are all dropped writes no batch row, and the route
still answers "Queued", so Ghost sees nothing odd. Mail with no `emailId`
(welcome, sign-in) is not checked.

The route's own dedup only covers one send; this covers the same newsletter
arriving again (a retry after a lost reply, a resumed send, two colours).
`idx_queue_batches_domain_email` finds the batches of one newsletter; the
recipient lookup then uses the `(batch_id, recipient)` primary key. Entries
last as long as `cleanupCompletedBatches` keeps the batch.

## Schema and migrations

[`schema.ts`](schema.ts) is the current schema. [`drizzle/`](../drizzle) holds
the versioned migrations drizzle-kit writes from it, with a snapshot per
migration in `drizzle/meta/`:

| #   | Migration                   | What it does                                                                                                                                                                                                                                         |
| --- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0   | `0000_pre_drain_baseline`   | The schema as a host running the pre-drain release has it: the baseline. Generated.                                                                                                                                                                  |
| 1   | `0001_drain_handover`       | Converts the queue to the drain shape in place. Hand-written; see [the drain-handover migration](#the-drain-handover-migration).                                                                                                                     |
| 2   | `0002_sender_domain`        | Adds `tenants.sender_domain`. Generated.                                                                                                                                                                                                             |
| 3   | `0003_sender_local_part`    | Adds `tenants.sender_local_part` (NULL on every existing row) and the unique index `idx_tenants_sender_address`. Generated.                                                                                                                          |
| 4   | `0004_replay_dedupe_index`  | Adds the index `idx_queue_batches_domain_email`. Generated; see [a replayed batch is refused](#a-replayed-batch-is-refused).                                                                                                                         |
| 5   | `0005_demo_lease`           | Adds `tenants.lease_id` and `queue_batches.lease_id` (NULL on every existing row) and the index `idx_queue_batches_lease`. Generated; see [the lease a batch belongs to](#the-lease-a-batch-belongs-to).                                             |
| 6   | `0006_suppression_removals` | Adds the table `suppression_removals` (domain, recipient, removed_at), the column `events.queue_id` and the index `idx_events_recipient_time`. Hand-written to drizzle-kit's shape; see [temporary failures in a row](#temporary-failures-in-a-row). |

To change the schema: edit `schema.ts`, run
`pnpm exec drizzle-kit generate --name <what-it-does>` in this package, and commit
the new SQL and its `meta/` files together. `pnpm exec drizzle-kit generate` with no
changes pending must report nothing to migrate, and `pnpm exec drizzle-kit check`
must pass. A migration is an expand (new tables, new nullable or defaulted
columns) or a contract (removing what nothing reads any more), never both, so
the previous release keeps working against the new schema.

The runner, `migrateStore`, reads the same files and the same ledger table
(`__drizzle_migrations`) as drizzle's own migrator, so drizzle-kit sees one
history. It differs from drizzle's `migrate()` in one way that matters here:
**the whole run is one `IMMEDIATE` transaction** — creating the ledger, reading
it, baselining an old database and applying every pending migration. drizzle's
own migrator reads the ledger before it takes a write lock, so two processes
opening the same file at once can both decide a migration is pending and the
second then fails on the first one's work. Under one `IMMEDIATE` transaction the
second opener waits (up to the busy timeout) and then reads a ledger that
already records everything: it has nothing to do. A failed statement rolls back
the whole run, including the ledger rows; nothing is ever half-applied.

A statement's failure is reported as `Migration <n> failed: <SQLite's reason>`,
with drizzle's own error kept as the cause: drizzle's message on its own names
only the statement, never the reason.

### Databases older than the ledger

A file written before this release has no `__drizzle_migrations` table. When the
ledger is empty but a `tenants` table exists, the runner records every migration
the file's shape already reflects, then applies the rest as usual:

| `queue_recipients` columns                                       | `tenants` has `sender_domain`           | Recorded as applied |
| ---------------------------------------------------------------- | --------------------------------------- | ------------------- |
| pre-drain (`attempts`, `next_attempt_at`) or no table at all     | no                                      | 0                   |
| drain-shaped (`id`, `drain_count`, `available_at`, `held_until`) | no                                      | 0, 1                |
| drain-shaped                                                     | yes                                     | 0, 1, 2             |
| drain-shaped                                                     | yes, and `sender_local_part`            | 0, 1, 2, 3          |
| drain-shaped                                                     | yes, `sender_local_part` and `lease_id` | 0, 1, 2, 3, 4       |

For the first row it also creates any baseline table or index the file lacks,
which is what the pre-drain release's own `CREATE TABLE IF NOT EXISTS` did on
every start. Any other shape — a half-renamed queue, a counter column added
twice, `sender_domain` beside a pre-drain queue — matches no release that ever
shipped, so the runner throws `Unrecognised schema …` and changes nothing
rather than guess.

The baseline declares `NOT NULL` on the text primary keys, which the pre-drain
release's own `CREATE TABLE` statements left out. A baselined host keeps its
original table definitions for the tables migration 1 does not rebuild; nothing
reads or writes a null key, so the difference has no effect.

### The drain-handover migration

[`0001_drain_handover.sql`](../drizzle/0001_drain_handover.sql) converts a
pre-drain `queue_recipients` table in place, losing no queued mail. It rebuilds
the table (a new table, a copy, a drop, a rename — the pattern drizzle-kit
itself generates for SQLite), so a migrated table and a freshly created one end
with exactly the same definition, `NOT NULL` on `id` included.

- **`attempts` becomes `drain_count`.** The old column counted delivery
  attempts; the new one counts hand-over generations. Nothing caps or
  interprets `drain_count` beyond the generation check in `ackDrain`, so a row
  with `attempts = 3` is simply drained next at generation 4.
- **`next_attempt_at` becomes `available_at`**: in both models, "not claimable
  before this time". A row already in backoff keeps its delay — at worst the
  old retry ladder's top rung — and no mail is lost.
- **`last_error`** is kept as it was.
- **`status`** strings (`pending`, `sent`, `failed`, `suppressed`) mean the same
  in both models. The new model adds `held`, but no old row is ever `held` —
  the old worker never left one mid-lease — so no status is rewritten. A
  migrated terminal row stays exactly as terminal as it was, kept as history the
  same way a new row is (`cleanupCompletedBatches` removes it once its batch is
  old enough), and a migrated `pending` row becomes drainable through
  `claimForDrain` like a freshly enqueued one. Nothing is dropped, and nothing
  already sent can be re-offered.
- **`id` is new**: the old table had no stable drain-facing identity. Every row
  gets a random version-4 UUID, the same shape `enqueueBatch` gives a new row,
  generated in SQL (`randomblob`) because a migration file cannot call
  JavaScript. The copy keeps the old `rowid` order, which is the claim order
  within a batch.
- The old `(status, next_attempt_at)` index goes with the old table; the three
  indexes the drain protocol uses are created on the new one.

**One way only, and never beside an old process.** An old-release process with
the file open never runs this migration, so it cannot be the waiting second
opener described above: once any new-release process migrates the file under
it, every one of its own statements names `attempts` or `next_attempt_at` and
fails for as long as it runs — its enqueue with `no such column: attempts`, its
worker's claim likewise. The old release also cannot reopen a migrated file (it
fails at startup on its own `next_attempt_at` index). So the old process is
stopped before the first new-release open, and the file (with any `-wal` and
`-shm` beside it) is copied aside first; rolling back means restoring that copy
together with the old image. The redeploy runbook sequences stop, backup,
migrate, start.

## Sender domain

`Tenant.senderDomain` is the domain a tenant sends From. It is held apart from
`domain`, the credential's lookup key, because the two need not be equal: tenant
zero's credential key is its Mailgun `bulkEmailDomain`
(`blog.branchleft.co.uk`), while its newsletters go out From the apex
(`branchleft.co.uk`).

- It is `null` for a tenant that predates the field (every row the
  sender-domain migration adds the column to) or was never given one. Callers
  fail closed on `null` and never fall back to `domain`.
- The migration adds the column with every existing row `NULL`, never a guessed
  default such as the credential key: a migrated tenant fails closed until an
  operator sets its real sending domain (`setSenderDomain`, the CLI's
  `set-sender-domain`), never silently bound to a value nobody confirmed.
- `registerTenant` requires it and never defaults it from `domain`: a caller
  that has only the credential key must decide explicitly, which is why the
  CLI's `register` refuses to run without `--sender-domain`
  ([`cli.ts`](cli.ts)). Passing `null` is only for a test reproducing a
  pre-migration row.
- `setSenderDomain` is the operator path for a tenant that already exists: it
  sets the sending domain without re-registering, which would rotate the
  tenant's credential out from under it. It returns `false` when the domain is
  not a registered tenant, and `true` for a registered one even when the value
  is unchanged.
- `removeTenant` deletes the one `tenants` row for a domain and returns
  `false` when there is none. It is the store half of the CLI's `remove`
  verb ([`cli.md#remove`](cli.md#remove)). It touches no other table: events,
  suppressions and queued batches for the domain stay, because the drain does
  not look a tenant up, so queued mail still goes out after the credential is
  retired. Only the credential stops authenticating.
- `listTenants` returns each domain with its sender domain, because an operator
  checking whether the sender-domain control is live for a tenant (the
  shim-upgrade runbook's post-redeploy check) needs both: a bare list of
  credential domains shows a tenant with no sender domain identically to a
  fully configured one.

## Sender local part

`Tenant.senderLocalPart` is the one From local part a credential may send as. It
is held beside `senderDomain` so that credentials which share a sender domain
(a demo host's slots all send from one domain, one local part each) cannot send
as each other.

- It is `null` for a credential that owns its whole sender domain, and for every
  row that predates the column: the migration adds it with every row `NULL`, so
  an upgrade changes no live credential's reach. `null` means any local part at
  `senderDomain`, which is the behaviour before the column existed.
- Set, it is stored lower-cased and compared lower-cased, exactly, never as a
  prefix or suffix: `demo-1` does not admit `demo-10`, `demo-1.x` or `demo-1+tag`.
  Both front doors read it from the tenant row at authentication and pass it to
  the one sender gate (senderAuthorization.md#the-local-part-binding), so the
  HTTP `from`, the SMTP envelope MAIL FROM and the SMTP header From are all bound
  by it.
- `registerTenant` takes it as an optional fourth argument; the CLI's `register`
  takes `--sender-local-part`. `setSenderLocalPart` (CLI `set-sender-local-part`)
  binds an existing credential without rotating its key, which is how a row
  registered before the column is narrowed.

## Registration refusals

Two credentials that could act as one are refused when they are written, before
anything is stored, by `TenantRegistrationRefused` (its `reason` and the `other`
credential domain in the way; never a key). The address check and the write run in
one `IMMEDIATE` transaction, so a second CLI process or the running service
cannot slip a row between the check and the insert.

- **`key-bound-to-another-credential`.** A key already bound to a different
  credential is refused by `registerTenant`. Salts are per row, so a shared key
  cannot be found by lookup: the key is checked against every other row's hash
  (crypto.md#keymatchessync), before the write lock is taken, so a host with many
  credentials does not stall the service's own writes. Inside the transaction only
  a row added or rotated since that scan is hashed again. Re-registering a credential with the key it already
  holds is allowed (that row is skipped), and a rotation onto another row's key
  is refused with the old key still working. This covers every credential, not
  only demo slots: no two credentials hold one key.
- **`sender-address-claimed`.** A credential claims an address, `local@domain`
  when bound, the whole domain when `senderLocalPart` is `null`. A registration,
  `setSenderDomain` or `setSenderLocalPart` is refused when its claim overlaps
  another credential's claim that its own previous claim did not already overlap.
  So two unrestricted credentials cannot share a sender domain, nor can an
  unrestricted one join a domain another credential restricts (or the reverse),
  nor two credentials claim one local part in any case. A row with no sender
  domain claims nothing.
- **Legacy rows are never retro-refused.** Rows registered before the binding
  (several unrestricted credentials on one sender domain) already overlap. Narrowing
  one with `setSenderLocalPart`, or rotating it unchanged, adds no overlap and
  passes, so the host can be converted one slot at a time; a new credential is
  refused on that domain until every unrestricted row on it is bound. The unique
  index `idx_tenants_sender_address` backs the rule for bound rows at the data
  layer (SQLite treats NULLs as distinct, so unrestricted rows are the store's
  check alone).

`verifyTenant` looks the tenant up by the domain always present in the URL path
and checks the presented key against that tenant's salted hash. It collapses
"unknown domain" and "wrong key for a domain that exists" into one check,
because both get the same 401 (`requireTenantForDomain` in
[`auth.ts`](auth.ts)).

## Suppressions

`SuppressionType` is compile-time only. The suppressions route filters to known
types before it reaches the store ([`routes/suppressions.ts`](routes/suppressions.ts)),
but that guard does not cover other callers, and a mistyped type stored under a
real-looking value would silently never match a real `isSuppressed` lookup
rather than fail loudly. So every suppression method checks the type first.

## Events

`listEvents` does not reimplement mailgun.js's search syntax
(`event: 'delivered OR opened OR ...'`). Ghost only ever sends an OR-list of
exact type names (its `email-analytics-provider-mailgun`), so a list match
covers every real caller without a query-language parser. The match is applied
to the page after `limit` and `offset` cut it, and `nextOffset` advances by the
unfiltered page, so a page can hold fewer matches than `limit` while later pages
still hold more.

## Claiming for drain

`claimForDrain` atomically claims up to `limit` recipients for hand-over: every
`pending` row whose `available_at` has come, plus every `held` row whose lease
has lapsed (`held_until` has come), re-offered under its original id — nothing
mints a new one. Candidates come login mail first, then bulk
([`mailClass.ts`](mailClass.ts)): a message with no email id is sign-in mail a
member is waiting on, and it is claimed ahead of every bulk row, including the
unclaimed rest of a bulk batch enqueued earlier, so it never queues behind a
newsletter. The rule is the mail collector's own (`mailClassOf`), so the shim
and the collector's login lane agree on what a message is. Inside each class
candidates come oldest batch first and, within a batch (or between batches
enqueued at the same moment), in enqueue order: SQLite's `rowid`, the one
ordering key the schema does not otherwise carry. Inside a class, a row never
offered before (`drain_count` 0) comes ahead of every row offered before, so a
row a drainer keeps refusing cannot hold back the rest of its class: the rest
are claimed first, and the refused rows follow on their own longer holds. A row already claimed stays
with its drainer until its lease lapses; this orders what is claimed next, it
does not take a claim back.

- A suppressed recipient (any of the three types, for that domain) is resolved
  in place — recorded, excluded, no event — rather than ever handed to a
  drainer. An unsafe address is failed in place the same way, and a `failed`
  event is recorded for it so Ghost's own events polling learns of it: the
  deleted outbound worker recorded a `failed` event for every terminal failure
  it produced, and an unsafe address is a terminal failure produced here now.
  Both still count toward `limit`, so a caller wanting more calls again rather
  than assume it always gets `limit` drainable rows.
- `canSend` gates the hourly throttle: one bucket per shim process, shared by
  every tenant that process holds — the deleted worker's own `tryTake()` check
  immediately before dispatch ([`throttle.ts`](throttle.ts)). It is asked once
  per row that would otherwise become `held`, in claim order; the first `false`
  stops the whole claim rather than skipping that row, so a throttled candidate
  and every candidate after it stay as they were for the next call, never
  reordered around the one that was throttled. A re-offer candidate that loses
  the throttle keeps its original `held_until` — and so its current generation,
  which can still ack — rather than being pushed further out by an unrelated
  rate limit. Suppressed and unsafe rows are resolved regardless of the
  throttle: they were never going to consume a send. Omitting `canSend` means
  unthrottled.
- A claimed row becomes `held` with `drain_count` incremented and
  `held_until = now + hold`. The first hold is the caller's `leaseSeconds`, as
  before. Each later offer doubles it (30 s, 60 s, 120 s with a 30 s lease), to at
  most 5 minutes for a single email (no email id) and 15 minutes for a newsletter
  (`holdSecondsAfter` in [`store.ts`](store.ts)). So after a drainer that refused
  for a while starts taking mail again, a held row is offered again within at most
  that cap. An ack is taken whenever it names the current claim, even after its
  hold has lapsed and it was not yet re-offered. Being handed out again is not
  itself an error; only an unacked row left forever would be.
- A batch is stamped complete, with the caller's `now`, the moment its last
  recipient reaches a terminal state, and only once.

## Acks name a generation

An ack names the id and the claim generation — the `drainCount` the drainer was
handed alongside that id. An id alone cannot tell "the drainer holding this row
now" from "a drainer whose lease lapsed and whose row was re-offered to someone
else": the id never changes across a re-offer, only `drain_count` does.

`ackDrain` moves a `held` id at the same generation the ack names to `sent`,
where this store's job for that message ends. A duplicate ack (already `sent`)
is reported as `alreadyHandled` rather than an error — the drainer may refuse a
duplicate. Anything else is reported as `unknown` for the caller to decide
about, never silently swallowed: an id this store has no record of; one that
lapsed and was reclaimed (`pending` again), or was resolved `failed` or
`suppressed` on a later claim; or one still `held` but at a newer generation.

The generation check is load-bearing. An id is stable across a re-offer — the
row stays `held`, with a new `held_until` and an incremented `drain_count` — so
without the check a late ack from the drainer that held it before the re-offer
would still find it `held` and be accepted, crediting an outdated claim and
discarding the mail the new holder is responsible for while the old holder
wrongly believes it done. What "held" means here is the generation the ack was
issued against, not just the id.

`ackDrain` deliberately records no "delivered" event: an ack means the drainer
took responsibility for the message, not that anyone received it. That
distinction is why the old worker's premature "delivered" event was a defect,
and synthesizing one here would be the same defect one hop later.

## Outcomes come back after the ack

`sent` means one thing: the drainer took the message and the receiving MTA
accepted it for onward delivery. It does not mean delivered, because an MTA that
accepts on submission and delivers afterwards can still bounce.
`recordOutcomes` is the only writer of the final word, and the only place a
`delivered` event is ever recorded.

- **delivered**: a `sent` row at the named generation becomes `delivered`, with
  one `delivered` event.
- **failed, permanent**: the row becomes `failed`, a `failed` event with
  severity `permanent` is recorded, and the address joins the tenant's `bounces`
  suppressions, so the next send resolves it at drain time instead of trying
  again.
- **failed, temporary**: an event only. The row stays `sent`, because the
  receiving MTA may still deliver and a later final outcome must still land.
  Each temporary report also counts toward the address's run of temporary
  failures, below.

## Temporary failures in a row

The count is derived from the `events` table, with no counter column. For a
temporary report, `recordOutcomes` inserts the event, then counts that address's
temporary failures at that sending domain in a row:

1. The run's start is the later of two times: the address's last `delivered`
   event, and its removal time (`suppression_removals`, below). Both are read
   from the store's own record of when each was recorded.
2. The count is the number of distinct messages among the `failed` events with
   severity `temporary` recorded strictly after that start. A message is its
   queue row (`events.queue_id`, the report's `id`). An event written before
   `queue_id` existed is keyed by its `emailId`. An event with neither has no
   message identity and is not counted: an old sign-in report no longer counts,
   and the old reports are not a message of their own. Five reports about one
   sign-in message, recorded since the column, are one message.
   Upgrade effect: an old newsletter report counts by its email id; a newsletter
   counts twice only if its reports straddle the upgrade (some keyed by email id,
   some by queue row).
3. The query stops at the fifth distinct message (`LIMIT 5`), so it never reads
   further than that.

A permanent failure neither counts nor ends the run.

**Order is recording time.** A report carries no time of its own: the event's
`timestamp` is the store's `now` when it recorded the report (the drain route's
clock). A late report is ordered as late. A failure recorded at exactly a
delivery's or removal's time does not count.

When the count reaches `REPEATED_TEMPORARY_FAILURE_LIMIT` (five, a named constant
in `store.ts`), the store writes the same `bounces` suppression a permanent
failure writes, in the same transaction. A suppression already there is left as it
is. After the transaction commits, a log line `address_suppressed` is written with
the reason `repeated_temporary_failures` and the domain, never the address.

**Held addresses and Ghost.** The shim exposes no suppression read (only the
DELETE route), so Ghost cannot see a held address as suppressed. What Ghost's
events poll gets: each temporary report as a `failed` event with severity
`temporary`, and for a permanent bounce a `failed` event with severity
`permanent`. A send to a held address gets no event at all: `claimForDrain`
resolves the row to `suppressed` and records nothing.

**Removal.** `removeSuppression` deletes the suppression and, when a `bounces`
suppression was actually deleted, writes the address's removal time into
`suppression_removals` (one row per domain and address, `removed_at` in seconds,
the events' clock; removing again moves it). Removing an address that was never
suppressed writes no row. `removeSuppression` takes `now` (default
`Date.now() / 1000`).

**Erasure and sweep.** The store has no per-address erasure. The one sweep that
removes event history, `pruneEvents`, also deletes every removal row older than
its cutoff, in the same transaction. That is safe: a removal older than the cutoff
means every event that could have been counted before it is already gone too.
`removeTenant` and `purgeLease` do not touch `suppression_removals`.

**Schema (migration `0006_suppression_removals`, not yet released).** It adds the
table `suppression_removals`, the nullable column `events.queue_id`, and the index
`idx_events_recipient_time` on `events (domain, recipient, timestamp)`. The index
serves the two queries of the count. A database file written before it opens
through the ordinary migration path: the ledger records 0 to 5, then 6 applies.

A report is checked against the row exactly as an ack is: an unknown id, a stale
generation, or a row not yet acked is `unknown`; a row already `delivered` or
`failed` is `alreadyHandled`, so a drainer that repeats a report cannot record a
second event or overturn a final one. A late `ack` of a `delivered` row is
`alreadyHandled` too.

`delivered` is terminal for batch completion like `sent`, so a batch can be
cleaned up (30 days) before a very late outcome arrives; that outcome is then
`unknown`. The status column is plain text, so this needs no migration.

## Queue metrics

`oldestUndrainedAgeSeconds` is the time since the oldest recipient still owed a
hand-over (`pending` or `held`) was enqueued, or `null` when none is. `held`
counts as outstanding on purpose: a drainer that keeps polling but never acks
must show here as a growing number, exactly like one that stopped calling at
all. `countUndrainedRecipients` counts the same two states across every batch
and domain.

`cleanupCompletedBatches(olderThan)` deletes batches completed strictly before
`olderThan`, with their recipients, and returns how many batches it deleted. A
batch with any recipient outstanding is never deleted however old it is, and
the events table is never touched.

### Pruning events

`pruneEvents(olderThan)` deletes event rows whose timestamp is strictly before
`olderThan` and returns how many it deleted. The scheduler in `cleanup.ts`
calls it on the same tick as `cleanupCompletedBatches`, with a 30-day window
(`SHIM_EVENT_RETENTION_DAYS` overrides it). The window matches the upstream
mail provider's events retention, so nothing Ghost polls for changes is lost.

Suppressions are not pruned, on purpose. A suppressed address that aged out
would be mailed again and could damage sender reputation, which the estate
cannot replace. No code in the shim removes suppressions when a tenant is offboarded
or a member is erased; `removeTenant` leaves them in place.

## Database-specific code

Three things in this module are specific to SQLite, each because Drizzle has no
portable form for it:

- the migration ledger's `CREATE TABLE`, copied from drizzle's own migrator so
  the ledger stays drizzle's;
- ordering claim candidates by `rowid`;
- the driver's `pragma()` calls: switching to WAL, and reading a pre-ledger
  table's columns to baseline it.

The hand-written drain-handover migration is the fourth.

## The lease a batch belongs to

A demo slot's credential serves one lease at a time (`tenants.lease_id`, set by
`registerTenant` or `setTenantLease`). `enqueueBatch` reads that lease in its own
transaction and stamps it onto the batch it inserts (`queue_batches.lease_id`),
so the Ghost submit path (the HTTP bulk route and the SMTP front door alike)
needs no lease of its own. A batch keeps the lease it was submitted under: moving
the credential to the next lease later does not move mail already queued. A
credential that serves no lease stamps `NULL`, and `NULL` never matches a purge.

Migration `0005_demo_lease` adds the two nullable columns and an index on the
batch column. It rewrites no row: mail queued before it has no lease and is never
purged by one.

## Purging a lease

`purgeLease(leaseId)` finds the batches stamped with exactly that lease and, in
one transaction, deletes their `pending` and `held` recipients, then deletes each
of those batches that has no recipient left. `held` is included because a held
row is mail the drainer has taken and not acknowledged: it is still unsent. A
`sent`, `delivered`, `failed` or `suppressed` recipient is the record of what
happened and stays, with its batch. An acknowledgement that arrives later for a
purged row reads as unknown (`ackDrain`), never as an error.

The key is the lease and not the credential on purpose. A recycled slot's
credential is the same domain under the next lease, and the next visitor's first
message can be queued before the old lease's purge runs. A purge by credential
would delete it; a purge by lease cannot. `storeLeasePurge.test.ts` holds that
case, and goes red when the purge is keyed on the credential.

A malformed lease id is a `TypeError` and removes nothing.

## Keyed registration

`registerTenantKeyed` backs `register --key-stdin`. Every slow hash runs before the
write lock, as `registerTenant`'s scan does: the new key's hash, the repeat's one
check, and each other row that is new or has changed since the last pass. Then one
IMMEDIATE transaction reads the rows again and only compares what was found, by salt
and hash. If a row changed meanwhile, or the new name was taken, the pass runs again and
judges that row on its new content, at most a few times. Without `rotate`, a row that already holds the key,
sender domain, sender local part and (when given) lease reports `unchanged`; any other
existing row reports `different` and is not written. Sabotage coverage:
test/unit/cliKeyStdin.test.ts and test/unit/storeKeyedLock.test.ts.

## Writes wait for the lock

`enqueueBatch`, `claimForDrain`, `ackDrain`, `recordOutcomes`, `purgeLease` and
`cleanupCompletedBatches` read first and then write, so they are `IMMEDIATE`. A deferred
transaction that has read can fail at once: if another connection commits while its read
snapshot is open, the upgrade to a write returns SQLITE_BUSY without waiting, so the busy
timeout does not apply. `IMMEDIATE` takes the lock before the read and waits up to the
busy timeout. Sabotage coverage: test/unit/storeWriteWait.test.ts,
for `enqueueBatch` and `claimForDrain`.

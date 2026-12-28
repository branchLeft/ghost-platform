# The nightly per-tenant dump loop

`nightly_dump_loop.py` is the scheduled caller that reaches every tenant,
one per night, from the same `run_tenant_dump` call `backup_worker.main()`
uses for an on-demand dump before a Ghost bump — one operation, invoked
at a different moment, never a second code path. `backup_worker.py`'s own
docstrings point into `backup_worker.md` beside it; this file covers only
what is specific to the loop.

## One recipient per tenant, never a fallback

Each tenant's dump is encrypted to that tenant's own age recipient, read
from the recipients file (`--recipients-file`, default
`/etc/branchleft/backup-worker-recipients`, one `tenant age1...` line per
tenant). There is no shared or operator recipient: a second `-r` would let
one key open many tenants' backups and end per-tenant erasure (LLD-9).

A tenant with no recipient is skipped: its dump is not taken, the loop
prints an `ALERT` line to stderr, carries on with the other tenants and
exits 1, which fails the unit and lets `TenantBackupAgeHigh` fire. A
recipients file that is missing, unreadable or malformed (a repeated
tenant, a bad key, one recipient listed for two tenants) refuses the whole
run before any dump. `AGE_RECIPIENT_PUBLIC_KEY` is no longer read.
`backup_recipients.py` holds the parsing and lookup.

## Serial by construction, refused rather than queued

Two separate guarantees, deliberately kept apart:

1. **Tenants are dumped one at a time.** `run_nightly_loop` is a plain
   sequential `for` loop — nothing spawns a thread, a process pool or an
   async task per tenant, so no code path can run two `run_tenant_dump`
   calls concurrently within one invocation. `SerialExecutionProofTests`
   proves this against real wall-clock behaviour (each fake producer
   records its own start/end interval; no two overlap), with a paired
   control case that calls the same per-tenant function from three
   threads instead of the loop and does overlap — proof the seriality is
   a property of the loop, not an accident of a fast fake producer.
2. **A second, overlapping invocation of the whole script is refused,
   not queued.** `--run-lock-path`, held with a non-blocking `flock` for
   the run's duration. Refusing beats blocking: a second run queued up
   behind a stuck first one would itself run into the same stuck
   condition, and a growing queue of blocked nightly loops is worse than
   one skipped night the next scheduled run corrects.

Both matter because `mysqldump --source-data=2` takes a brief,
server-wide `FLUSH TABLES WITH READ LOCK` per tenant dump — running two
dumps at once would queue two of those locks against each other on top
of whatever ordinary write traffic is already waiting.

No per-tenant identity or registry lives in this repository, so unlike
`db/provision/dump_nightly.py`'s old `--all-databases` shape, the caller
(the scheduler, wherever the tenant registry lives) must name every
tenant explicitly: `--tenant` (repeatable) and/or `--tenants-file` (one
slug per line). The two are additive and de-duplicated.

One tenant's failure — a floor miss, a transport error, an exception
`run_tenant_dump` itself does not catch — never stops the rest of the
run: `_dump_one_tenant` catches broadly, on purpose, and the loop always
continues. The exit code reports whether every tenant succeeded, but
only after every tenant has been attempted.

## Metrics: the same functions, per tenant

The loop calls `backup_worker.record_lock_wait_metric` and
`backup_worker.record_backup_age_metric` directly — the SAME functions
`backup_worker.main()` uses for the on-demand path, so the two callers
can never drift into writing a metric two different ways. See
`backup_worker.md#lock-wait-metric-file` and
`backup_worker.md#record_backup_age_metric` for the metrics themselves,
including the lock-wait gauge's proxy nature under
`RemoteMysqldumpTransport`, the real transport both callers now share.

The nightly run also writes the configured-tenant gauge, once per run from its
tenants file, straight after the check that some tenant is named and before
any other check that can refuse the run. See
`backup_worker.md#configured-tenant-metric-file`.

## Enrolling a tenant

A tenant is added to this loop by `enrol_tenant_backup.py`, run once as root
on the control host with the tenant's slug and one source: its own stack file,
the controller's record of it, or `--from-database-server`, which asks the
database server whether the tenant's database exists. It mints
the tenant's age key, keeps the private half in the identity directory the
restore drill reads and, encrypted, in a private spare bucket, adds the
tenant to the tenants and recipients files, and has the first dump taken by
`branchleft-backup-worker-first-dump@<tenant>.service`, which runs this
loop's `--tenant` form as the service account. The enrolment itself never
dumps and never creates a run-lock or metrics file. See
`enrol_tenant_backup.md` for the order, the exit codes and what is checked.

## Erasing a tenant's backup identity

`erase_tenant_backup_identity.py`, run once as root on the control host with
the tenant's slug, is the other end of the enrolment: it destroys every copy
of the tenant's private key (the identity file and any stray copy of it in the
identity directory, and the wrapped spare with every version of it), takes the
tenant off the two lists, and then reads every location back. It exits 3
while any copy remains or any location cannot be read. It never reads or
unwraps the spare, so it needs no wrapping key. See
`erase_tenant_backup_identity.md` for the list of locations, the order and the
exit codes.

## Where it runs

The loop runs on the control host, under `branchleft-backup-worker.timer`,
from a staged release. `control/provision/install_backup_worker.md`
describes the install. That host's native node_exporter reads the metrics
directory as its textfile-collector directory.

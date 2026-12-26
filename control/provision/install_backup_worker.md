# install_backup_worker.py

## Module overview

Installs the per-tenant backup worker (`nightly_dump_loop.py`, calling
`backup_worker.py`) on the control host. It installs everything that holds
no secret, then turns on the nightly timer only once every input the loop
needs is in place. It is idempotent: a re-run with nothing changed changes
nothing.

It runs as root, from inside a release directory that has already been
staged on the host. That directory holds the subset of this repository the
loop loads at run time: `infra/provisioning/scripts/`, `db/provision/` and
`control/provision/`. `backup_worker.py` loads `db/provision/` modules by
their path relative to itself, so those two directories must stay side by
side, exactly as they sit in this repository.

## Layout on the host

| Path | What |
|---|---|
| `/opt/branchleft/backup-worker/releases/<commit>/` | One staged release per commit, root-owned |
| `/opt/branchleft/backup-worker/current` | Symlink to the release the unit runs, swapped atomically |
| `/etc/systemd/system/branchleft-backup-worker.{service,timer}` | The units, copied from the release when their bytes differ |
| `/etc/branchleft/backup-worker.env` | Credentials and connection settings, `root:root` `0600`; see `backup-worker.env.example` |
| `/etc/branchleft/backup-worker-tenants` | One tenant slug per line, `root:backup-worker` `0640` |
| `/var/lib/branchleft/backup-worker-exporter/` | The textfile-collector directory the worker writes its two gauges to; created by systemd's `StateDirectory=` |
| `/run/branchleft-backup-worker/` | The loop's run lock; created by systemd's `RuntimeDirectory=` |

The metrics directory is `backup_worker.py`'s own default, set explicitly
in the unit as well. The unit test ties the two together, so they cannot
drift apart without a test failing. node_exporter on the same host reads
this directory through its `--collector.textfile.directory` flag.

## What turns the timer on

`systemctl enable --now` runs on the timer only when **all** of these hold.
Otherwise the script installs everything else, lists each missing item by
name (never by value), and exits 2.

- The environment file exists, is a regular file (a symlink is refused),
  is owned by root, has mode `0600`, and sets every name the loop requires.
  `REQUIRED_ENV_NAMES` is tested against the `_require_env` calls in
  `nightly_dump_loop.py` and against `backup_worker.py`'s required copy.
- The database CA it names is an absolute path to a world-readable file.
  The service account has to read it.
- The tenants file is root-owned, writable only by root, readable by the
  service account, and names at least one tenant. It decides whose data is
  dumped, so the account that runs the dump must not be able to edit it.
- The recipients file (`/etc/branchleft/backup-worker-recipients`) is
  root-owned, writable only by root, readable by the service account, and
  gives every tenant in the tenants file a line `tenant age1...` of its
  own. A malformed key, a repeated tenant, or one recipient listed for two
  tenants refuses the install. Each tenant's dump is encrypted to that
  tenant's recipient alone, so no tenant's key can decrypt another
  tenant's dump (LLD-9). Whoever edits this file decides whose key opens
  whose dump, which is why the service account cannot.
- `age` and `mysqldump` are installed, and `mysqldump` reports the `8.0`
  client line. A newer client breaks `--source-data` against an 8.0 server.
  `db/provision/install_host_prereqs.py` installs both.

When the installer refuses, it also **disables** the timer, so a timer
that an earlier install enabled cannot keep running against inputs the
installer now rejects.

The tenants check also runs at **every run**, not only at install. The
unit's `ExecStartPre` calls this script with `--preflight` as the service
account. It re-checks that the tenants and recipients files are present,
root-owned, correctly moded and parseable (a repeated tenant, a bad key or a
shared recipient fails it). A failure refuses the run before the loop
starts. It does not check that every tenant has a recipient: failing closed
is per tenant, so the loop skips a tenant with no recipient, prints an
`ALERT`, still dumps the others and exits 1. Either way the unit fails, and
`TenantBackupAgeHigh` fires once the last success is older than 36 hours.

If any other input breaks after the timer is on (a rotated password, a
moved CA), the nightly run itself fails loudly in the same way.

The script never starts the service itself. The first run is a deliberate
operator step, so its output is read rather than assumed.

## Enrolling a tenant

`enrol_tenant_backup.py` (see its companion in `infra/provisioning/scripts/`)
is the one command that adds a tenant: it mints the tenant's key, edits the
tenants and recipients files above, and has the first dump taken. This
installer stages what it needs and nothing more:

- The release must carry `enrol_tenant_backup.py`, `restore_drill.py` (which
  loads `db/recovery/restore_drained.py`), this installer (the entry point
  reuses its list checks) and the first-dump unit template.
- `branchleft-backup-worker-first-dump@.service` is copied into
  `/etc/systemd/system/` with the other units. It has no `[Install]`
  section, is never enabled, and nothing here starts it. Only the enrolment
  starts an instance, as `backup-worker`, so the run lock and metrics files
  of that first dump belong to the service account, never to root.
- `/etc/branchleft/enrol-tenant-backup.env` (`root:root` `0600`, see
  `enrol-tenant-backup.env.example`) is not required by the installer and does
  not gate the timer. The enrolment refuses to run without it.
- The release also carries `erase_tenant_backup_identity.py`, the other end
  of the enrolment. Its `/etc/branchleft/erase-tenant-backup.env`
  (`root:root` `0600`, see `erase-tenant-backup.env.example`) is likewise
  not required by the installer, and the erasure refuses to run without it.

## Release checks

Before changing anything, the script refuses a release that is not a
direct child of the releases directory, is missing a file the loop loads,
or holds any file or directory that is not root-owned or is writable by
group or others. The service account executes this code, so it must not be
able to change it.

## Unit hardening

The service runs as the unprivileged `backup-worker` account, with an
empty capability set, `NoNewPrivileges`, `ProtectSystem=strict` (writable
paths are only its state and runtime directories) and a private `/tmp`.
`PrivateDevices=` is deliberately absent: the transport passes the
database password to `mysqldump` as `/dev/fd/N`, and the unit must not
depend on a minimal `/dev` keeping that path.

`TimeoutStartSec=6h` bounds the whole serial loop. The transport already
bounds each tenant's dump at 30 minutes.

`MemoryMax=1G` protects the shared host. The worker holds each dump's
ciphertext in memory before uploading it, so a tenant whose dump outgrows
the limit fails its run loudly rather than pressing on Nextcloud's memory.
Raise the limit only with the host's headroom in view.

The tests pin `ProtectSystem=strict`, the empty `CapabilityBoundingSet=`,
`NoNewPrivileges`, `PrivateTmp`, `MemoryMax` and the `ExecStartPre`, so
loosening any of them fails a test.

## Timer

The timer fires at 01:40 UTC, with up to five minutes of random delay.
`Persistent=true` catches up on a night the host was down. The time sits
well clear of db1's own 03:00 UTC all-databases dump, so the two never wait
on each other's read lock.

## Backup-storage keys: the hand steps

The S3 keys named in `backup-worker.env.example` are minted by a person in
the hosting supplier's console. The supplier has no API for S3 credentials,
so no pipeline can mint them (IAC-1 kind: vendor console, irreducible). This
section is the whole hand procedure; it holds no values and no host detail.

1. A person creates each key in the console and notes it on their own
   machine. Keys: the copy (worker PUT) keys, the restore-drill keys, and the
   spare enrol and erase keys named in the example files.
2. On that machine, copy `backup-worker.env.example` to a new file and replace
   every placeholder with its real value. Keep the file's names exactly as
   they are.
3. Seal it to the host's own public age recipient:
   `python3 sealed_env.py seal --example backup-worker.env.example --recipient <host age1...> --plain-file <filled file> --out <cipher file>`
   The seal refuses any missing, extra, empty or still-placeholder name, and
   prints names only. Delete the plain file afterwards.
4. Carry the cipher file to the host by the route the owner names in the
   host's runbook. It is ciphertext, but treat it as sensitive all the same.
5. On the host, as root, from the staged release:
   `python3 install_backup_worker.py --sealed-env <cipher file> --identity <host age identity>`
   It opens the file, runs the same checks, writes `/etc/branchleft/backup-worker.env`
   mode 0600, then runs the normal install. It writes nothing when a check fails.
6. Confirm with `python3 install_backup_worker.py --check`, which lists any
   missing name by name only.

Blocker: `DB_DUMP_MYSQL_PWD` is in the example, so step 3 refuses a file
without it, and a person must not invent it. It is meant to be generated on
the host once the backup database account exists (workspace#5039 S64). Until
that lands, the example and this step need the owner's decision.

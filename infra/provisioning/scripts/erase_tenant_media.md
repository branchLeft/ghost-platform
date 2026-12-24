# erase_tenant_media.py

## Module overview

Erases one tenant's live media from its shard, by one operator command with the
erasure key supplied for that run. It is never run on the gateway and never
holds the erasure key on a host.

```text
ERASE_MEDIA_ACCESS_KEY_ID=... ERASE_MEDIA_SECRET_ACCESS_KEY=... \
  erase_tenant_media.py --folder FOLDER --bucket SHARD --endpoint HOST --region REGION \
    --register REGISTER.json --ledger LEDGER-COPY.sqlite \
    --gateway-admin-url URL --admin-key-file ADMIN-KEY.pem --journal-dir DIR [--max-rps N]
```

The erasure key is read from the two environment variables only. There is no
flag for it, so it is never on a command line.

## The five steps

The run stops at the first step that is not shown done, with a non-zero exit.

1. **Disable the credential.** `POST /folders/<folder>/disable` on the gateway's
   admin interface, signed as the `erasure-job` caller (Ed25519, through
   `openssl pkeyutl -sign -rawin`, so the private half is read by that process
   only). Every credential the folder has ever had must come back `disabled`,
   in this folder and this bucket. A folder the gateway knows no credential
   for is refused.
2. **Delete every version and delete marker** under `<folder>/`, by version
   id, one request each, and list again until a listing shows none (at most
   20 rounds). Before the first delete of each round the names about to be
   deleted are written to the journal.
3. **Check the result** against a fresh version listing and the write ledger.
   Each of these is a red mismatch:
   - any version or marker remains;
   - a name the shard showed that the ledger has no write for (a planted or
     unrecorded object);
   - a ledger name the listing never showed;
   - a ledger name outside the folder.
4. **Purge the edge cache** for the folder.
5. **Destroy the tenant's backup identity** through
   `erase_tenant_backup_identity.py`, which needs the control host.

## Which folders it will touch

The register (`--register`, a JSON file with an `entries` list of `tenantId`,
`mediaFolder`, `mediaBucket`) is the only source of what a tenant is. The
folder must pass the gateway's own rule (16 to 128 of `A-Z a-z 0-9 _ -`), match
exactly one entry, and be in that entry's bucket. A folder that is only the
start of another tenant's folder is refused by name. The listing prefix is
`<folder>/`, so a registered folder can never reach a longer folder that begins
with the same text, and every listed key is checked to start with it before
anything is deleted.

## The ledger

`--ledger` is a copy of the gateway's write-ledger SQLite file (`write_ledger`
table), opened read-only. Take the copy with SQLite's backup, not by copying a
live file. The ledger records a name before the gateway sends the write, so a
name for a write that failed is in the ledger and not on the shard. The check
reports it as red; the media is already gone by then, and the operator decides
whether the entry is a failed write.

An empty ledger for a folder that has objects is red. The check is only as
complete as the ledger the gateway keeps.

## The journal

`--journal-dir` holds `media-erasure-<folder>.json`, the object names seen by
this and earlier runs of the same folder, written atomically and synced before
deletes begin. A run again after a late failure (the purge, the backup
identity) finds nothing left to delete, and the check still compares the
ledger with the names the earlier run saw. The file holds names only and is
the operator's to keep or remove.

## Pace

Hetzner admits 750 requests a second per source address and per bucket, and
neither can be raised. Every request, listing or delete, is paced to
`--max-rps` (default 100). A ceiling above 300 is refused. A `503` is retried
with a backoff that starts at half a second, doubles, and caps at 30 seconds,
for at most eight attempts; any other failure is raised at once. The final line
reports the request count, the number of retries and the duration.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Every step was done and checked. |
| 1 | Refused before anything changed: no erasure key, a folder not in the register, a prefix of another tenant's folder, the wrong bucket, a bad ceiling, an unreadable register, ledger or journal, no edge purge configured, the gateway unreachable or refusing. |
| 2 | Usage. |
| 3 | A step is not shown done after changes began, or the completeness check is red. Run it again. |

## What it never does

- The whole-tenant erasure never reads or writes an object: its store type has
  list versions and delete a version, nothing else. The older-copies mode
  (`--object`) also reads the one newest version's bytes, to compare them with
  the blank picture; it writes nothing.
- It never prints the erasure key. An unexpected exception is reported by
  class name only.
- It never lists or deletes outside `<folder>/`.

## Not wired yet

The command line refuses a run up front, before any change, because the edge
media cache has no purge to call. The `EdgePurge` port is the seam; a run
cannot complete until an adapter replaces `UnavailableEdgePurge`.

## Older copies of one object (`--object`)

A second mode deletes every version of one object except its newest, so a
kept version link opens nothing once a matched picture has been covered. It
touches the store only; the gateway, the edge cache and the backup identity are
not touched, and the whole-tenant flags are not needed.

```text
ERASE_MEDIA_ACCESS_KEY_ID=... ERASE_MEDIA_SECRET_ACCESS_KEY=... \
  erase_tenant_media.py --folder FOLDER --bucket SHARD --endpoint HOST --region REGION \
    --register REGISTER.json --object FOLDER/NAME [--execute --sealed-versions LIST.json] [--max-rps N]
```

A dry run is the default: it lists and reads, deletes nothing, and prints
counts only. `--execute` deletes, and must come with `--sealed-versions`:
without it the run refuses and deletes nothing. Both flags are refused without
`--object`.

`--sealed-versions` is the list that `write_sealed_versions` in
[seal_matched_picture.py](seal_matched_picture.md) writes from the proof of the
sealing: the version ids and kinds of this object that were sealed, and the path
and SHA-256 of the sealed record. The run
deletes only those. A version written after the sealing and before the blank
picture is on no list and was kept nowhere, so the run refuses and says how many
there are, never which. Seal the picture again, then run with the new list. The
blank picture alone proves no sealing, because the site's own key can write the
same bytes. A dry run given a list makes the same checks.

The list proves a past sealing, not that the record still exists. So the run
reads the record itself, before anything and again right before each delete, and
refuses when it is missing, cannot be read, or has another SHA-256. It must run
on the machine that holds the record, as a user who can read it. Nobody is asked
to confirm it. If the record was moved, put it back where the list says.

The object must be one literal name inside the folder: no `*`, `?`, `[` or
`]`, no control character, no dot path segment, and not the folder itself.
The folder must be registered, as in the whole-tenant mode.

Before any delete, every check below must pass; any failure refuses with
nothing changed:

- the listing is read to its end (every page);
- the object has exactly one version flagged newest (the listing's `IsLatest`),
  and it is a version, not a delete marker;
- that version's bytes have the SHA-256 `BLANK_PICTURE_SHA256`, the blank
  picture: a fixed 1 by 1 white PNG, 69 bytes, kept as base64 in
  `blank-picture.b64` beside the script. The SHA-256 is worked out from that file
  at the start of each run; the script holds no second copy);
- no version of the object has the version id `null` (versioning paused or
  never on);
- every older version and delete marker of the object has a version id;
- every one of them is on the list of sealed versions;
- the sealed record is where the list says, with the SHA-256 the list names.

Only versions of the exact key are deleted. A key that merely starts with the
object's name is never listed as a victim. The newest version is never deleted.

Before each delete the listing is read again, the newest version must still be
the same one, its bytes are read again and must still be the blank picture, and
every older version must still be on the list, and the sealed record must still be
the proven file. A change before the first delete refuses; a change or a call
failure after a delete began stops the run and says how many older copies
remain. A failed delete counts the remaining copies from a fresh listing. A
final listing must show only the newest version. Run it again after any stop:
it lists what is left and finishes.

Exit codes follow the table above: 0 for a dry run or a finished run, 1 for a
refusal before any change, 3 for a stop once a delete began.

# Backup storage keys: route plan (workspace#5386)

Decision on record: owner answer `decide-backup-keys-route`, 26 Dec 2026, "Make keys, send encrypted"
(workspace#5386 comment, owner-record). A person makes the keys in the hosting supplier's console;
the keys are then delivered encrypted to each host.

## Blocker: the encryption must be post-quantum, and the backup tooling refuses it

- Any ciphertext in public view must use post-quantum encryption. This repository is public, so
  the encrypted key files committed here must be post-quantum.
- The backup program refuses post-quantum age recipients. `shared-infra/ansible/tools/control_plane_restore_drill.py`
  (lines 18-20) states the estate identity must be a classic X25519 key, and that any step making a
  key runs `age-keygen -pq=false`.
- So the route cannot be built as written. The owner must choose one:
  1. Make the backup tooling accept a post-quantum recipient (a code change in the backup program
     and restore drill, then the route encrypts with a post-quantum key).
  2. Keep classic X25519 and keep the ciphertext out of public view (a private ops repository).
     This conflicts with the public-view rule above unless the owner waives it.
  3. A hybrid recipient, if the backup program accepts one. Not checked; needs a read of the
     backup program's recipient parsing before it can be proposed.

## Scope that does not wait on the choice

- Generate `DB_DUMP_MYSQL_PWD` on the host (the 21 Dec comment). Depends on the backup database
  account (workspace#5039 S64).
- Per host: generate an age key pair on the host; the public key is the only thing that leaves.
- The host_inputs row keeps the key names, so the existing check still names every key.

## Not started

No code is changed in this PR until the owner chooses option 1, 2 or 3 above.

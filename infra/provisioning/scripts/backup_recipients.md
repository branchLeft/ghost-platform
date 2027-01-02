# backup_recipients.py

## Module overview

Reads the per-tenant age recipients the backup worker encrypts to. The file
holds one `tenant age1...` line per tenant; blank lines and `#` comments are
ignored.

Each tenant's dump is encrypted to exactly one recipient, that tenant's own.
Destroying that tenant's private key then makes only that tenant's backups
unreadable, which is the erasure mechanism (LLD-9, `09-backup-and-recovery`).
There is no operator, escrow or shared recipient, because a second recipient
on any dump would let that key open it after the tenant's own key is gone.

## parse_recipients

Refuses a line that is not exactly two fields, a tenant name that is not a
valid slug, a value that is not one age public key, a tenant listed twice, and
one recipient listed for two tenants.

Accepts two kinds of age public key: classic X25519 (`age1...`, 58 characters
after the prefix) and post-quantum (`age1pq1...`, hybrid ML-KEM-768 and
X25519, 1952 characters after the prefix; age 1.3.0 or later makes them). With
`require_post_quantum=True` a classic recipient is refused by name. No caller
sets that flag yet; the key route will, because the repository is public and the ciphertext it
commits must be post-quantum. `is_post_quantum` tells the two kinds apart.
The age CLI is pinned at v1.3.1 in the provisioning workflows, which can make
and use post-quantum keys.

## load_recipients

Opens the file with `O_NOFOLLOW`, refuses anything but a regular file and
raises `RecipientError` for an unreadable or malformed file.

## recipient_for

Returns the named tenant's recipient or raises `MissingRecipient`. There is
deliberately no default argument and no fallback: a caller that catches the
error must skip that tenant. `nightly_dump_loop.py` records the tenant as
failed, prints an `ALERT` line and continues with the others;
`backup_worker.py main()` exits 1.

# cli.ts

## Hostname pattern

A plain lowercase hostname: DNS labels only, at least one dot (a bare
TLD is never a real sending domain here), no scheme, no `@`, no
whitespace. Deliberately stricter than `senderAuthorization.ts`'s
`normalizeDomain` (which IDN-normalises and lowercases _for_ a caller) —
this is the operator-input gate, where a typo should be refused outright
rather than silently coerced. A typo'd sender domain here does not fail
loudly at registration time otherwise: `senderBelongsToTenant` would
just refuse every real send against it later, which reads as the
sender-binding control being broken, not as a bad CLI argument.

## Local part pattern

A From local part the shim can bind a credential to: the shape render-core
accepts for a demo's local part (letters, digits, dot, underscore, hyphen; no
leading or trailing punctuation; at most 64 characters). Refused, not coerced,
like the hostname pattern above: a typo'd local part would otherwise surface as
every real send being refused. Case is kept as typed; the store compares it
lower-cased (store.md#sender-local-part).

## Registration refusals

`register`, `set-sender-domain` and `set-sender-local-part` report a refused
registration (store.md#registration-refusals) on stderr, exit 1, and print no
key: `register` generates the key before it asks the store, but only writes it to
stdout after the store has accepted the row. The message names the credential
domain in the way, never a key.

## Remove

`remove <credential-domain> --confirm <credential-domain>` deletes one
credential row, so the credential domain can be retired (a shared row once
every slot has its own, or a demo slot's row once the slot is reset) without
a hand-written script against the SQLite file.

Deleting a row is the one verb here whose slip locks a live sender out:
every send under that domain gets the same 401 as a wrong key, and a
tenant's own row (tenant zero's included) is deleted exactly as a slot's is.
It is therefore guarded the way `register --rotate` guards a re-key, only
harder, because there is no old key to fall back on:

- both arguments are plain lowercase hostnames, in exactly that order, with
  nothing after them (a flag in the domain slot, `--confirm` first, an extra
  trailing flag and a missing value are all refused with the usage line);
- `--confirm` must repeat the domain exactly, so a pasted line naming one
  domain cannot remove another. A mismatch removes nothing;
- the row must exist (a typo is an error, not a quiet success);
- it prints the sender domain it removed, so the operator sees what went.

It deletes the `tenants` row and nothing else: the domain's events,
suppressions and already-queued mail stay, and queued mail still drains.
Purging those on a slot's reset is separate work. Re-registering the same
domain afterwards needs no `--rotate` and issues a new key; the removed key
stays dead. Nothing prints a key.

## Lease

`register --lease <lease-id>` and `set-lease <credential-domain> <lease-id>`
bind a credential to the demo lease it serves, a 26-character ULID. Both refuse
anything else, so a typo cannot bind a credential to a lease nothing will ever
purge. Without `--lease`, a re-registration leaves the bound lease as it was.

## Purge lease

`purge-lease <lease-id>` deletes the unsent mail (pending, or taken by the
drainer and not yet acknowledged) of every batch stamped with exactly that
lease, then each such batch left empty (store.md#purging-a-lease). It takes the
lease id and nothing else, with no flags: a credential domain in that place is
refused with the usage line and nothing is purged, because purging by credential
is purging by slot, which would also delete the next visitor's mail
(store.md#the-lease-a-batch-belongs-to). It prints how many recipients and
batches went. Run it for the lease being recycled, after the slot is wiped and
before the credential is registered for the next lease.

## register --key-stdin

`register <credential-domain> --sender-domain <domain> [--sender-local-part <local-part>] [--lease <lease-id>] [--rotate] --key-stdin`

The key comes on standard input, never as an argument, so it cannot reach shell
history or the process list. `--key-stdin VALUE` and any other stray argument are
refused without being echoed. Standard input is read up to 128 bytes and then
stopped. It must hold one key of 43 URL-safe characters, the shape the platform's
controller makes (`GHOST_BULK_EMAIL_API_KEY`: 32 random bytes in base64url), with
one trailing newline allowed and nothing else. Anything else exits 2 and changes
nothing.

Nothing is printed that holds the key. The caller already has it.

- Same name, same key, same sender domain, same sender local part, and (when
  `--lease` is given) the same lease: exit 0, nothing written, one line saying it
  is already registered. The key is checked with the store's own scrypt comparison
  (`keyMatchesSync`), not by comparing text.
- Same name but a different key, sender or lease, without `--rotate`: exit 3,
  nothing changes. A repeat that omits `--lease` does not compare the lease,
  matching how an omitted lease is kept on a write.
- `--rotate` replaces the row, as `register` always has.

The check and the write run in one IMMEDIATE transaction (store.md#keyed-registration),
so a second run at the same moment cannot slip a row in between them, and a crash
leaves no partial row. Calls without `--key-stdin` are unchanged.

## Exit codes

`register --key-stdin` exits with one of these, so a caller decides by the number alone.
Only exit 1 is worth trying again. Exit 2 and 3 cannot change by trying again.

| Exit | Meaning | Examples |
|---|---|---|
| 0 | Written, or unchanged | A new row; a repeat with the same key, sender, local part and lease |
| 1 | Failed, try again | An unexpected error, such as a locked database; the rows kept changing while it registered |
| 2 | A wrong call, or a wrong key | An argument not expected; a word that starts with `--key` other than `--key-stdin`, in either form; a bad domain, sender, local part or lease; standard input missing, too long or not the platform's key shape |
| 3 | Refused, and retrying will not help | A different key, sender or lease for a live name without `--rotate`; the key already bound to another name; the sender address already claimed by another name |

On an unexpected error, every command prints the name and the code of the error and of
its causes, such as `SqliteError SQLITE_FULL`, and exits 1. The error's message is not
printed: a database error's message can hold the values of the query.

The old form (`register` without `--key-stdin`) keeps its codes: exit 1 for its refusals
and its errors. A word that starts with `--key` is a wrong call in either form, so exit 2.
Its callers in this repository (the demo host, the drain proof) read its output and
treat any non-zero status as a failure; none of them reads 2 or 3.

A word that starts with `--key` is refused whatever it holds: `--key-stdin=VALUE`,
`--key=VALUE` and `--key VALUE` are all refused, and no message prints the word or its value.

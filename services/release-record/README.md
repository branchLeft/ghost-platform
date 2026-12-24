# release-record: the signed release record

One signed record per accepted release, written to a folder in our object
storage at release time and read by the ring controller. GitHub's part ends at
the write. The record holds the image digests, the Ghost version and the
release-notes link; nothing else. This is the owner's rule of 28 November 2026
(Q1 A): the controller never lists GitHub, it reads only this record, and it
refuses any record whose signature does not verify.

Node built-ins only, at run time and at build time. Every source file is
erasable TypeScript, so `node src/cli.ts` runs it with nothing installed: the
job that holds the signing key installs no package.

## The record

Schema `release-record/v1`, checked in `src/record.ts`. The fields are fixed;
a field this version does not know is refused, so a new field is a new schema.

| Field             | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`          | `release-record/v1`.                                                                                                                                                                                                                                                                                                                                                                                                               |
| `ghostVersion`    | The Ghost release the images carry, a plain tag such as `v6.66.0`.                                                                                                                                                                                                                                                                                                                                                                 |
| `images`          | Image name to its pushed digest, `sha256:` and 64 hex. Always holds `ghost-tenant`.                                                                                                                                                                                                                                                                                                                                                |
| `releaseNotesUrl` | An https link, no credentials, no whitespace. Goes into the upgrade email.                                                                                                                                                                                                                                                                                                                                                         |
| `acceptedAt`      | UTC, whole seconds, `2026-12-03T10:15:00Z`.                                                                                                                                                                                                                                                                                                                                                                                        |
| `goesBackTo`      | Optional. A list (1 to 16, ascending, no repeats) of image digests a passed rollback proof showed this release can be sent back to. Written only by `cli.ts sign --write-goes-back-to --rollback-report FILE`, and only from a proof the verifier accepts clean (`outcome: accepted`), of this release's own tenant image. Absent otherwise. Signed with the rest: `encodePayload` in `src/record.ts` puts it in the signed bytes. |

**Switch, off by default.** The writer names `goesBackTo` only when
`--write-goes-back-to` is given. The release workflow does not pass it, so no
record carries the field until the readers that must accept it are live on every
host that reads records. A record without the field is the same bytes as before.

The object is stored as `release-records/v1/<ghostVersion>-<tenant image hex>.json`
(`recordObjectKey`). `release-records/v1/` is the one folder the writer's key may
write to.

## The consent hold

A release whose candidate lands on the consent route is not a release, and it
must still leave a trace, so the ring controller and the owner can tell
"refused, awaiting consent" from "never ran". It is a second kind of object with
its own schema, `release-consent-hold/v1` (`src/hold.ts`), its own envelope
format and signed label (`branchleft-release-consent-hold/v1`) and its own
folder, `release-records/v1/consent/`. The folder is inside the one folder the
writer's key may write to, so the key is not widened. The release reader refuses
a hold at the format check, the hold reader refuses a release the same way, and a
hold is never stored beside a release: a listing of `release-records/v1/` for
releases must read only the keys with no further `/` after the folder, and
`release-records/v1/consent/` for holds. A hold moves no tenant.

| Field             | Meaning                                                                 |
| ----------------- | ----------------------------------------------------------------------- |
| `schema`          | `release-consent-hold/v1`.                                              |
| `ghostVersion`    | The Ghost release whose candidate was refused, a plain tag.             |
| `fromVersion`     | The Ghost release the tenants run, a plain tag.                         |
| `images`          | Image name to digest; always holds `ghost-tenant`, the attested digest. |
| `releaseNotesUrl` | An https link, no credentials, no whitespace.                           |
| `heldAt`          | UTC, whole seconds.                                                     |

Stored as `release-records/v1/consent/<ghostVersion>-<tenant image hex>.json`
(`holdObjectKey`). Which route a digest took is not taken from the writer's
input: the workflow verifies the signed promotion attestation says `consent`
before it signs a hold. How consent is given, and what a controller does with a
hold, are not this package's.

## The envelope and the signature

One JSON object per stored object: `format`, `keyId`, `payload` (the record's
exact bytes, base64) and `signature` (base64). The signature is Ed25519 over
`branchleft-release-record/v1`, a newline, the payload length, a newline and the
payload bytes, so a signature made for another purpose or for other bytes never
verifies here. `keyId` is the SHA-256 of the signing public key and only picks
among the trusted keys; the reader trusts no key because an envelope names it.

The reader (`readReleaseRecord`) refuses, in this order: an object over 64 KiB;
text that is not JSON; an envelope that is not exactly the four fields; another
format; a `keyId` that is not trusted; base64 that does not round-trip or a
signature of the wrong size; a signature that does not verify; a payload that is
not a valid record; a payload that is not the record's one canonical spelling
(extra whitespace, a duplicate key, a reordering); and, when the object key is
given, a record stored under a name that is not its own. It never throws for bad
input and never returns a record it has not verified. A list of trusted public
keys lets a key be rotated: add the new one, sign with it, then drop the old.

What a signature does and does not give: it proves the record was made by the
holder of the signing key and was not changed. It does not stop someone with
write access to the bucket from putting back an older, validly signed record.
Which record the controller acts on, and refusing one older than the release it
is already moving, are the controller's rules (its own issue), not this
package's. `acceptedAt` is in the record for that.

## Attestation objects

For each image the record names, the release workflow stores two objects the host checks the
image from with no network, and one index that lists them. Each object is named by the sha256 of its
own bytes, so a name that does not match its bytes is refused, and a re-run that stores the same
object again writes the same bytes:

```
release-records/v1/attestations/<digest hex>/manifest.<sha256>.json   the image manifest; its sha256 is the digest
release-records/v1/attestations/<digest hex>/bundle.<sha256>.jsonl    the sigstore bundle from gh attestation download
release-records/v1/attestations/index/<ghostVersion>-<tenant hex>.json   the list of the release's objects
```

The index (`release-attestation-index/v1`) names each object's key and sha256, and is written after
the objects and before the release record. The release record's schema refuses unknown fields, so
the list cannot go in the record. A host fetches the objects, checks each one's sha256 against the
index, then verifies the bundle offline against the pinned `attestation/trusted_root.jsonl` with the
host's owner, repo, signer and source-ref rules (`attestation/offline_bundle.py`).

The objects sit inside `release-records/v1/`, the one folder the writer's key may write, so the
bucket policy is unchanged, and the writer does not need to read to store them. A re-run stops or
finishes by storing the same objects again. A re-run that fetches a new bundle adds that bundle's
object, and the index names only the bundle the run verified; the earlier one stays in the bucket
unnamed. The release reader refuses any object not stored under its own record key.

## The command line

```
node src/cli.ts sign   --ghost-version v6.66.0 --image ghost-tenant=sha256:<hex> \
                       [--image name=sha256:<hex> ...] --release-notes-url https://... \
                       [--accepted-at 2026-12-03T10:15:00Z] --out-dir DIR
    env RELEASE_RECORD_SIGNING_KEY   the Ed25519 private key, PKCS8 PEM
    prints  object-key=<key>  and  file=<path>

node src/cli.ts verify --file F --object-key release-records/v1/...
    env RELEASE_RECORD_PUBLIC_KEYS   one or more Ed25519 public key PEMs

node src/cli.ts sign-hold   --ghost-version v6.66.0 --from-version v6.65.0 \
                            --image ghost-tenant=sha256:<hex> --release-notes-url https://... \
                            [--held-at 2026-12-03T10:15:00Z] --out-dir DIR
node src/cli.ts verify-hold --file F --object-key release-records/v1/consent/...
    the same two environment variables; prints object-key and file as sign does
```

Exit 0 done, 2 a record was refused, 1 a usage error. `sign` never overwrites a
file and never prints the key.

## Keys

```
openssl genpkey -algorithm ed25519 -out release-record-signing.pem
openssl pkey -in release-record-signing.pem -pubout -out release-record-signing.pub
```

The private key is the secret `RELEASE_RECORD_SIGNING_KEY` and goes only to the
signing job. The public key is not secret: it is the variable
`RELEASE_RECORD_PUBLIC_KEYS`, read by the publish job and by the ring controller.

## Tests

`pnpm run typecheck`, `pnpm run coverage`. `test/sabotage.test.ts` breaks one
real line of `src/` in a throwaway copy per refusal (the signature check, the key
lookup, the name check, the canonical check, the base64 round-trip, the field
list, the digest shape, https) and asserts the bad record is accepted by the copy
(red) and refused by the real module (green). `test/holdSabotage.test.ts` does the
same for the hold: its folder, the signature, the format, the name, the fixed fields.

## Not claimed

- A record is written only when `release-record.yml` is dispatched by hand from
  `main` with its three inputs. Nothing on GitHub calls it: there is no nightly or
  pin-change trigger and no handoff from `promote-candidate.yml` (the owner's
  verdict of 5 December on branchLeft/workspace#4285). The bucket, its keys and the
  two environments are the owner's to provision.
- The package is `private`. The ring controller reading it (its own issue) means
  publishing it to GitHub Packages, as `render-core` is, or vendoring it.

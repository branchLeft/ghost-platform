# controlPlaneSpoolImagePush.ts

## pushDemoSpoolImage

The call site for `pushOciImage` (`controlPlaneImagePush.ts`) that delivers
the mail-spool image (`ghcr.io/branchleft/mailgun-shim`) to demo1, which may
not pull from a registry. It fixes the image name and the only workflow whose
attestation it accepts (`mailgun-shim-image.yml`), so an operator supplies no
digest and nothing that could name a different image.

The digest it sends is the one pin the host checks: the single `image:` line
of the spool Compose file (`SPOOL_COMPOSE_PATH`). Point it at the copy in the
signed commit that is pushed to demo1 (the role's vendored
`mail-spool-compose.demo1.yml`), and the image sent and the image the host
holds the spool to are the same digest. A file with no `image:` line, two,
another repository, or a tag with no digest is refused before anything is
verified or pulled (`pinnedSpoolDigest`). The line may be `name@sha256:<digest>` or
`name:<tag>@sha256:<digest>` (the form the standards' CON-3 reads); the tag must be
a plain Docker tag and is never sent or trusted, only the digest is.

After the pin it runs `pushOciImage`'s own checks: the attestation must verify
from `mailgun-shim-image.yml`, and the image the engine pulled must report that
same digest, or nothing is saved or sent.

On success it returns `name@digest`. It returns none unless the host answered
2xx and its reply body names the digest of the tar that was sent, so a refused
push or a reply from something that is not the receiver is never read as a
delivery.

The tar is written to a file this module creates exclusively (`wx`, owner
only) in a fresh `mkdtemp` directory, removed afterwards whatever the outcome.

It does not name the loaded image. The host loads the pushed tar by digest, so
the image lands unnamed; `demo1_egress_spool` tags it (`_image_carry.yml`) and
holds it to the pinned digest before the spool starts.

## controlPlaneSpoolImagePushCli.ts

One-shot entry. Reads `SPOOL_COMPOSE_PATH`, `PUSH_BASE_URL`, `PUSH_KEY_PATH`
and `VERIFY_SCRIPT`, prints one JSON line, exits non-zero when the host did not
accept the image. Excluded from coverage like `server.ts`: it is environment
wiring only.

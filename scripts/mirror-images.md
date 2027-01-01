# mirror-images.py

## What it does

Docker Hub rate-limits anonymous pulls per runner address, so this repo's CI
must not pull third-party images from it. This script copies each image in
`.github/image-mirror/images.json` to `ghcr.io/branchleft/mirror-private2/<name>`
by digest and proves the copy.

For each entry it:

1. asks the mirror for the tag `d-<first 12 hex of the digest>`; if that
   already resolves to the listed digest, the copy is skipped (idempotent);
2. otherwise runs `crane copy <source>@<digest> <mirror>/<name>:<tag>`, with up
   to three attempts and a growing pause, because the source is rate-limited;
3. fetches `<mirror>/<name>@<digest>` and checks the SHA-256 of the manifest
   bytes equals the listed digest. A mirror that serves other bytes, or
   nothing, fails the entry.

Exit 0 only if every entry verified. `--dry-run` prints the commands and runs
none; `--only <name>` limits the run to one package.

## The list

`images.json` holds one entry per image digest: the source registry path (no
tag, no digest), the pinned digest, the upstream tags it was resolved from, the
mirror package name, and the upstream licence with where it was read. An entry
is a digest, never a moving tag; adding an image is adding an entry with the
digest read from the source at that moment. The reference guard
(`assert-image-refs-on-mirror.md`) reads the same file.

## Authority

The workflow runs it with the run's own `GITHUB_TOKEN` and `packages: write`.
Nothing here logs in to Docker Hub or reads a stored secret. A copy from a
developer machine is not part of the design.

## Attestation

`image-mirror.yml` signs each mirrored digest with a build-provenance
attestation; a host refuses an image without one. Before signing,
`unattested_subjects.py` runs `verify-image-attestation.sh` on each digest, both
from the registry bundle and through the GitHub API, and drops it from the list
only if both pass. Eight images are checked at a time. A refusal, an error, a timeout, or running out of time keeps
it on the list. Each image left gets its own `Attest` job; none left, no job.
The jobs are not merged into one loop: the shared action signs one image per
step, and a looping job would need a second copy of it.

**To attest every image on every run again**, set `ATTEST_ONLY_MISSING` to
`'false'` in `image-mirror.yml` by pull request. Nothing else changes.

## Visibility gate

Before any push, each entry is probed anonymously with the probe in
`probe_private_packages.py` (no credential, no push):

- **Existing package, served anonymously:** the entry is refused. The mirror
  will not add to a public package: "<package> is public, so the mirror will not
  add to it. The owner deletes it and the next run republishes it private."
- **Existing package, refused anonymously:** proceeds.
- **New package (the probe says no such package):** refused unless the
  workflow's `allow_new_packages` input is true, set by hand only after the
  org's package creation is private-only. Scheduled and push runs never create
  a package. After the first push of a new package the anonymous probe runs
  again; if it is served, the run fails with `VISIBILITY FAILED` naming the
  package.
- **Probe unknown at any point:** refused (fail closed).

The gate reads visibility by its effect, not from an org setting: GitHub's REST
and GraphQL organisation objects document no package-creation field the
workflow token can read. A `--dry-run` runs no probe.

Tests cover each branch with a fake check (`VisibilityGateTests`).

## Tests

`scripts/test_image_mirror.py` runs the copy logic against a recording fake of
`crane`: the copy-then-verify order, the idempotent skip, a tag pointing at
another digest, a read-back mismatch, a missing mirror, retry and give-up, and
the list's validation.

## Visibility

The mirror packages are **private**. Reason (PRIN-1): the images are other parties' works under licences that set conditions on a public copy (the corresponding-source offer for the GPL-2.0 code in the mysql and percona-server images, notices and terms for the debian, alpine, pebble and AGPL-3.0 zitadel entries, and Docker's terms on standalone redistribution of Docker Hub images). Nothing in this repository meets those conditions, and `images.json` flags those entries `conditioned`. The private copy is for this organisation's own workflows and hosts. Secrecy is not the reason: the images are public upstream. A workflow cannot change a package's visibility. A first publish is private only while the organisation's package-creation setting does not allow public packages; the probe fails the run if a package is readable anonymously. A public package cannot be made private again.

Build artifacts, mirror copies and derived images alike, are private unless publishing one benefits the open-source community. This is a default for artifacts, not a rule about source, which stays public by default. The owner's words: "we are open-source first, source-available second. We don't need to make our build artifacts public unless they are beneficial to the open-source community."

The packages under the retired namespaces `ghcr.io/branchleft/mirror/` and `ghcr.io/branchleft/mirror-private/` were published public before this move and are not changed by this repository. The second was meant to be private; its packages were created public, which GitHub cannot reverse, so the mirror writes to a namespace that has never held a package, `mirror-private2`, and never reuses the retired names. They are not used by any reference in the tree (the reference guard refuses a literal pin to either), and the probe reports each as `LEGACY-PUBLIC` until the owner deletes them.

A fork of this public repository belongs to a third party, and GitHub's package documentation says that granting a public repository access to a private package can let its forks, and Dependabot, read it. Whether that applies to these packages has not been observed. It is not recorded as an accepted risk in `.claude/ACCEPTED-RISKS.md`. Whether to accept it, or to require it to be observed on the first run first, is the owner's decision; this change does not make it.

The consumers are this repository's workflows, pulling with `GITHUB_TOKEN` (`packages: read`) after a `docker login ghcr.io`. Nothing is pulled anonymously. Hosts are not consumers in this change: host stacks keep their Docker Hub references until a later change gives each pulling host its own read-only key through `DOCKER_CONFIG`. The upstream licences recorded in `images.json` are checked for this private copy only.

## Local development (no credential)

A private mirror must not make local work harder: an agent or the owner
building or testing on a laptop has no GHCR credential and needs none. Every
image reference therefore keeps the same digest and takes only its registry from
one variable whose default is the public source:

- Dockerfile: `ARG IMAGE_REGISTRY` then
  `FROM ${IMAGE_REGISTRY:-docker.io/library}/caddy:2-alpine@sha256:<digest>`;
- scripts and compose: `${IMAGE_REGISTRY:-docker.io/library}/node:26.5.0-bookworm-slim@sha256:<digest>`,
  the namespace being whatever the image's public source is (`docker.io/percona`,
  `ghcr.io/letsencrypt`, and so on).

With `IMAGE_REGISTRY` unset, which is every local run, Docker pulls the public
image by that digest. In CI the workflow sets
`IMAGE_REGISTRY=ghcr.io/branchleft/mirror-private2` (after a `docker login ghcr.io` with
`GITHUB_TOKEN`), the same reference resolves to the mirror copy, and the digest
guarantees the same bytes. A `docker build` takes the value from
`--build-arg IMAGE_REGISTRY`, which reads it from the environment. The mirror
package name is the last path component of the source, so the same tail works
for both. `assert-image-refs-on-mirror.md` says how the guard enforces it.

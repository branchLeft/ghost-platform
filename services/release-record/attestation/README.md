# Attestation objects for the release record

The narrative for `offline_bundle.py`: what the release workflow stores, and why, and how a host
checks it. The code is the authority; this file explains it.

Attestation objects for the release record: the files a host checks an image with, offline.

For each image a release record names, the release workflow stores two content-addressed objects
under `release-records/v1/attestations/<digest hex>/`:

  manifest.<sha256 of its bytes>.json    the image manifest; its sha256 is the digest
  bundle.<sha256 of its bytes>.jsonl     the sigstore bundle from `gh attestation download`

An object's name is the sha256 of its own bytes, so a name that does not match its bytes is refused,
and an existing object of the same name is the same bytes by construction. Then one index object,
`attestations/index/<ghost version>-<tenant hex>.json`, lists each object's key and sha256 for the
release. It is written last-but-one, before the release record: the record's schema is fixed and
refuses unknown fields, so the list cannot go in the record itself.

A host with no registry egress checks an image from the two objects it fetched and the pinned
trusted root (`trusted_root.jsonl`, the file its deploy verifier pins), with the host's owner, repo,
signer and source-ref rules. The host checks each object's sha256 against the index before it
verifies the attestation offline.

Subcommands:
  fetch   network: download the bundle and the raw manifest of each image into a staging folder
  verify  offline: check every staged image as the host will; any refusal exits 1
  plan    offline: verify, then print `object-key<TAB>local-path` for each object and the index, last
  publish store the planned objects in order; the caller writes the release record after it

Standard library only, so the release job runs it with the runner's own Python.

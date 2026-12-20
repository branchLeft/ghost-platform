"""Attestation objects for the release record: the files a host checks an image with, offline.

For each image a release record names, the release workflow stores two objects beside the record,
under `release-records/v1/attestations/<digest hex>/`:

  manifest.json   the image manifest, exactly the bytes whose sha256 is the digest
  bundle.jsonl    the sigstore bundle `gh attestation download` returned for that digest

A host with no registry egress checks an image from these two files and the pinned trusted root
(`trusted_root.jsonl`, the same file the host's deploy verifier pins), with the owner, repo, signer
and source-ref rules below. The rules are the ones `branchleft_deploy.py` passes to gh for its
offline path; they must not drift from it.

Subcommands:
  fetch   network: download the bundle and the raw manifest of each image into a staging folder
  verify  offline: check every staged image as the host will; any refusal exits 1
  plan    offline: verify, then print `object-key<TAB>local-path` for each file to store
  publish store the planned files write-once; an identical object already there counts as done

Standard library only, so the release job runs it with the runner's own Python.
"""

from __future__ import annotations

import argparse
import hashlib
import os
import re
import subprocess
import sys
import tempfile
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

REPO = "branchLeft/ghost-platform"
REGISTRY_PREFIX = "ghcr.io/branchleft"
OIDC_ISSUER = "https://token.actions.githubusercontent.com"
SOURCE_REF = "refs/heads/main"
MANIFEST_NAME = "manifest.json"
BUNDLE_NAME = "bundle.jsonl"

# Each image a release record may name, mapped to the one workflow in this repo that attests it on
# main. The same identities the release workflow's build check uses.
SIGNER_WORKFLOWS: dict[str, str] = {
    "ghost-tenant": "registry-push.yml",
    "portal-apps": "portal-apps-image.yml",
    "demo-edge": "demo-edge-image.yml",
    "demo-gate": "demo-gate-image.yml",
}

TRUSTED_ROOT = Path(__file__).resolve().parent / "trusted_root.jsonl"
# The sha256 of the pinned trusted root. Changing the file and this pin is one reviewed change.
TRUSTED_ROOT_SHA256 = "65ca537f6ed8a47fd0e560c421baa1f6c1efb8b25fc200d8c5c02c0e92eb2b9c"

# The one folder the release writer may put to, for attestation objects. It sits inside
# `release-records/v1/`, the folder the writer's key already holds, so the bucket policy is not
# widened. A release record is `release-records/v1/<name>.json`, so no record can match this.
ATTESTATIONS_PREFIX = "release-records/v1/attestations/"
_OBJECT_KEY = re.compile(
    r"release-records/v1/attestations/(?P<hex>[0-9a-f]{64})/(?P<file>manifest\.json|bundle\.jsonl)"
)
_IMAGE_ENTRY = re.compile(r"(?P<name>[a-z0-9][a-z0-9-]{0,62})=sha256:(?P<hex>[0-9a-f]{64})")

# The proxy points nowhere: the verification must not need the network, as on the host.
_DEAD_PROXY = "http://127.0.0.1:9"


class RefusedError(Exception):
    """A staged object or a name was refused. The message says why, for the job log."""


@dataclass(frozen=True)
class ImageEntry:
    name: str
    hex: str

    @property
    def digest(self) -> str:
        return f"sha256:{self.hex}"

    @property
    def signer(self) -> str:
        return f"{REPO}/.github/workflows/{SIGNER_WORKFLOWS[self.name]}"


def parse_image(entry: str) -> ImageEntry:
    """Parse `name=sha256:<64 hex>`, refusing a name with no known signer."""
    found = _IMAGE_ENTRY.fullmatch(entry)
    if found is None:
        raise RefusedError(f"an image is not name=sha256:<64 hex>: {entry!r}")
    name = found.group("name")
    if name not in SIGNER_WORKFLOWS:
        raise RefusedError(f"no build workflow is known for image {name}, so it cannot be verified")
    return ImageEntry(name=name, hex=found.group("hex"))


def object_key(digest_hex: str, filename: str) -> str:
    return f"{ATTESTATIONS_PREFIX}{digest_hex}/{filename}"


def allowed_object_key(key: str) -> bool:
    """True only for the two files of one digest, under the one attestation folder."""
    found = _OBJECT_KEY.fullmatch(key)
    return found is not None


def check_manifest(manifest: bytes, digest_hex: str) -> None:
    """The manifest file is the subject the bundle attests: its sha256 must be the digest."""
    actual = hashlib.sha256(manifest).hexdigest()
    if actual != digest_hex:
        raise RefusedError(
            f"the manifest hashes to sha256:{actual}, not the digest sha256:{digest_hex}"
        )


def check_trusted_root(path: Path) -> None:
    actual = hashlib.sha256(path.read_bytes()).hexdigest()
    if actual != TRUSTED_ROOT_SHA256:
        raise RefusedError("the trusted root does not match its pinned sha256; refusing to verify")


Runner = Callable[..., subprocess.CompletedProcess[bytes]]


def fetch_bundle(entry: ImageEntry, into: Path, run: Runner = subprocess.run) -> bytes:
    """Download the attestations for the digest with gh, and return the bundle's bytes."""
    before = set(into.iterdir())
    result = run(
        ["gh", "attestation", "download", f"oci://{REGISTRY_PREFIX}/{entry.name}@{entry.digest}",
         "--repo", REPO],
        cwd=into,
        check=False,
        capture_output=True,
        stdin=subprocess.DEVNULL,
    )
    if result.returncode != 0:
        raise RefusedError(f"gh could not download the attestations for {entry.name}: "
                           f"{result.stderr.decode(errors='replace').strip()}")
    new = [p for p in into.iterdir() if p not in before and p.suffix == ".jsonl"]
    if len(new) != 1:
        raise RefusedError(f"gh wrote {len(new)} bundle files for {entry.name}, expected one")
    return new[0].read_bytes()


def fetch_manifest(entry: ImageEntry, run: Runner = subprocess.run) -> bytes:
    """The raw manifest bytes for the digest, as the registry serves them."""
    result = run(
        ["docker", "buildx", "imagetools", "inspect", "--raw",
         f"{REGISTRY_PREFIX}/{entry.name}@{entry.digest}"],
        check=False,
        capture_output=True,
        stdin=subprocess.DEVNULL,
    )
    if result.returncode != 0:
        raise RefusedError(f"the registry would not serve the manifest of {entry.name}")
    return result.stdout


def stage_dir(root: Path, entry: ImageEntry) -> Path:
    return root / entry.hex


def fetch(entries: Sequence[ImageEntry], root: Path, run: Runner = subprocess.run) -> None:
    """Write each image's manifest and bundle under `root/<hex>/`, checking the manifest first."""
    for entry in entries:
        folder = stage_dir(root, entry)
        folder.mkdir(parents=True, exist_ok=True)
        manifest = fetch_manifest(entry, run)
        check_manifest(manifest, entry.hex)
        with tempfile.TemporaryDirectory(prefix="attest-dl-") as scratch:
            bundle = fetch_bundle(entry, Path(scratch), run)
        (folder / MANIFEST_NAME).write_bytes(manifest)
        (folder / BUNDLE_NAME).write_bytes(bundle)


def verify_one(entry: ImageEntry, folder: Path, run: Runner = subprocess.run) -> None:
    """Verify one staged image offline with the host's rules. Raises RefusedError on any failure."""
    manifest_path = folder / MANIFEST_NAME
    bundle_path = folder / BUNDLE_NAME
    for path in (manifest_path, bundle_path):
        if not path.is_file() or path.is_symlink() or path.stat().st_size == 0:
            raise RefusedError(f"{path.name} is missing, empty or a link for {entry.name}")
    check_manifest(manifest_path.read_bytes(), entry.hex)
    check_trusted_root(TRUSTED_ROOT)
    with tempfile.TemporaryDirectory(prefix="attest-home-") as home:
        env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": home,
            "GH_PROMPT_DISABLED": "1",
            "GH_NO_UPDATE_NOTIFIER": "1",
            "LC_ALL": "C",
            "HTTPS_PROXY": _DEAD_PROXY,
            "HTTP_PROXY": _DEAD_PROXY,
        }
        result = run(
            ["gh", "attestation", "verify", str(manifest_path),
             "--bundle", str(bundle_path),
             "--custom-trusted-root", str(TRUSTED_ROOT),
             "--repo", REPO,
             "--signer-workflow", entry.signer,
             "--source-ref", SOURCE_REF,
             "--cert-oidc-issuer", OIDC_ISSUER,
             "--deny-self-hosted-runners"],
            check=False,
            capture_output=True,
            env=env,
            stdin=subprocess.DEVNULL,
        )
    if result.returncode != 0:
        raise RefusedError(
            f"{entry.name} sha256:{entry.hex} is not attested by {entry.signer} on {SOURCE_REF} "
            f"in the staged bundle: {result.stderr.decode(errors='replace').strip()}"
        )


def plan(entries: Sequence[ImageEntry], root: Path, run: Runner = subprocess.run) -> list[tuple[str, Path]]:
    """Verify every image, then return the (object key, local file) pairs to store."""
    pairs: list[tuple[str, Path]] = []
    for entry in entries:
        folder = stage_dir(root, entry)
        verify_one(entry, folder, run)
        for filename in (MANIFEST_NAME, BUNDLE_NAME):
            key = object_key(entry.hex, filename)
            if not allowed_object_key(key):  # pragma: no cover - the key is built from fixed parts
                raise RefusedError(f"object key outside the attestation folder: {key}")
            pairs.append((key, folder / filename))
    return pairs


class StoreError(Exception):
    """The store refused or failed a request, for a reason other than the object already existing."""


class ObjectStore(Protocol):
    def put_if_absent(self, key: str, body: bytes) -> bool:
        """Store the object only where no object exists. True if stored, False if one already exists."""
        ...

    def read(self, key: str) -> bytes:
        """Return the stored bytes. Raises StoreError when the caller may not read them."""
        ...


def publish_objects(items: Sequence[tuple[str, bytes]], store: ObjectStore) -> list[str]:
    """Write each object once. Resumable: an object already stored with the same bytes counts as done.

    An object already stored with different bytes stops the run at once, and nothing further is
    written. When the writer cannot read an existing object, the run stops, because the bytes cannot
    be compared. The caller writes the release record only after this returns.
    """
    done: list[str] = []
    for key, body in items:
        if not allowed_object_key(key):
            raise RefusedError(f"object key outside the attestation folder: {key}")
        if store.put_if_absent(key, body):
            done.append(f"wrote {key}")
            continue
        try:
            existing = store.read(key)
        except StoreError as error:
            raise RefusedError(
                f"{key} already exists and this writer cannot read it to compare; "
                f"nothing further is written: {error}"
            ) from None
        if existing != body:
            raise RefusedError(f"{key} already exists with different bytes; nothing further is written")
        done.append(f"already stored, identical: {key}")
    return done


class AwsCliStore:
    """The bucket through the aws CLI, with the environment's writer credentials."""

    def __init__(self, endpoint: str, bucket: str, run: Runner = subprocess.run) -> None:
        self._endpoint = endpoint
        self._bucket = bucket
        self._run = run

    def put_if_absent(self, key: str, body: bytes) -> bool:
        with tempfile.TemporaryDirectory(prefix="attest-put-") as scratch:
            source = Path(scratch, "body")
            source.write_bytes(body)
            result = self._run(
                ["aws", "s3api", "put-object", "--endpoint-url", self._endpoint, "--bucket", self._bucket,
                 "--key", key, "--body", str(source), "--if-none-match", "*",
                 "--content-type", "application/octet-stream", "--query", "ETag", "--output", "text"],
                check=False, capture_output=True, stdin=subprocess.DEVNULL,
            )
        if result.returncode == 0:
            if result.stdout.decode(errors="replace").strip() in ("", "None"):
                raise StoreError(f"the bucket gave no receipt for {key}")
            return True
        message = result.stderr.decode(errors="replace")
        if "PreconditionFailed" in message:
            return False
        raise StoreError(f"put of {key} failed: {message.strip()}")

    def read(self, key: str) -> bytes:
        with tempfile.TemporaryDirectory(prefix="attest-get-") as scratch:
            target = Path(scratch, "body")
            result = self._run(
                ["aws", "s3api", "get-object", "--endpoint-url", self._endpoint, "--bucket", self._bucket,
                 "--key", key, str(target)],
                check=False, capture_output=True, stdin=subprocess.DEVNULL,
            )
            if result.returncode != 0:
                raise StoreError(result.stderr.decode(errors="replace").strip())
            return target.read_bytes()


def read_plan(path: Path) -> list[tuple[str, bytes]]:
    items: list[tuple[str, bytes]] = []
    for line in path.read_text().splitlines():
        key, _, file_name = line.partition("\t")
        items.append((key, Path(file_name).read_bytes()))
    return items


def _entries(values: Sequence[str]) -> list[ImageEntry]:
    return [parse_image(value) for value in values]


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="offline_bundle")
    sub = parser.add_subparsers(dest="command", required=True)
    for name in ("fetch", "verify", "plan"):
        p = sub.add_parser(name)
        p.add_argument("--image", action="append", required=True, help="name=sha256:<64 hex>")
        p.add_argument("--dir", required=True, type=Path, help="the staging folder")
    publish_parser = sub.add_parser("publish", help="store the planned objects, resumably")
    publish_parser.add_argument("--plan", required=True, type=Path, help="the plan's TSV file")
    publish_parser.add_argument("--endpoint", required=True)
    publish_parser.add_argument("--bucket", required=True)
    args = parser.parse_args(argv)
    try:
        if args.command == "publish":
            store = AwsCliStore(args.endpoint, args.bucket)
            for line in publish_objects(read_plan(args.plan), store):
                print(line, file=sys.stderr)
            return 0
        entries = _entries(args.image)
        if args.command == "fetch":
            fetch(entries, args.dir)
        elif args.command == "verify":
            for entry in entries:
                verify_one(entry, stage_dir(args.dir, entry))
                print(f"verified offline: {entry.name} {entry.digest}", file=sys.stderr)
        else:
            for key, path in plan(entries, args.dir):
                print(f"{key}\t{path}")
    except RefusedError as error:
        print(f"::error::{error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

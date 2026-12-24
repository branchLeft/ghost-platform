"""Offline attestation objects for the release record. See README.md beside this file."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

REPO = "branchLeft/ghost-platform"
REGISTRY_PREFIX = "ghcr.io/branchleft"
OIDC_ISSUER = "https://token.actions.githubusercontent.com"
SOURCE_REF = "refs/heads/main"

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

# Objects live inside `release-records/v1/`, the folder the writer's key already holds, so the
# bucket policy is not widened. A release record is `release-records/v1/<name>.json` and matches
# none of these.
ATTESTATIONS_PREFIX = "release-records/v1/attestations/"
INDEX_SCHEMA = "release-attestation-index/v1"
_HEX = "[0-9a-f]{64}"
_EXTENSION: dict[str, str] = {"manifest": "json", "bundle": "jsonl"}
_OBJECT_KEY = re.compile(
    rf"release-records/v1/attestations/({_HEX})/(manifest|bundle)\.({_HEX})\.(json|jsonl)"
)
_INDEX_KEY = re.compile(
    rf"release-records/v1/attestations/index/v[0-9]+\.[0-9]+\.[0-9]+-({_HEX})\.json"
)
_STAGED = re.compile(rf"(manifest|bundle)\.({_HEX})\.(json|jsonl)")
_IMAGE_ENTRY = re.compile(r"(?P<name>[a-z0-9][a-z0-9-]{0,62})=sha256:(?P<hex>[0-9a-f]{64})")
_GHOST_VERSION = re.compile(r"v[0-9]+\.[0-9]+\.[0-9]+")

# The proxy points nowhere: the verification must not need the network, as on the host.
_DEAD_PROXY = "http://127.0.0.1:9"


class RefusedError(Exception):
    """A staged object or a name was refused. The message says why, for the job log."""


class StoreError(Exception):
    """The bucket refused or failed a request."""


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


Runner = Callable[..., subprocess.CompletedProcess[bytes]]


def parse_image(entry: str) -> ImageEntry:
    """Parse `name=sha256:<64 hex>`, refusing a name with no known signer."""
    found = _IMAGE_ENTRY.fullmatch(entry)
    if found is None:
        raise RefusedError(f"an image is not name=sha256:<64 hex>: {entry!r}")
    name = found.group("name")
    if name not in SIGNER_WORKFLOWS:
        raise RefusedError(f"no build workflow is known for image {name}, so it cannot be verified")
    return ImageEntry(name=name, hex=found.group("hex"))


def staged_name(kind: str, body: bytes) -> str:
    """The name an object is stored under: its kind and the sha256 of its own bytes."""
    return f"{kind}.{hashlib.sha256(body).hexdigest()}.{_EXTENSION[kind]}"


def object_key(digest_hex: str, kind: str, sha: str) -> str:
    return f"{ATTESTATIONS_PREFIX}{digest_hex}/{kind}.{sha}.{_EXTENSION[kind]}"


def index_key(ghost_version: str, tenant_hex: str) -> str:
    return f"{ATTESTATIONS_PREFIX}index/{ghost_version}-{tenant_hex}.json"


def allowed_object_key(key: str) -> bool:
    """True only for a manifest or bundle object, under its own digest, with its own extension."""
    found = _OBJECT_KEY.fullmatch(key)
    return found is not None and _EXTENSION[found.group(2)] == found.group(4)


def allowed_index_key(key: str) -> bool:
    return _INDEX_KEY.fullmatch(key) is not None


def check_manifest(manifest: bytes, digest_hex: str) -> None:
    """The manifest file is the subject the bundle attests: its sha256 must be the digest."""
    actual = hashlib.sha256(manifest).hexdigest()
    if actual != digest_hex:
        raise RefusedError(
            f"the manifest hashes to sha256:{actual}, not the digest sha256:{digest_hex}"
        )


def check_trusted_root(path: Path) -> None:
    try:
        actual = hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError as error:
        raise RefusedError(f"the trusted root cannot be read ({error.strerror})") from error
    if actual != TRUSTED_ROOT_SHA256:
        raise RefusedError("the trusted root does not match its pinned sha256; refusing to verify")


# The OCI label an image build sets for the release it carries. The check reads it from the image's
# own config, the one the signed digest names; nothing is run from the image.
VERSION_LABEL = "org.opencontainers.image.version"


def check_config_version(ghost_version: str, raw: bytes) -> None:
    """Refuse unless every platform's image config carries exactly this Ghost version.

    `raw` is the JSON that `docker buildx imagetools inspect --format '{{json .Image}}'` prints: one
    image config, or a map of platform to image config. A missing label, a different version, or an
    unreadable config is a refusal, so a false index cannot be written for the wrong version.
    """
    if not _GHOST_VERSION.fullmatch(ghost_version):
        raise RefusedError(f"the release version is not a plain tag: {ghost_version!r}")
    try:
        data = json.loads(raw)
    except ValueError as error:
        raise RefusedError("the image config is not JSON") from error
    if not isinstance(data, dict) or not data:
        raise RefusedError("the image config is empty")
    configs = [data] if "config" in data else list(data.values())
    wanted = ghost_version.removeprefix("v")
    for config in configs:
        labels = (config.get("config") or {}).get("Labels") if isinstance(config, dict) else None
        found = labels.get(VERSION_LABEL) if isinstance(labels, dict) else None
        if not isinstance(found, str) or not found:
            raise RefusedError("the image config carries no Ghost version label")
        if found.removeprefix("v") != wanted:
            raise RefusedError(f"the image config says {found}, not {ghost_version}")


def check_single_tenant(values: Sequence[str]) -> ImageEntry:
    """Accept exactly one image, and it must be ghost-tenant: nothing else may be stored by proof."""
    if len(values) != 1:
        raise RefusedError("store-proof takes exactly one image, ghost-tenant")
    entry = parse_image(values[0])
    if entry.name != "ghost-tenant":
        raise RefusedError(f"store-proof takes only ghost-tenant, not {entry.name}")
    return entry


def record_url(endpoint: str, bucket: str, ghost_version: str, tenant_hex: str) -> str:
    """The public address of a release record, path style, as the release record publish job writes it."""
    key = f"release-records/v1/{ghost_version}-{tenant_hex}.json"
    return f"{endpoint.rstrip('/')}/{bucket}/{key}"


def http_status(url: str) -> int:
    """The HTTP status of an unauthenticated HEAD; -1 when no answer came at all."""
    request = urllib.request.Request(url, method="HEAD")
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return int(response.status)
    except urllib.error.HTTPError as error:
        return int(error.code)
    except (OSError, ValueError):
        return -1


def check_record_absent(url: str, status: Callable[[str], int] = http_status) -> None:
    """Refuse when a release record already exists at this address, or when no answer says it does not.

    Only a 404 is "not there". A record found, or any other answer, refuses, so an index is never
    written beside a release record that may already name it.
    """
    code = status(url)
    if code == 404:
        return
    if code == 200:
        raise RefusedError("a release record already exists for this version and image; nothing is stored")
    raise RefusedError(f"could not tell whether a release record exists (answer {code}); nothing is stored")


def fetch_bundle(entry: ImageEntry, into: Path, run: Runner = subprocess.run) -> bytes:
    """Download the attestations for the digest with gh, and return the bundle's bytes."""
    before = set(into.iterdir())
    result = run(
        [
            "gh",
            "attestation",
            "download",
            f"oci://{REGISTRY_PREFIX}/{entry.name}@{entry.digest}",
            "--repo",
            REPO,
        ],
        cwd=into,
        check=False,
        capture_output=True,
        stdin=subprocess.DEVNULL,
    )
    if result.returncode != 0:
        raise RefusedError(
            f"gh could not download the attestations for {entry.name}: "
            f"{result.stderr.decode(errors='replace').strip()}"
        )
    new = [p for p in into.iterdir() if p not in before and p.suffix == ".jsonl"]
    if len(new) != 1:
        raise RefusedError(f"gh wrote {len(new)} bundle files for {entry.name}, expected one")
    return new[0].read_bytes()


def fetch_manifest(entry: ImageEntry, run: Runner = subprocess.run) -> bytes:
    """The raw manifest bytes for the digest, as the registry serves them."""
    result = run(
        [
            "docker",
            "buildx",
            "imagetools",
            "inspect",
            "--raw",
            f"{REGISTRY_PREFIX}/{entry.name}@{entry.digest}",
        ],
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
    """Stage each image's manifest and bundle under their content names, replacing any earlier pair."""
    for entry in entries:
        folder = stage_dir(root, entry)
        folder.mkdir(parents=True, exist_ok=True)
        for old in folder.iterdir():
            if _STAGED.fullmatch(old.name):
                old.unlink()
        manifest = fetch_manifest(entry, run)
        check_manifest(manifest, entry.hex)
        with tempfile.TemporaryDirectory(prefix="attest-dl-") as scratch:
            bundle = fetch_bundle(entry, Path(scratch), run)
        (folder / staged_name("manifest", manifest)).write_bytes(manifest)
        (folder / staged_name("bundle", bundle)).write_bytes(bundle)


def staged_files(folder: Path) -> tuple[Path, Path]:
    """The one manifest and the one bundle staged in `folder`, each named by its own sha256.

    A file whose name is not the sha256 of its bytes is refused, so a swapped object cannot pass.
    """
    if not folder.is_dir():
        raise RefusedError(f"{folder.name} is not staged")
    found: dict[str, list[Path]] = {"manifest": [], "bundle": []}
    for path in sorted(folder.iterdir()):
        match = _STAGED.fullmatch(path.name)
        if match is None:
            continue
        kind, sha = match.group(1), match.group(2)
        if path.is_symlink() or not path.is_file():
            raise RefusedError(f"{path.name} is not a regular file")
        if hashlib.sha256(path.read_bytes()).hexdigest() != sha:
            raise RefusedError(f"{path.name} does not match its own sha256; refusing it")
        found[kind].append(path)
    if len(found["manifest"]) != 1 or len(found["bundle"]) != 1:
        raise RefusedError(f"{folder.name} must hold exactly one manifest and one bundle")
    return found["manifest"][0], found["bundle"][0]


def verify_one(entry: ImageEntry, folder: Path, run: Runner = subprocess.run) -> None:
    """Verify one staged image offline with the host's rules. Raises RefusedError on any failure."""
    manifest_path, bundle_path = staged_files(folder)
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
            [
                "gh",
                "attestation",
                "verify",
                str(manifest_path),
                "--bundle",
                str(bundle_path),
                "--custom-trusted-root",
                str(TRUSTED_ROOT),
                "--repo",
                REPO,
                "--signer-workflow",
                entry.signer,
                "--source-ref",
                SOURCE_REF,
                "--cert-oidc-issuer",
                OIDC_ISSUER,
                "--deny-self-hosted-runners",
            ],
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


def plan(
    entries: Sequence[ImageEntry], root: Path, ghost_version: str, run: Runner = subprocess.run
) -> list[tuple[str, Path]]:
    """Verify every image, then return (key, file) for each object and the index, the index last.

    The index names exactly the objects this run verified. It is written to `root/index.json`.
    """
    if not _GHOST_VERSION.fullmatch(ghost_version):
        raise RefusedError(f"the release version is not a plain tag: {ghost_version!r}")
    pairs: list[tuple[str, Path]] = []
    images: dict[str, object] = {}
    tenant_hex: str | None = None
    for entry in entries:
        folder = stage_dir(root, entry)
        verify_one(entry, folder, run)
        listed: list[dict[str, str]] = []
        for kind, path in zip(("manifest", "bundle"), staged_files(folder)):
            sha = path.name.split(".")[1]
            key = object_key(entry.hex, kind, sha)
            pairs.append((key, path))
            listed.append({"key": key, "sha256": sha})
        images[entry.name] = {"digest": entry.digest, "objects": listed}
        if entry.name == "ghost-tenant":
            tenant_hex = entry.hex
    if tenant_hex is None:
        raise RefusedError("the images name no ghost-tenant, so there is no release index to write")
    index = {"schema": INDEX_SCHEMA, "ghostVersion": ghost_version, "images": images}
    index_path = root / "index.json"
    index_path.write_bytes(json.dumps(index, sort_keys=True, separators=(",", ":")).encode() + b"\n")
    pairs.append((index_key(ghost_version, tenant_hex), index_path))
    return pairs


class ObjectStore(Protocol):
    def put(self, key: str, body: bytes) -> None:
        """Store the object under the key. Overwriting a key writes the same bytes, by construction."""
        ...


def publish_objects(items: Sequence[tuple[str, bytes]], store: ObjectStore) -> list[str]:
    """Store each object in order. Every key and name is checked before the first put.

    A re-run stores the same objects again, which is harmless, so a half-written release is finished
    by running again. The caller writes the release record after this returns.
    """
    for key, body in items:
        if allowed_object_key(key):
            found = _OBJECT_KEY.fullmatch(key)
            assert found is not None
            if hashlib.sha256(body).hexdigest() != found.group(3):
                raise RefusedError(f"{key} does not match its own sha256; nothing is written")
        elif not allowed_index_key(key):
            raise RefusedError(f"object key outside the attestation folder: {key}")
    done: list[str] = []
    for key, body in items:
        store.put(key, body)
        done.append(f"stored {key}")
    return done


class AwsCliStore:
    """The bucket through the aws CLI, with the environment's writer credentials."""

    def __init__(self, endpoint: str, bucket: str, run: Runner = subprocess.run) -> None:
        self._endpoint = endpoint
        self._bucket = bucket
        self._run = run

    def put(self, key: str, body: bytes) -> None:
        with tempfile.TemporaryDirectory(prefix="attest-put-") as scratch:
            source = Path(scratch, "body")
            source.write_bytes(body)
            result = self._run(
                [
                    "aws",
                    "s3api",
                    "put-object",
                    "--endpoint-url",
                    self._endpoint,
                    "--bucket",
                    self._bucket,
                    "--key",
                    key,
                    "--body",
                    str(source),
                    "--content-type",
                    "application/octet-stream",
                    "--query",
                    "ETag",
                    "--output",
                    "text",
                ],
                check=False,
                capture_output=True,
                stdin=subprocess.DEVNULL,
            )
        if result.returncode != 0:
            raise StoreError(f"put of {key} failed: {result.stderr.decode(errors='replace').strip()}")
        if result.stdout.decode(errors="replace").strip() in ("", "None"):
            raise StoreError(f"the bucket gave no receipt for {key}")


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
        if name == "plan":
            p.add_argument("--ghost-version", required=True, help="the release tag, such as v6.66.0")
    publish_parser = sub.add_parser("publish", help="store the planned objects in order")
    publish_parser.add_argument("--plan", required=True, type=Path, help="the plan's TSV file")
    publish_parser.add_argument("--endpoint", required=True)
    publish_parser.add_argument("--bucket", required=True)
    config_parser = sub.add_parser("config-check", help="the image's own config carries this version")
    config_parser.add_argument("--image", action="append", required=True, help="name=sha256:<64 hex>")
    config_parser.add_argument("--ghost-version", required=True)
    config_parser.add_argument("--config", required=True, type=Path, help="the config JSON file")
    record_parser = sub.add_parser("record-absent", help="no release record is stored for this version")
    record_parser.add_argument("--image", action="append", required=True, help="name=sha256:<64 hex>")
    record_parser.add_argument("--ghost-version", required=True)
    record_parser.add_argument("--endpoint", required=True)
    record_parser.add_argument("--bucket", required=True)
    args = parser.parse_args(argv)
    try:
        if args.command == "publish":
            for line in publish_objects(read_plan(args.plan), AwsCliStore(args.endpoint, args.bucket)):
                print(line, file=sys.stderr)
            return 0
        if args.command == "config-check":
            tenant = check_single_tenant(args.image)
            check_config_version(args.ghost_version, args.config.read_bytes())
            print(f"config carries {args.ghost_version}: {tenant.digest}", file=sys.stderr)
            return 0
        if args.command == "record-absent":
            tenant = check_single_tenant(args.image)
            check_record_absent(record_url(args.endpoint, args.bucket, args.ghost_version, tenant.hex))
            print("no release record stored for this version and image", file=sys.stderr)
            return 0
        entries = _entries(args.image)
        if args.command == "fetch":
            fetch(entries, args.dir)
        elif args.command == "verify":
            for entry in entries:
                verify_one(entry, stage_dir(args.dir, entry))
                print(f"verified offline: {entry.name} {entry.digest}", file=sys.stderr)
        else:
            for key, path in plan(entries, args.dir, args.ghost_version):
                print(f"{key}\t{path}")
    except (RefusedError, StoreError) as error:
        print(f"::error::{error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

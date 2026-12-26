#!/usr/bin/env python3
"""Copy every image in the mirror list to GHCR by digest and read each back.

Usage:
    mirror-images.py [--list PATH] [--crane PATH] [--dry-run] [--only NAME]

Idempotent: an entry already mirrored is verified, not copied again.
Exit 0 if every entry verified, 1 if any did not, 2 on a bad list.
See scripts/mirror-images.md.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Callable

sys.path.insert(0, str(Path(__file__).resolve().parent))
import ghost_pins  # noqa: E402
import probe_private_packages as probe  # noqa: E402

DEFAULT_LIST = Path(__file__).resolve().parent.parent / ".github" / "image-mirror" / "images.json"
DIGEST = re.compile(r"\Asha256:[0-9a-f]{64}\Z")
NAME = re.compile(r"\A[a-z0-9]+(-[a-z0-9]+)*\Z")
SOURCE = re.compile(r"\A[a-z0-9.-]+(:[0-9]+)?(/[a-z0-9._-]+)+\Z")
REGISTRY = re.compile(r"\Aghcr\.io/branchleft/mirror-private2\Z")
COPY_ATTEMPTS = 3

# (argv) -> (returncode, stdout bytes, stderr text)
Runner = Callable[[list[str]], tuple[int, bytes, str]]


class ListError(Exception):
    pass


def load_list(path: Path) -> tuple[str, list[dict]]:
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError) as err:
        raise ListError(f"cannot read {path}: {err}") from err
    registry = data.get("registry")
    if not isinstance(registry, str) or not REGISTRY.match(registry):
        raise ListError(f"registry must be ghcr.io/branchleft/mirror-private2, got {registry!r}")
    images = data.get("images")
    if not isinstance(images, list) or not images:
        raise ListError("images must be a non-empty list")
    seen: set[tuple[str, str]] = set()
    for i, entry in enumerate(images):
        for key in ("name", "source", "digest", "licence", "redistribution", "licenceSource"):
            if not isinstance(entry.get(key), str) or not entry[key]:
                raise ListError(f"images[{i}] is missing {key}")
        tags = entry.get("upstreamTags")
        if not isinstance(tags, list) or not tags or not all(isinstance(t, str) and t for t in tags):
            raise ListError(f"images[{i}] upstreamTags must be a non-empty list of strings")
        pins = entry.get("hostPins", [])
        if not isinstance(pins, list) or not all(isinstance(p, str) and p for p in pins):
            raise ListError(f"images[{i}] hostPins must be a list of strings")
        if not NAME.match(entry["name"]):
            raise ListError(f"images[{i}] name {entry['name']!r} is not a lowercase package name")
        if not SOURCE.match(entry["source"]):
            raise ListError(f"images[{i}] source {entry['source']!r} is not a registry path without tag or digest")
        if entry["name"] != entry["source"].rsplit("/", 1)[-1]:
            raise ListError(f"images[{i}] name must be the source's last path component, so ${{IMAGE_REGISTRY:-<namespace>}}/<name> works")
        if not DIGEST.match(entry["digest"]):
            raise ListError(f"images[{i}] digest {entry['digest']!r} is not sha256:<64 hex>")
        if entry["redistribution"] not in ("permitted", "conditioned"):
            raise ListError(f"images[{i}] redistribution must be permitted or conditioned")
        key2 = (entry["name"], entry["digest"])
        if key2 in seen:
            raise ListError(f"images[{i}] repeats {entry['name']} {entry['digest']}")
        seen.add(key2)
    return registry, images


def mirror_tag(digest: str) -> str:
    return "d-" + digest.split(":", 1)[1][:12]


def refs(registry: str, entry: dict) -> tuple[str, str, str]:
    """Source ref, mirror tag ref, mirror digest ref."""
    source = f"{entry['source']}@{entry['digest']}"
    tagged = f"{registry}/{entry['name']}:{mirror_tag(entry['digest'])}"
    pinned = f"{registry}/{entry['name']}@{entry['digest']}"
    return source, tagged, pinned


def mirror_one(
    registry: str,
    entry: dict,
    crane: str,
    run: Runner,
    sleep: Callable[[float], None] = time.sleep,
    log: Callable[[str], None] = print,
) -> bool:
    source, tagged, pinned = refs(registry, entry)
    want = entry["digest"]

    code, out, _ = run([crane, "digest", tagged])
    if code == 0 and out.decode().strip() == want:
        log(f"already mirrored: {tagged}")
    else:
        copied = False
        for attempt in range(1, COPY_ATTEMPTS + 1):
            code, _, err = run([crane, "copy", source, tagged])
            if code == 0:
                copied = True
                break
            log(f"copy attempt {attempt}/{COPY_ATTEMPTS} failed for {source}: {err.strip()[:300]}")
            if attempt < COPY_ATTEMPTS:
                sleep(15 * attempt)
        if not copied:
            return False

    code, manifest, err = run([crane, "manifest", pinned])
    if code != 0:
        log(f"READ-BACK FAILED: {pinned}: {err.strip()[:300]}")
        return False
    got = "sha256:" + hashlib.sha256(manifest).hexdigest()
    if got != want:
        log(f"DIGEST MISMATCH: {pinned} serves {got}, list says {want}")
        return False
    tags = ", ".join(entry["upstreamTags"])
    log(f"verified {pinned} (from {entry['source']}, upstream tags {tags})")
    return True


# (repo path under the owner, e.g. branchleft/mirror-private2/ghost) -> anonymous verdict
Check = Callable[[str], probe.Result]
GHCR_HOST = "ghcr.io"


def default_check(repo: str) -> probe.Result:
    return probe.check_package(probe.HttpsTransport(), GHCR_HOST, repo)


def repo_path(registry: str, name: str) -> str:
    return registry.split("/", 1)[1] + "/" + name


NEW_PACKAGE_REFUSAL = (
    "{name} does not exist yet, and new packages need allow_new_packages. "
    "Only after the org's package creation is set to private-only."
)


def pre_push_gate(registry: str, name: str, check: Check, allow_new: bool) -> tuple[str | None, bool]:
    """Return (refusal or None, whether this push creates the package).

    Read by effect, before any push: an existing package must already refuse
    an anonymous pull. A missing one is new and needs the dispatch input.
    """
    result = check(repo_path(registry, name))
    if result.verdict is probe.Verdict.REFUSED:
        return None, False
    if result.verdict is probe.Verdict.SERVED:
        return (
            f"{name} is public, so the mirror will not add to it. The owner deletes it "
            "and the next run republishes it private.",
            False,
        )
    if result.verdict is probe.Verdict.MISSING:
        if allow_new:
            return None, True
        return NEW_PACKAGE_REFUSAL.format(name=name), False
    return f"{name}: visibility unknown before the push ({result.detail}); refusing.", False


def post_push_gate(registry: str, name: str, check: Check) -> str | None:
    """After the first push of a new package: it must refuse anonymous pulls."""
    result = check(repo_path(registry, name))
    if result.verdict is probe.Verdict.REFUSED:
        return None
    if result.verdict is probe.Verdict.SERVED:
        return (
            f"{name} was created PUBLIC by this run: the org's package creation allows "
            "public packages. The owner deletes it; set package creation to private-only "
            "before any new package is allowed."
        )
    return f"{name}: visibility unknown after the first push ({result.detail}); failing closed."


def subprocess_runner(argv: list[str]) -> tuple[int, bytes, str]:
    done = subprocess.run(argv, capture_output=True, check=False)
    return done.returncode, done.stdout, done.stderr.decode(errors="replace")


def dry_run_lines(registry: str, images: list[dict], crane: str) -> list[str]:
    lines = []
    for entry in images:
        source, tagged, pinned = refs(registry, entry)
        lines.append(f"{crane} digest {tagged}   # skip the copy if this equals {entry['digest']}")
        lines.append(f"{crane} copy {source} {tagged}")
        lines.append(f"{crane} manifest {pinned}   # sha256 of the bytes must equal {entry['digest']}")
    return lines


def main(
    argv: list[str],
    run: Runner = subprocess_runner,
    sleep: Callable[[float], None] = time.sleep,
    check: Check = default_check,
) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--list", type=Path, default=DEFAULT_LIST)
    parser.add_argument("--crane", default="crane")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--only", help="mirror only the entries with this package name")
    parser.add_argument(
        "--dockerfile",
        type=Path,
        help="also mirror the Ghost pin in this Dockerfile and the one it replaced (from git history)",
    )
    parser.add_argument(
        "--allow-new-packages",
        action="store_true",
        help="allow a push that creates a package; only after the org's package creation is private-only",
    )
    args = parser.parse_args(argv)

    try:
        registry, images = load_list(args.list)
    except ListError as err:
        print(f"bad list: {err}", file=sys.stderr)
        return 2
    if args.dockerfile is not None:
        try:
            pins = ghost_pins.pairs_to_mirror(args.dockerfile)
            images = images + ghost_pins.derived_mirror_entries(pins, images)
        except ghost_pins.PinError as err:
            print(f"bad Dockerfile pin: {err}", file=sys.stderr)
            return 2
    if args.only:
        images = [e for e in images if e["name"] == args.only]
        if not images:
            print(f"no entry named {args.only}", file=sys.stderr)
            return 2

    if args.dry_run:
        print("\n".join(dry_run_lines(registry, images, args.crane)))
        print(f"dry run: {len(images)} entries, nothing was run")
        return 0

    failed: list[dict] = []
    for entry in images:
        refusal, is_new = pre_push_gate(registry, entry["name"], check, args.allow_new_packages)
        if refusal is not None:
            print(f"VISIBILITY REFUSED: {refusal}", file=sys.stderr)
            failed.append(entry)
            continue
        if not mirror_one(registry, entry, args.crane, run, sleep):
            failed.append(entry)
            continue
        if is_new:
            refusal = post_push_gate(registry, entry["name"], check)
            if refusal is not None:
                print(f"VISIBILITY FAILED: {refusal}", file=sys.stderr)
                return 1
    print(f"{len(images) - len(failed)}/{len(images)} entries verified")
    for entry in failed:
        print(f"FAILED: {entry['name']} {entry['digest']}", file=sys.stderr)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

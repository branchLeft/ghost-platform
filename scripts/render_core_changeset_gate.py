#!/usr/bin/env python3
"""Fail a pull request that changes render-core without a changeset.

render-core/ is released through its own changeset setup (render-core/.changeset/),
separate from every other family in this repo. A diff that changes anything under
render-core/ must add at least one changeset (render-core/.changeset/*.md, README.md
excluded). An empty changeset is the explicit no-release marker.

The one other change allowed without an added changeset is the release pull request
itself: it deletes the changesets it consumes and touches only render-core/package.json
and render-core/CHANGELOG.md. A deletion alone does not pass, so a change to the package
cannot ride in on a release.

Usage: render_core_changeset_gate.py [--base REF]   (REF defaults to origin/main)
"""

from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

PACKAGE_PREFIX = "render-core/"
CHANGESET_PREFIX = "render-core/.changeset/"
RELEASE_FILES = frozenset({"render-core/package.json", "render-core/CHANGELOG.md"})


def is_changeset(path: str) -> bool:
    return (
        path.startswith(CHANGESET_PREFIX)
        and path.endswith(".md")
        and Path(path).name != "README.md"
    )


def touches_package(changed: list[str]) -> bool:
    """True when a changed file is part of render-core itself, not its changeset setup."""
    return any(
        path.startswith(PACKAGE_PREFIX) and not path.startswith(CHANGESET_PREFIX)
        for path in changed
    )


def is_release_consumption(changed: list[str], deleted: list[str]) -> bool:
    """True when the diff is a release: it deletes changesets and touches nothing else."""
    if not any(is_changeset(path) for path in deleted):
        return False
    return all(
        (path in deleted and is_changeset(path)) or path in RELEASE_FILES
        for path in changed
    )


def missing_changeset_message(
    changed: list[str], added: list[str], deleted: list[str]
) -> str | None:
    """Return the failure message, or None when the diff is acceptable."""
    if not touches_package(changed):
        return None
    if any(is_changeset(path) for path in added):
        return None
    if is_release_consumption(changed, deleted):
        return None
    return (
        "render-core changed with no changeset added. Add a file under "
        "render-core/.changeset/ (see render-core/.changeset/README.md), "
        "or an empty one for no release, and commit it in this PR."
    )


def _git_lines(args: list[str], root: Path) -> list[str]:
    out = subprocess.run(
        ["git", *args], cwd=root, check=True, capture_output=True, text=True
    ).stdout
    return [line for line in out.splitlines() if line]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--base", default="origin/main")
    args = parser.parse_args(argv)
    root = Path(__file__).resolve().parent.parent
    diff = f"{args.base}...HEAD"
    changed = _git_lines(["diff", "--name-only", diff], root)
    added = _git_lines(["diff", "--name-only", "--diff-filter=A", diff], root)
    deleted = _git_lines(["diff", "--name-only", "--diff-filter=D", diff], root)
    message = missing_changeset_message(changed, added, deleted)
    if message is None:
        print("render-core changeset gate: ok")
        return 0
    print(f"::error::{message}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""Fail a pull request that changes the broker without a changeset.

services/broker/ is released through its own changeset setup (services/broker/.changeset/),
as render-core is through render-core/.changeset/. A diff that changes anything under
services/broker/ must add at least one changeset (services/broker/.changeset/*.md, README.md
excluded). An empty changeset is the explicit no-release marker.

The one other change allowed without an added changeset is the release pull request
itself: it deletes the changesets it consumes and touches only services/broker/package.json
and services/broker/CHANGELOG.md. A deletion alone does not pass, so a change to the
package cannot ride in on a release.

Usage: broker_changeset_gate.py [--base REF]   (REF defaults to origin/main)
"""

from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

PACKAGE_PREFIX = "services/broker/"
CHANGESET_PREFIX = "services/broker/.changeset/"
RELEASE_FILES = frozenset({"services/broker/package.json", "services/broker/CHANGELOG.md"})


def is_changeset(path: str) -> bool:
    return (
        path.startswith(CHANGESET_PREFIX)
        and path.endswith(".md")
        and Path(path).name != "README.md"
    )


def touches_package(changed: list[str]) -> bool:
    """True when a changed file is part of the broker itself, not its changeset setup."""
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
        "services/broker changed with no changeset added. Add a file under "
        "services/broker/.changeset/ (see services/broker/.changeset/README.md), "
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
        print("broker changeset gate: ok")
        return 0
    print(f"::error::{message}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())

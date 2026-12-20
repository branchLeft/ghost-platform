#!/usr/bin/env python3
"""Fail a pull request that changes what ring-controller ships without a changeset.

A diff that changes a shipping file under services/ring-controller/ must add at least
one changeset (services/ring-controller/.changeset/*.md, README.md excluded). An empty
changeset (`changeset add --empty`) is the explicit no-release marker.

Shipping means: any file under services/ring-controller/ except its changeset setup,
its tests (test/, test_*.py, *.test.ts), markdown and vitest.config.ts. When in doubt a
file counts, so the gate fails safe.

The one change allowed without an added changeset is the release pull request: head
branch changeset-release/ring-controller, opened by the branchleft-release App, which
deletes the changesets it consumes and touches only package.json and CHANGELOG.md. A
deletion alone does not pass, and a changed source file on that branch still fails.

Usage: changeset_gate.py [--base REF] [--head-ref NAME --author LOGIN]
       (REF defaults to origin/main; NAME and LOGIN are the PR's head branch and author)
       changeset_gate.py --self-test
"""

from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import PurePosixPath

PACKAGE_PREFIX = "services/ring-controller/"
CHANGESET_PREFIX = "services/ring-controller/.changeset/"
RELEASE_HEAD = "changeset-release/ring-controller"
# The App the release workflow opens its pull request as. Not GITHUB_TOKEN (it opens a
# pull request that triggers no CI) and not the agents' App.
RELEASE_AUTHOR = "branchleft-release[bot]"
RELEASE_FILES = frozenset(
    {"services/ring-controller/package.json", "services/ring-controller/CHANGELOG.md"}
)


def is_changeset(path: str) -> bool:
    return (
        path.startswith(CHANGESET_PREFIX)
        and path.endswith(".md")
        and PurePosixPath(path).name != "README.md"
    )


def ships(path: str) -> bool:
    """True when a changed file can change what the package or its bundle ships."""
    if not path.startswith(PACKAGE_PREFIX) or path.startswith(CHANGESET_PREFIX):
        return False
    name = PurePosixPath(path).name
    if path.endswith(".md") or name == "vitest.config.ts":
        return False
    if name.startswith("test_") or name.endswith(".test.ts"):
        return False
    if "/test/" in path:
        return False
    return True


def is_release_pull_request(
    head_ref: str | None,
    author: str | None,
    changes: list[tuple[str, str]],
) -> bool:
    """True only for the release pull request, judged by branch, author and diff.

    `changes` holds (status, path) with status A, M or D; renames are not detected.
    """
    if head_ref != RELEASE_HEAD or author != RELEASE_AUTHOR or not changes:
        return False
    consumed = [path for status, path in changes if status == "D" and is_changeset(path)]
    if not consumed:
        return False
    for status, path in changes:
        if status == "D" and is_changeset(path):
            continue
        if path in RELEASE_FILES and status == "M":
            continue
        if path in RELEASE_FILES and path.endswith("CHANGELOG.md") and status == "A":
            continue
        return False
    return True


def missing_changeset_message(
    changes: list[tuple[str, str]],
    head_ref: str | None = None,
    author: str | None = None,
) -> str | None:
    """Return the failure message, or None when the diff is acceptable."""
    if is_release_pull_request(head_ref, author, changes):
        return None
    changed = [path for _, path in changes]
    if not any(ships(path) for path in changed):
        return None
    if any(status == "A" and is_changeset(path) for status, path in changes):
        return None
    return (
        "ring-controller changed what ships with no changeset added. Add a file under "
        "services/ring-controller/.changeset/ (see its README.md), or an empty one for "
        "no release, and commit it in this PR."
    )


def _changes(base: str) -> list[tuple[str, str]]:
    out = subprocess.run(
        ["git", "diff", "--raw", "-z", "--no-renames", f"{base}...HEAD"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    tokens = out.split("\0")
    changes: list[tuple[str, str]] = []
    index = 0
    while index + 1 < len(tokens) and tokens[index]:
        status = tokens[index].split()[-1]
        changes.append((status, tokens[index + 1]))
        index += 2
    return changes


def self_test() -> int:
    """Prove the matcher still fails a bare change and passes each opt-in."""
    source = [("M", "services/ring-controller/src/x.ts")]
    failures: list[str] = []
    if missing_changeset_message(source) is None:
        failures.append("shipping change with no changeset passed")
    if missing_changeset_message(source + [("A", "services/ring-controller/.changeset/a.md")]) is not None:
        failures.append("shipping change with an added changeset failed")
    if missing_changeset_message([("M", "services/ring-controller/test/x.ts")]) is not None:
        failures.append("test-only change failed")
    if missing_changeset_message([("M", "docs/x.md")]) is not None:
        failures.append("non-package change failed")
    if missing_changeset_message([("M", "services/ring-controller/README.md")]) is not None:
        failures.append("markdown change failed")
    release = [("D", "services/ring-controller/.changeset/a.md"),
               ("M", "services/ring-controller/package.json"),
               ("A", "services/ring-controller/CHANGELOG.md")]
    if missing_changeset_message(release, RELEASE_HEAD, RELEASE_AUTHOR) is not None:
        failures.append("genuine release pull request was not exempted")
    if missing_changeset_message(release, "feature/x", RELEASE_AUTHOR) is None:
        failures.append("release-shaped diff on another branch was exempted")
    if missing_changeset_message(release, RELEASE_HEAD, "someone") is None:
        failures.append("release-shaped diff by another author was exempted")
    if missing_changeset_message(release + source, RELEASE_HEAD, RELEASE_AUTHOR) is None:
        failures.append("release pull request carrying a source change was exempted")
    if missing_changeset_message([("D", "services/ring-controller/.changeset/a.md")]) is not None:
        failures.append("a deleted changeset alone, shipping nothing, failed")
    for failure in failures:
        print(f"self-test: {failure}", file=sys.stderr)
    if failures:
        return 1
    print("ring-controller changeset gate self-test: ok")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--base", default="origin/main")
    parser.add_argument("--head-ref", default=None)
    parser.add_argument("--author", default=None)
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args(argv)
    if args.self_test:
        return self_test()
    message = missing_changeset_message(_changes(args.base), args.head_ref, args.author)
    if message is None:
        print("ring-controller changeset gate: ok")
        return 0
    print(f"::error::{message}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())

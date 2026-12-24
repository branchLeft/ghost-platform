#!/usr/bin/env python3
"""Fail a PR that changes a released npm package with no changeset (`pnpm changeset --empty` opts out).
Usage: changeset_gate.py [--base REF] [--head-ref NAME --author LOGIN]
       (REF defaults to origin/main; NAME and LOGIN are the PR's head branch and author)
       changeset_gate.py --self-test    (proves the matcher still matches)

A released package is a tracked package.json that is not private and carries a
publishConfig. Each released package keeps its own changeset directory beside it:
<dir>/.changeset/*.md, so a change under <dir>/ must add a file there.

The one exemption is changesets' own release pull request: head branch
`changeset-release/<name>`, authored by the branchleft-release App, whose diff only
bumps `version` in <dir>/package.json, writes <dir>/CHANGELOG.md and deletes
<dir>/.changeset/*.md. Anything else on that branch is gated like any other PR.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path, PurePosixPath

RELEASE_BRANCH_PREFIX = "changeset-release/"
# The login the release workflows open their pull requests as: the branchleft-release
# GitHub App. Not github-actions[bot] (a pull request opened with GITHUB_TOKEN starts
# no CI) and not branchleft-agent[bot] (the agents' App is not exempt).
RELEASE_AUTHOR = "branchleft-release[bot]"
VERSION_PATTERN = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?")


def released_package_dirs(root: Path) -> dict[str, str]:
    """Map each released package's directory (e.g. infra/tenant) to its name."""
    released: dict[str, str] = {}
    for manifest in sorted(root.rglob("package.json")):
        rel = manifest.relative_to(root)
        if "node_modules" in rel.parts or rel.parent == Path("."):
            continue
        data = json.loads(manifest.read_text(encoding="utf-8"))
        if data.get("private") is True or "publishConfig" not in data:
            continue
        released[rel.parent.as_posix()] = data["name"]
    return released


def _under(path: str, directory: str) -> bool:
    """True for a file inside directory, on whole path segments."""
    parts = PurePosixPath(path).parts
    dir_parts = PurePosixPath(directory).parts
    return len(parts) > len(dir_parts) and parts[: len(dir_parts)] == dir_parts


def changed_released_packages(
    changed_files: list[str], released: dict[str, str]
) -> dict[str, str]:
    """Return the released packages that a changed file falls under."""
    touched: dict[str, str] = {}
    for path in changed_files:
        for directory, name in released.items():
            # Whole path segments, so packages/tsconfig-extra is not packages/tsconfig.
            if _under(path, directory):
                touched[directory] = name
    return touched


def is_changeset(path: str, directory: str) -> bool:
    """A fragment directly in <directory>/.changeset/, README.md excluded."""
    if not _under(path, directory):
        return False
    parts = PurePosixPath(path).parts
    dir_parts = PurePosixPath(directory).parts
    rest = parts[len(dir_parts) :]
    return (
        len(rest) == 2
        and rest[0] == ".changeset"
        and rest[1].endswith(".md")
        and rest[1] != "README.md"
    )


def only_version_differs(before: str, after: str) -> bool:
    """True when two package.json texts differ in nothing but a plain semver `version`."""
    try:
        old, new = json.loads(before), json.loads(after)
    except ValueError:
        return False
    if not isinstance(old, dict) or not isinstance(new, dict):
        return False
    version = new.get("version")
    if not isinstance(version, str) or not VERSION_PATTERN.fullmatch(version):
        return False
    old.pop("version", None)
    new.pop("version", None)
    return old == new


def _release_change_allowed(
    status: str,
    path: str,
    released: dict[str, str],
    version_only: Callable[[str], bool],
) -> bool:
    for directory in released:
        if not _under(path, directory):
            continue
        rel = PurePosixPath(path).relative_to(directory).as_posix()
        if rel == "package.json":
            return status == "M" and version_only(path)
        if rel == "CHANGELOG.md":
            return status in ("A", "M")
        if is_changeset(path, directory):
            return status == "D"
    return False


def is_release_pull_request(
    head_ref: str | None,
    author: str | None,
    changes: list[tuple[str, str]],
    released: dict[str, str],
    version_only: Callable[[str], bool],
    symlinks: frozenset[str] = frozenset(),
) -> bool:
    """True only for changesets' release PR, judged by branch, author and diff.

    `changes` holds (status, path) with status A, M or D, renames not detected.
    `version_only(path)` says whether that package.json differs only in version.
    `symlinks` holds the changed paths whose new content is a symlink; any of
    them refuses the exemption, whatever the path is.
    """
    if head_ref is None or not head_ref.startswith(RELEASE_BRANCH_PREFIX):
        return False
    if author != RELEASE_AUTHOR or not changes:
        return False
    for status, path in changes:
        if path in symlinks:
            return False
        if not _release_change_allowed(status, path, released, version_only):
            return False
    return True


def missing_changeset_message(
    changed_files: list[str], added_files: list[str], released: dict[str, str]
) -> str | None:
    """Return the failure message, or None when the diff is acceptable."""
    touched = changed_released_packages(changed_files, released)
    missing = [
        directory
        for directory in touched
        if not any(is_changeset(path, directory) for path in added_files)
    ]
    if not missing:
        return None
    names = ", ".join(sorted(touched[directory] for directory in missing))
    dirs = ", ".join(sorted(missing))
    return (
        f"Changed released package(s) {names} with no changeset added under "
        f"{dirs}/.changeset/. Run `pnpm changeset` (or `pnpm changeset --empty` "
        "for no release) in that directory and commit the .changeset/*.md file "
        "in this PR."
    )


def _git_text(args: list[str], root: Path) -> str:
    return subprocess.run(
        ["git", *args], cwd=root, check=True, capture_output=True, text=True
    ).stdout


def _raw_changes(
    diff: str, root: Path
) -> tuple[list[tuple[str, str]], frozenset[str]]:
    """(status letter, path) per changed file, and the paths now holding a symlink.

    `--raw -z` gives the new file mode (120000 for a symlink) and NUL-terminated
    paths, so git never quotes a non-ASCII path. Renames are a delete and an add.
    """
    tokens = _git_text(["diff", "--raw", "-z", "--no-renames", diff], root).split("\0")
    changes: list[tuple[str, str]] = []
    symlinks: set[str] = set()
    index = 0
    while index + 1 < len(tokens) and tokens[index]:
        # Metadata is ":oldmode newmode oldsha newsha STATUS", then the path.
        fields = tokens[index].split()
        path = tokens[index + 1]
        changes.append((fields[-1], path))
        if fields[1] == "120000":
            symlinks.add(path)
        index += 2
    return changes, frozenset(symlinks)


def self_test() -> int:
    """Prove the matcher still fails a bare release and passes the two opt-ins."""
    released = {"infra/tenant": "@branchleft/ghost-platform-tenant"}
    failures = []
    if missing_changeset_message(["infra/tenant/naming.ts"], [], released) is None:
        failures.append("released change with no changeset passed")
    if missing_changeset_message(
        ["infra/tenant/naming.ts", "infra/tenant/.changeset/c.md"],
        ["infra/tenant/.changeset/c.md"],
        released,
    ) is not None:
        failures.append("released change with an added changeset failed")
    if missing_changeset_message(["docs/x.md"], [], released) is not None:
        failures.append("non-package change failed")
    if missing_changeset_message(["infra/tenant-extra/x.ts"], [], released) is not None:
        failures.append("sibling directory matched a package")
    release_diff = [
        ("M", "infra/tenant/package.json"),
        ("A", "infra/tenant/CHANGELOG.md"),
        ("D", "infra/tenant/.changeset/c.md"),
    ]

    def bump(_: str) -> bool:
        return True

    if is_release_pull_request(
        "feature/x", RELEASE_AUTHOR, release_diff, released, bump
    ):
        failures.append("non-release branch was exempted")
    if is_release_pull_request(
        "changeset-release/tenant", "someone", release_diff, released, bump
    ):
        failures.append("non-release author was exempted")
    if is_release_pull_request(
        "changeset-release/tenant", "branchleft-agent[bot]", release_diff, released, bump
    ):
        failures.append("the agents' App identity was exempted")
    if not is_release_pull_request(
        "changeset-release/tenant", RELEASE_AUTHOR, release_diff, released, bump
    ):
        failures.append("genuine release pull request was not exempted")
    for failure in failures:
        print(f"self-test: {failure}", file=sys.stderr)
    if failures:
        return 1
    print("changeset gate self-test: ok")
    return 0


def main(argv: list[str] | None = None, root: Path | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--base", default="origin/main")
    parser.add_argument("--head-ref", default=None, help="the PR's head branch name")
    parser.add_argument("--author", default=None, help="the PR author's login")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args(argv)
    if args.self_test:
        return self_test()
    repo = root if root is not None else Path(__file__).resolve().parent.parent
    diff = f"{args.base}...HEAD"
    changes, symlinks = _raw_changes(diff, repo)
    changed = [path for _, path in changes]
    # Added only: editing a changeset that already exists opts nothing out.
    added = [path for status, path in changes if status == "A"]
    merge_base = _git_text(["merge-base", args.base, "HEAD"], repo).strip()
    released = released_package_dirs(repo)

    def version_only(path: str) -> bool:
        before = _git_text(["show", f"{merge_base}:{path}"], repo)
        return only_version_differs(before, _git_text(["show", f"HEAD:{path}"], repo))

    if is_release_pull_request(
        args.head_ref, args.author, changes, released, version_only, symlinks
    ):
        print("changeset gate: ok (release pull request)")
        return 0
    message = missing_changeset_message(changed, added, released)
    if message is None:
        print("changeset gate: ok")
        return 0
    print(f"::error::{message}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())

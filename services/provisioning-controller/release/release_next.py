#!/usr/bin/env python3
"""Work out the next release from the latest `provisioning-controller-v*` tag and the pending fragments.

Usage: release_next.py [--version | --notes | --apply]
Prints a summary by default; --version prints only the next tag's version (nothing when
no release is pending), --notes prints its changelog entry, --apply writes that entry to
CHANGELOG.md and deletes the consumed fragments. The version is `vX.Y.Z`; the tag is
`provisioning-controller-vX.Y.Z`.
"""

from __future__ import annotations

import argparse
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

from release_fragments import (
    BUMPS,
    FRAGMENT_DIR,
    TAG_PREFIX,
    Fragment,
    is_fragment_path,
    parse_fragment,
    parse_version,
)

CHANGELOG = "CHANGELOG.md"
_SECTIONS = ("major", "minor", "patch")


@dataclass(frozen=True)
class Release:
    version: str
    bump: str
    fragments: tuple[Fragment, ...]


def latest_version(tags: list[str]) -> str | None:
    """The newest `vX.Y.Z` among the tags, as `vX.Y.Z`; None when none names a version."""
    found = [(parsed, tag) for tag in tags if (parsed := parse_version(tag)) is not None]
    if not found:
        return None
    _, tag = max(found)
    return tag[len(TAG_PREFIX) :]


def next_version(latest: str | None, bump: str) -> str:
    """The version one bump above `latest` (`vX.Y.Z`), or v0.0.0 plus the bump when none."""
    parsed = parse_version(TAG_PREFIX + latest) if latest else None
    major, minor, patch = parsed if parsed else (0, 0, 0)
    if bump == "major":
        return f"v{major + 1}.0.0"
    if bump == "minor":
        return f"v{major}.{minor + 1}.0"
    return f"v{major}.{minor}.{patch + 1}"


def plan(tags: list[str], fragments: list[Fragment]) -> Release | None:
    """The pending release, or None when every fragment is `bump: none` or none exist."""
    highest = max((BUMPS.index(f.bump) for f in fragments), default=0)
    if highest == 0:
        return None
    bump = BUMPS[highest]
    ordered = tuple(sorted(fragments, key=lambda f: f.path))
    return Release(next_version(latest_version(tags), bump), bump, ordered)


def changelog_entry(release: Release) -> str:
    lines = [f"## {release.version}", ""]
    for section in _SECTIONS:
        items = [f for f in release.fragments if f.bump == section]
        if not items:
            continue
        lines += [f"### {section.capitalize()}", ""]
        for item in items:
            first, *rest = item.summary.splitlines()
            lines.append(f"- {first}")
            lines += [f"  {line}" if line else "" for line in rest]
        lines.append("")
    return "\n".join(lines)


def read_fragments(root: Path) -> list[Fragment]:
    found: list[Fragment] = []
    for path in sorted((root / FRAGMENT_DIR).glob("*.md")):
        relative = path.relative_to(root).as_posix()
        if is_fragment_path(relative):
            found.append(parse_fragment(relative, path.read_text(encoding="utf-8")))
    return found


def apply(root: Path, release: Release) -> None:
    """Prepend the entry to the changelog, then delete every pending fragment."""
    target = root / CHANGELOG
    existing = target.read_text(encoding="utf-8") if target.exists() else ""
    title, _, body = existing.partition("\n")
    if not title.startswith("# "):
        title, body = "# Changelog", existing
    entry = changelog_entry(release)
    text = f"{title}\n\n{entry}\n{body.lstrip(chr(10))}"
    target.write_text(text.rstrip("\n") + "\n", encoding="utf-8")
    for path in (root / FRAGMENT_DIR).glob("*.md"):
        if is_fragment_path(path.relative_to(root).as_posix()):
            path.unlink()


def git_tags(root: Path) -> list[str]:
    out = subprocess.run(
        ["git", "tag", "--list", f"{TAG_PREFIX}v*"],
        cwd=root,
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    return out.split()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--version", action="store_true")
    mode.add_argument("--notes", action="store_true")
    mode.add_argument("--apply", action="store_true")
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parent.parent)
    args = parser.parse_args(argv)
    release = plan(git_tags(args.root), read_fragments(args.root))
    if release is None:
        print("release_next: no release pending", file=sys.stderr)
        return 0
    if args.version:
        print(release.version)
    elif args.notes:
        print(changelog_entry(release))
    elif args.apply:
        apply(args.root, release)
        print(release.version)
    else:
        count = len(release.fragments)
        print(f"next {release.version} ({release.bump}, {count} fragment(s))")
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""Release fragments: the `.release/` format, which paths ship, the bump order, the tag.

A fragment is `.release/<slug>.md`: a front matter holding one `bump:` line (major,
minor, patch or none), then a summary. `.release/README.md` states the rules. Paths
here are relative to this package (services/provisioning-controller), not the repository.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import PurePosixPath

FRAGMENT_DIR = ".release"
TAG_PREFIX = "provisioning-controller-"
# Ordered lowest to highest; the release takes the highest bump pending.
BUMPS = ("none", "patch", "minor", "major")
_BUMP_LINE = re.compile(r"^bump: (none|patch|minor|major)$")
_VERSION = re.compile(r"^v(\d+)\.(\d+)\.(\d+)$")
# Directories whose files never go into the bundle: the fragments, the in-memory mock,
# the contract check and the sabotage proof.
_NOT_SHIPPED_DIRS = frozenset({FRAGMENT_DIR, "mock", "contract", "sabotage"})


class FragmentError(ValueError):
    """A fragment that does not follow the format."""


@dataclass(frozen=True)
class Fragment:
    path: str
    bump: str
    summary: str


def is_fragment_path(path: str) -> bool:
    """A `.release/*.md` file directly under the directory, other than its README."""
    pure = PurePosixPath(path)
    return (
        str(pure.parent) == FRAGMENT_DIR
        and pure.suffix == ".md"
        and pure.name != "README.md"
    )


def parse_fragment(path: str, text: str) -> Fragment:
    lines = text.splitlines()
    if not lines or lines[0] != "---" or "---" not in lines[1:]:
        raise FragmentError(f"{path}: must start with a `---` front matter block")
    end = lines.index("---", 1)
    header = lines[1:end]
    match = _BUMP_LINE.match(header[0]) if len(header) == 1 else None
    if match is None:
        raise FragmentError(
            f"{path}: the front matter must be exactly one line, `bump: major`, "
            "`bump: minor`, `bump: patch` or `bump: none`"
        )
    summary = "\n".join(line.strip() for line in lines[end + 1 :]).strip()
    if not summary:
        raise FragmentError(f"{path}: needs a summary after the front matter")
    return Fragment(path=path, bump=match.group(1), summary=summary)


def is_shipped_path(path: str) -> bool:
    """Whether a change to this package path can change the bundle that ships.

    Not shipped: the fragments and the README, all other Markdown, the mock, the
    contract check, the sabotage proof, the release tooling itself (`release/release_*`
    and `release/test_*`), and test files. Everything else under the package is shipped:
    the source, the generated client, the OpenAPI file, the manifests, the launcher and
    the packer.
    """
    parts = PurePosixPath(path).parts
    if not parts or parts[0] in _NOT_SHIPPED_DIRS:
        return False
    name = parts[-1]
    if name.endswith(".md") or name.startswith("test_") or ".test." in name:
        return False
    if parts[:1] == ("release",) and name.startswith(("release_", "test_")):
        return False
    return True


def parse_version(tag: str) -> tuple[int, int, int] | None:
    """The version a `provisioning-controller-vX.Y.Z` tag names, or None for any other tag."""
    if not tag.startswith(TAG_PREFIX):
        return None
    match = _VERSION.match(tag[len(TAG_PREFIX) :])
    if match is None:
        return None
    major, minor, patch = (int(group) for group in match.groups())
    return major, minor, patch

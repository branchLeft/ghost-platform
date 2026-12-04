#!/usr/bin/env python3
"""Decide whether the repo-tooling format and lint job has input for one diff.

Reads the output of ``git diff --no-renames --name-status -z BASE...HEAD`` on
stdin and prints ``skip`` or ``run``. The job skips only when every changed path
is one that ``format:check`` and ``lint:check`` never read: Prettier ignores
markdown (``*.md`` in ``.prettierignore``) and has no parser for the image,
text and SVG files named below, and ESLint reads only ``.ts`` files.

Fails closed: an empty diff, any status other than added or modified (so a
deletion, a rename's old side, or a type change), a path that does not match
the allow-list, a path with a non-ASCII byte, a record that does not parse, and
bytes that are not UTF-8 all print ``run``.

Usage: ci_format_lint_scope.py < changes.z
"""

from __future__ import annotations

import re
import sys
from typing import Final

# Paths the format and lint steps never read. A path outside this list, whatever
# its extension, runs the job.
ALLOW_LIST: Final[tuple[str, ...]] = (
    r"(.+/)?[^/]+\.(md|png|jpe?g|gif|svg|txt)",
    r"(.+/)?LICENSE",
)

SKIPPABLE_STATUSES: Final[frozenset[str]] = frozenset({"A", "M"})

Record = tuple[str, str]


def parse(data: bytes) -> list[Record] | None:
    """Split NUL-separated ``STATUS PATH`` records; None when they do not parse."""
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return None
    fields = text.split("\0")
    if fields and fields[-1] == "":
        fields.pop()
    if len(fields) % 2 != 0:
        return None
    return [(fields[i], fields[i + 1]) for i in range(0, len(fields), 2)]


def decide(records: list[Record] | None) -> str:
    """``skip`` only when every record is an added or modified ASCII path on the allow-list."""
    if not records:
        return "run"
    patterns = [re.compile(pattern) for pattern in ALLOW_LIST]
    for status, path in records:
        if status not in SKIPPABLE_STATUSES:
            return "run"
        if not path or not path.isascii():
            return "run"
        if not any(pattern.fullmatch(path) for pattern in patterns):
            return "run"
    return "skip"


def main(argv: list[str]) -> int:
    if len(argv) != 1:
        sys.stderr.write("usage: ci_format_lint_scope.py < changes.z\n")
        return 2
    print(decide(parse(sys.stdin.buffer.read())))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

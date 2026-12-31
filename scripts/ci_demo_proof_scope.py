#!/usr/bin/env python3
"""Decide whether the demo-host proofs in repo tooling CI have input for one diff.

Reads the output of ``git diff --no-renames --name-status -z BASE...HEAD`` on
stdin and prints ``skip`` or ``run``. The proofs skip only when every changed path
is under a tree that nothing in demo-host/provision reads.

Fails open: an empty diff, a path under any other tree (including every unknown
one and every root file), a status other than added or modified, a path with a
non-ASCII byte, a record that does not parse, and bytes that are not UTF-8 all
print ``run``. A push to main is diffed like any other event, so a skip there
needs the same proof.

Usage: ci_demo_proof_scope.py < changes.z
"""

from __future__ import annotations

import sys
from typing import Final

# Trees the demo-host proofs never read. Proven by running every one of them on a
# checkout with these directories removed. Add a tree only with the same proof.
UNREAD_TREES: Final[tuple[str, ...]] = (
    "portal/apps/",
    "portal/data/",
    "services/identity/",
    "services/provisioning-controller/",
    "services/request-guard/",
    "services/ring-controller/",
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
    """``skip`` only when every record is an added or modified ASCII path in an unread tree."""
    if not records:
        return "run"
    for status, path in records:
        if status not in SKIPPABLE_STATUSES or not path.isascii():
            return "run"
        if not path.startswith(UNREAD_TREES) or ".." in path.split("/"):
            return "run"
    return "skip"


def main(argv: list[str]) -> int:
    if len(argv) != 1:
        sys.stderr.write("usage: ci_demo_proof_scope.py < changes.z\n")
        return 2
    print(decide(parse(sys.stdin.buffer.read())))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

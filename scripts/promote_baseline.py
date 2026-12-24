"""Decide the from-version the promotion trigger classifies from.

The baseline is the last release the trigger promoted: the newest successful
run of Promote candidate on main that the trigger itself dispatched. The
trigger sets ``origin=promote-candidate-trigger`` and run-name puts that origin
in the title, so a hand dispatch (origin ``by-hand``) never counts. A promotion
that concluded success (promoted, held or refused) is a baseline; one that
errored concludes failure and is not, so its candidate is tried again.

Only when no such titled run exists (before the first titled promotion) does the
baseline fall back to SEED_FROM_VERSION, a fixed starting point. A read error (a
malformed pin, an unreadable run list) fails closed rather than guess a baseline.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Sequence

PIN_RE = re.compile(
    r"^ARG GHOST_BASE=ghost:([0-9]+\.[0-9]+\.[0-9]+)-alpine@sha256:[0-9a-f]{64}$"
)
TITLE_RE = re.compile(
    r"^Promote candidate (v[0-9]+\.[0-9]+\.[0-9]+) \[promote-candidate-trigger\]$"
)
TRIGGER_ORIGIN = "promote-candidate-trigger"
# Used only when no titled promotion run exists. It is the newest release that
# reached a decision (held) before runs carried the release in their title.
SEED_FROM_VERSION = "v6.85.0"


class RecordUnreadable(Exception):
    """The release record cannot be read, so no baseline can be trusted."""


@dataclass(frozen=True)
class Decision:
    changed: bool
    from_version: str
    to_version: str
    reason: str


def version_of_pin(pin_line: str) -> str:
    """The Ghost release tag (vX.Y.Z) a Dockerfile GHOST_BASE line pins."""
    match = PIN_RE.match(pin_line.strip())
    if match is None:
        raise RecordUnreadable(
            f"the Dockerfile's GHOST_BASE pin is not ghost:<x.y.z>-alpine@sha256:<64 hex> (got: {pin_line!r})"
        )
    return "v" + match.group(1)


def last_promoted(runs: Sequence[dict[str, Any]]) -> str | None:
    """The release named by the newest qualifying Promote candidate run, or None.

    ``runs`` are Promote candidate runs, newest first, each with ``conclusion``,
    ``headBranch`` and ``displayTitle``. A run qualifies when it concluded success
    on main and its title carries the trigger's origin. Anything else (a hand
    dispatch, an untitled run from before the title, a run on another branch) is
    skipped, so it never sets the baseline.
    """
    for run in runs:
        if run.get("conclusion") != "success" or run.get("headBranch") != "main":
            continue
        match = TITLE_RE.match(str(run.get("displayTitle", "")))
        if match is None:
            continue
        return match.group(1)
    return None


def decide(head_version: str, promoted: str) -> Decision:
    """Whether a candidate for head starts, and from which promoted release."""
    if promoted == head_version:
        return Decision(False, promoted, head_version, f"{head_version} is already the last promoted release: nothing to start")
    return Decision(True, promoted, head_version, f"the last promoted release is {promoted}; the candidate is {head_version}")


def resolve(head_pin: str, runs: Sequence[dict[str, Any]]) -> Decision:
    """The decision for head. The newest titled promotion is the baseline; the seed only when none exists."""
    head_version = version_of_pin(head_pin)
    promoted = last_promoted(runs)
    if promoted is None:
        promoted = SEED_FROM_VERSION
    return decide(head_version, promoted)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pin-line", required=True, help="the Dockerfile's GHOST_BASE line at head")
    parser.add_argument("--runs-json", required=True, type=Path, help="gh run list JSON of Promote candidate runs (conclusion, headBranch, displayTitle)")
    parser.add_argument("--output", type=Path, help="GITHUB_OUTPUT file to write changed, from_version, to_version to")
    args = parser.parse_args(argv)
    try:
        runs = json.loads(args.runs_json.read_text(encoding="utf-8"))
        if not isinstance(runs, list):
            raise RecordUnreadable("the run list is not a JSON array")
        decision = resolve(args.pin_line, runs)
    except (RecordUnreadable, ValueError, OSError) as error:
        print(f"::error::{error}")
        return 1
    print(decision.reason)
    lines = [
        f"changed={'true' if decision.changed else 'false'}",
        f"from_version={decision.from_version}",
        f"to_version={decision.to_version}",
    ]
    if args.output is not None:
        with args.output.open("a", encoding="utf-8") as out:
            out.write("\n".join(lines) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())

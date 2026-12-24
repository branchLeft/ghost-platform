"""Decide the from-version the promotion trigger classifies from.

The from-version is the last release that was actually promoted: a successful
run of Promote candidate on main, which only runs for an accepted fast-path
promotion and writes the record. A promotion that failed or was refused leaves
no such run, so it is never a baseline and its candidate can be tried again.

A run whose title does not name a release means the record cannot be read; the
trigger then fails closed rather than guess a baseline.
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
TITLE_RE = re.compile(r"^Promote candidate (v[0-9]+\.[0-9]+\.[0-9]+)$")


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
    """The release named by the newest successful Promote candidate run, or None.

    ``runs`` are Promote candidate runs on main, newest first, each with its
    ``conclusion`` and ``displayTitle``. Only a run that concluded success wrote
    a record. If the newest such run's title does not name a release, the
    record is unreadable and this raises.
    """
    for run in runs:
        if run.get("conclusion") != "success":
            continue
        title = str(run.get("displayTitle", ""))
        match = TITLE_RE.match(title)
        if match is None:
            raise RecordUnreadable(
                f"the newest successful Promote candidate run has no release in its title (got: {title!r})"
            )
        return match.group(1)
    return None


def decide(head_version: str, promoted: str | None) -> Decision | None:
    """Whether a candidate for head starts, and from which promoted release.

    Returns None when nothing is promoted yet: there is no baseline to classify
    from, so nothing is dispatched.
    """
    if promoted is None:
        return None
    if promoted == head_version:
        return Decision(False, promoted, head_version, f"{head_version} is already the last promoted release: nothing to start")
    return Decision(True, promoted, head_version, f"the last promoted release is {promoted}; the candidate is {head_version}")


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pin-line", required=True, help="the Dockerfile's GHOST_BASE line at head")
    parser.add_argument("--runs-json", required=True, type=Path, help="gh run list JSON of successful Promote candidate runs")
    parser.add_argument("--output", type=Path, help="GITHUB_OUTPUT file to write changed, from_version, to_version to")
    args = parser.parse_args(argv)
    try:
        head_version = version_of_pin(args.pin_line)
        runs = json.loads(args.runs_json.read_text(encoding="utf-8"))
        if not isinstance(runs, list):
            raise RecordUnreadable("the run list is not a JSON array")
        decision = decide(head_version, last_promoted(runs))
    except (RecordUnreadable, ValueError, OSError) as error:
        print(f"::error::{error}")
        return 1
    if decision is None:
        print("No release has been promoted on record: nothing is dispatched.")
        lines = ["changed=false"]
    else:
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

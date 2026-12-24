"""Decide the from-version the promotion trigger classifies from.

The baseline is the last release the trigger promoted: the newest successful
run of Promote candidate on main that the trigger itself dispatched. The
trigger sets ``origin=promote-candidate-trigger`` and run-name puts that origin
in the title, so a hand dispatch (origin ``by-hand``) never counts. A promotion
that concluded success (promoted, held or refused) is a baseline; one that
errored concludes failure and is not, so its candidate is tried again.

Only when no such titled run exists (before the first titled promotion) does the
baseline fall back to the Ghost pin at the last successful trigger run, as the
trigger did before. A read error (a malformed pin, an unreadable run list, a
failed git read) fails closed rather than guess a baseline.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Sequence

PIN_RE = re.compile(
    r"^ARG GHOST_BASE=ghost:([0-9]+\.[0-9]+\.[0-9]+)-alpine@sha256:[0-9a-f]{64}$"
)
TITLE_RE = re.compile(
    r"^Promote candidate (v[0-9]+\.[0-9]+\.[0-9]+) \[promote-candidate-trigger\]$"
)
TRIGGER_ORIGIN = "promote-candidate-trigger"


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


def decide_from_pin(head_pin: str, last_pin: str) -> Decision:
    """The pre-title baseline: the pin at the last successful trigger run."""
    to_version = version_of_pin(head_pin)
    from_version = version_of_pin(last_pin)
    if head_pin.strip() == last_pin.strip():
        return Decision(False, from_version, to_version, f"the Ghost pin is unchanged since the last trigger run ({from_version}): nothing to start")
    return Decision(True, from_version, to_version, f"the Ghost pin changed from {from_version} to {to_version} since the last trigger run")


def resolve(
    head_pin: str,
    runs: Sequence[dict[str, Any]],
    last_trigger_sha: str,
    pin_at: Callable[[str], str],
) -> Decision | None:
    """The decision for head. Titled promotion records first; the pin fallback only when none exists."""
    head_version = version_of_pin(head_pin)
    promoted = last_promoted(runs)
    if promoted is not None:
        return decide(head_version, promoted)
    if not last_trigger_sha:
        return None
    return decide_from_pin(head_pin, pin_at(last_trigger_sha))


def pin_at_commit(repo_dir: Path, sha: str) -> str:
    """The GHOST_BASE line the Dockerfile has at a commit. A failed read raises."""
    try:
        text = subprocess.run(
            ["git", "-C", str(repo_dir), "show", f"{sha}:Dockerfile"],
            check=True, capture_output=True, text=True,
        ).stdout
    except (subprocess.CalledProcessError, OSError) as error:
        raise RecordUnreadable(f"the Dockerfile at {sha} cannot be read: {error}") from error
    for line in text.splitlines():
        if line.startswith("ARG GHOST_BASE=ghost:"):
            return line
    raise RecordUnreadable(f"the Dockerfile at {sha} has no GHOST_BASE pin")


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pin-line", required=True, help="the Dockerfile's GHOST_BASE line at head")
    parser.add_argument("--runs-json", required=True, type=Path, help="gh run list JSON of Promote candidate runs (conclusion, headBranch, displayTitle)")
    parser.add_argument("--trigger-sha", default="", help="headSha of the last successful trigger run, empty if none")
    parser.add_argument("--repo-dir", type=Path, default=Path("."), help="a checkout with the history of --trigger-sha")
    parser.add_argument("--output", type=Path, help="GITHUB_OUTPUT file to write changed, from_version, to_version to")
    args = parser.parse_args(argv)
    try:
        runs = json.loads(args.runs_json.read_text(encoding="utf-8"))
        if not isinstance(runs, list):
            raise RecordUnreadable("the run list is not a JSON array")
        decision = resolve(
            args.pin_line,
            runs,
            args.trigger_sha,
            lambda sha: pin_at_commit(args.repo_dir, sha),
        )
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

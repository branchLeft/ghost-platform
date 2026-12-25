"""Write the held-release gauge that the monitoring stack reads.

A promotion predicate with route "consent" is a held candidate: the release
check refused it and the old version keeps serving. This writes one Prometheus
textfile for that verdict. A predicate with route "fast-path" writes the same
file with no series, so the gauge clears when the candidate is released.

The file is pulled from the state branch by the monitoring scrape, the same way
release-watcher.prom is. Standard library only, typed for mypy.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

HELD_METRIC = "ghost_platform_release_held_info"
TIMESTAMP_METRIC = "ghost_platform_release_held_timestamp_seconds"
VERSION_RE = r"^v[0-9]+\.[0-9]+\.[0-9]+$"


class PredicateError(ValueError):
    """The predicate is not one this script can turn into a gauge."""


@dataclass(frozen=True)
class Refusal:
    source: str
    reason: str


@dataclass(frozen=True)
class Hold:
    version: str
    from_version: str
    refusals: tuple[Refusal, ...]


def escape_label(value: str) -> str:
    """Escape a label value as the Prometheus text format requires."""
    return value.replace("\\", "\\\\").replace("\n", "\\n").replace('"', '\\"')


def read_hold(predicate: dict[str, Any]) -> Hold | None:
    """Return the hold a predicate names, or None for a fast-path release."""
    route = predicate.get("route")
    if route == "fast-path":
        return None
    if route != "consent":
        raise PredicateError(f"route is {route!r}; expected 'fast-path' or 'consent'")
    version = predicate.get("version")
    from_version = predicate.get("fromVersion")
    if not isinstance(version, str) or not isinstance(from_version, str):
        raise PredicateError("version and fromVersion must be strings")
    if not _is_release_tag(version) or not _is_release_tag(from_version):
        raise PredicateError("version and fromVersion must be plain release tags")
    raw = predicate.get("refusals")
    if not isinstance(raw, list) or not raw:
        raise PredicateError("a consent predicate must name at least one refusal")
    refusals: list[Refusal] = []
    for row in raw:
        if not isinstance(row, dict):
            raise PredicateError("each refusal must be an object")
        source = row.get("source")
        reason = row.get("reason")
        if not isinstance(source, str) or not isinstance(reason, str):
            raise PredicateError("each refusal needs a string source and reason")
        refusals.append(Refusal(source=source, reason=reason))
    return Hold(version=version, from_version=from_version, refusals=tuple(refusals))


def read_first_held(path: Path, version: str) -> int | None:
    """Return when this version was first recorded held, from the file the last run wrote.

    A nightly rerun of the same held version must keep the first time, so the
    alert that pages for the first 45 minutes fires once, not on every rerun.
    Returns None when the file is missing or names no timestamp for the version.
    """
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return None
    pattern = re.compile(rf'^{re.escape(TIMESTAMP_METRIC)}\{{version="{re.escape(version)}"\}} (\d+)$', re.M)
    match = pattern.search(text)
    return int(match.group(1)) if match else None


def predicate_version(predicate: dict[str, Any]) -> str:
    """Return the release tag a predicate is about, refusing anything that is not one."""
    version = predicate.get("version")
    if not isinstance(version, str) or not _is_release_tag(version):
        raise PredicateError("version must be a plain release tag")
    return version


def standing_hold(text: str) -> tuple[str, int] | None:
    """Return (version, first-held time) of the hold a gauge file records, or None."""
    match = re.search(rf'^{re.escape(TIMESTAMP_METRIC)}\{{version="([^"]+)"\}} (\d+)$', text, re.M)
    if match is None:
        return None
    return match.group(1), int(match.group(2))


def promotes(held: str, promoted: str) -> bool:
    """True when a promotion of `promoted` clears a hold on `held`: the same version or a newer one."""
    return _version_key(promoted) >= _version_key(held)


def _version_key(tag: str) -> tuple[int, ...]:
    return tuple(int(part) for part in tag[1:].split("."))


def _read_text(path: Path | None) -> str | None:
    if path is None:
        return None
    try:
        return path.read_text(encoding="utf-8")
    except OSError:
        return None


def _is_release_tag(value: str) -> bool:
    return re.match(VERSION_RE, value) is not None


def render(hold: Hold | None, now: int, first_held: int | None = None) -> str:
    """Render the textfile. No series at all when nothing is held.

    The timestamp is first_held when the previous run already recorded this
    version as held, otherwise now.
    """
    lines = [
        f"# HELP {HELD_METRIC} A Ghost release the release check refused; 1 while it is held.",
        f"# TYPE {HELD_METRIC} gauge",
    ]
    timestamp_lines = [
        f"# HELP {TIMESTAMP_METRIC} When the held release was last recorded.",
        f"# TYPE {TIMESTAMP_METRIC} gauge",
    ]
    if hold is not None:
        for refusal in hold.refusals:
            labels = ",".join(
                [
                    f'version="{escape_label(hold.version)}"',
                    f'from_version="{escape_label(hold.from_version)}"',
                    f'source="{escape_label(refusal.source)}"',
                    f'reason="{escape_label(refusal.reason)}"',
                ]
            )
            lines.append(f"{HELD_METRIC}{{{labels}}} 1")
        held_since = first_held if first_held is not None else now
        timestamp_lines.append(f'{TIMESTAMP_METRIC}{{version="{escape_label(hold.version)}"}} {held_since}')
    return "\n".join(lines + timestamp_lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--predicate", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--now", type=int, default=None, help="Unix time; defaults to the clock.")
    parser.add_argument(
        "--previous",
        type=Path,
        default=None,
        help="The gauge the state branch holds now; keeps the first-held time of a rerun.",
    )
    args = parser.parse_args(argv)
    try:
        predicate = json.loads(args.predicate.read_text(encoding="utf-8"))
        if not isinstance(predicate, dict):
            raise PredicateError("the predicate must be a JSON object")
        hold = read_hold(predicate)
    except (OSError, json.JSONDecodeError, PredicateError) as error:
        print(f"::error::cannot read the promotion predicate: {error}", file=sys.stderr)
        return 1
    now = args.now if args.now is not None else int(time.time())
    if hold is None:
        # A fast-path predicate clears the gauge only when it promotes the held version, or a newer one.
        # Any other run leaves the standing hold exactly as it is, first-held time included.
        standing_text = _read_text(args.previous)
        standing = standing_hold(standing_text) if standing_text is not None else None
        try:
            promoted = predicate_version(predicate)
        except PredicateError as error:
            print(f"::error::cannot read the promotion predicate: {error}", file=sys.stderr)
            return 1
        if standing is not None and not promotes(standing[0], promoted):
            args.out.write_text(standing_text or "", encoding="utf-8")
            print(f"HOLD kept {standing[0]} (promotion of {promoted} does not clear it)")
            return 0
    first_held = None
    if hold is not None and args.previous is not None:
        first_held = read_first_held(args.previous, hold.version)
    args.out.write_text(render(hold, now, first_held), encoding="utf-8")
    state = "held" if hold is not None else "clear"
    print(f"HOLD {state} {hold.version if hold else '-'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

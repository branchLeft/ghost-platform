#!/usr/bin/env python3
"""Derive the Ghost pins the image mirror and the rollback proof use, from the Dockerfile.

The release watcher rewrites the single `ARG GHOST_BASE=ghost:<tag>@sha256:<digest>`
line in the tenant Dockerfile. This module reads the current pin and the pin it
replaced (from the Dockerfile's git history), so the mirror copies both sides and the
rollback proof runs the newest pair, with no list edited by hand.

Usage:
    ghost_pins.py matrix --dockerfile PATH --matrix PATH   # {"cases": [...]} on stdout
    ghost_pins.py show --dockerfile PATH                   # the current and previous pins
    ghost_pins.py sync-matrix --dockerfile PATH --matrix PATH [--check]
        # writes the matrix's pinned fields from the Dockerfile's current pin; --check exits 1
        # when the file differs from that derivation (a hand edit of a pin)
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Sequence

PIN_LINE = re.compile(r"^ARG GHOST_BASE=(ghost:([0-9.]+)-alpine@(sha256:[0-9a-f]{64}))$", re.MULTILINE)
HISTORY_LIMIT = 500


class PinError(Exception):
    pass


@dataclass(frozen=True)
class Pin:
    ref: str  # ghost:6.85.1-alpine@sha256:...
    tag: str  # 6.85.1-alpine
    digest: str  # sha256:...


def parse_pin(text: str) -> Pin | None:
    found = PIN_LINE.findall(text)
    if not found:
        return None
    if len(found) > 1:
        raise PinError("the Dockerfile has more than one ARG GHOST_BASE line")
    ref, version, digest = found[0]
    return Pin(ref=ref, tag=f"{version}-alpine", digest=digest)


def git(repo: Path, *args: str) -> str:
    done = subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True, check=False)
    if done.returncode != 0:
        raise PinError(f"git {' '.join(args)} failed: {done.stderr.strip()}")
    return done.stdout


def current_pin(dockerfile: Path) -> Pin:
    pin = parse_pin(dockerfile.read_text())
    if pin is None:
        raise PinError(f"{dockerfile} has no ARG GHOST_BASE line")
    return pin


def previous_pin(dockerfile: Path, current: Pin) -> Pin | None:
    """The newest pin in the Dockerfile's history that is not the current one."""
    repo = dockerfile.resolve().parent
    name = dockerfile.name
    shas = git(repo, "log", f"--max-count={HISTORY_LIMIT}", "--format=%H", "--", name).split()
    for sha in shas:
        done = subprocess.run(
            ["git", "-C", str(repo), "show", f"{sha}:./{name}"], capture_output=True, text=True, check=False
        )
        if done.returncode != 0:
            continue
        pin = parse_pin(done.stdout)
        if pin is not None and pin.ref != current.ref:
            return pin
    return None


def newest_pair(dockerfile: Path) -> tuple[Pin, Pin] | None:
    """(previous released pin, current pin), or None when the pin never changed."""
    cur = current_pin(dockerfile)
    prev = previous_pin(dockerfile, cur)
    return None if prev is None else (prev, cur)


def pairs_to_mirror(dockerfile: Path) -> list[Pin]:
    pair = newest_pair(dockerfile)
    if pair is None:
        return [current_pin(dockerfile)]
    return list(pair)


def derived_mirror_entries(pins: Sequence[Pin], images: list[dict]) -> list[dict]:
    """Mirror-list entries for pins the list does not already name by digest.

    Licence and source come from the list's own ghost entry, so nothing here
    restates a licence.
    """
    template = next((e for e in images if e.get("name") == "ghost"), None)
    if template is None:
        raise PinError("the mirror list has no ghost entry to take the licence from")
    known = {e["digest"] for e in images}
    entries: list[dict] = []
    for pin in pins:
        if pin.digest in known:
            continue
        known.add(pin.digest)
        entries.append(
            {
                "name": "ghost",
                "source": template["source"],
                "digest": pin.digest,
                "upstreamTags": [pin.tag],
                "licence": template["licence"],
                "redistribution": template["redistribution"],
                "licenceSource": template["licenceSource"],
            }
        )
    return entries


def matrix_cases(matrix: Path, dockerfile: Path) -> dict:
    # The pinned fields follow the Dockerfile at the time the plan runs, so a bump PR that changes
    # only its FROM line needs no matrix edit.
    cases = pinned_matrix(json.loads(matrix.read_text())["cases"], current_pin(dockerfile))
    pair = newest_pair(dockerfile)
    if pair is not None:
        prev, cur = pair
        cases = [
            *cases,
            {
                "case": f"derived-{prev.tag}-to-{cur.tag}",
                "old": prev.ref,
                "new": cur.ref,
                "expect": "0",
                "outcome": "accepted|warned",
            },
        ]
    return {"cases": cases}


# The matrix cases whose image fields are the Dockerfile's current pin. Every other field of every
# case is a fixed, historic fact and is kept as written.
PINNED_CASES: dict[str, tuple[str, ...]] = {
    "accepted": ("old", "new"),
    "warned-6.78-to-6.85": ("new",),
}


def pinned_matrix(cases: list[dict], current: Pin) -> list[dict]:
    """The cases with each pinned field set to the current pin; nothing else changed."""
    out: list[dict] = []
    for case in cases:
        fields = PINNED_CASES.get(case.get("case", ""), ())
        out.append({**case, **{field: current.ref for field in fields}})
    return out


def render_matrix(cases: list[dict]) -> str:
    return json.dumps({"cases": cases}, indent=2) + "\n"


def sync_matrix(matrix: Path, dockerfile: Path, check: bool) -> bool:
    """Writes the derived matrix, or with `check` only compares. True when the file matches."""
    current = current_pin(dockerfile)
    text = render_matrix(pinned_matrix(json.loads(matrix.read_text())["cases"], current))
    if check:
        return matrix.read_text() == text
    matrix.write_text(text)
    return True


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    m = sub.add_parser("matrix")
    m.add_argument("--dockerfile", type=Path, required=True)
    m.add_argument("--matrix", type=Path, required=True)
    s = sub.add_parser("show")
    s.add_argument("--dockerfile", type=Path, required=True)
    sub.add_parser("mirror-pins").add_argument("--dockerfile", type=Path, required=True)
    y = sub.add_parser("sync-matrix")
    y.add_argument("--dockerfile", type=Path, required=True)
    y.add_argument("--matrix", type=Path, required=True)
    y.add_argument("--check", action="store_true")
    args = parser.parse_args(argv)
    try:
        if args.command == "sync-matrix":
            if not sync_matrix(args.matrix, args.dockerfile, args.check):
                print(
                    f"ghost_pins: {args.matrix} is not the derivation of the Dockerfile's pin; "
                    "run sync-matrix, do not edit the pins by hand",
                    file=sys.stderr,
                )
                return 1
        elif args.command == "mirror-pins":
            print(json.dumps([{"name": "ghost", "digest": p.digest} for p in pairs_to_mirror(args.dockerfile)]))
        elif args.command == "matrix":
            print(json.dumps(matrix_cases(args.matrix, args.dockerfile)))
        else:
            pair = newest_pair(args.dockerfile)
            print(json.dumps({"previous": pair[0].ref if pair else None, "current": current_pin(args.dockerfile).ref}))
    except PinError as err:
        print(f"ghost_pins: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

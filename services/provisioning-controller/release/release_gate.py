#!/usr/bin/env python3
"""Fail a PR that changes what ships in the provisioning controller with no `.release/*.md` fragment added.

Usage: release_gate.py [--base REF]   (REF defaults to origin/main)
Run from anywhere inside the repository. Exit 0 passes, 1 fails. A fragment with
`bump: none` is the opt-out. A malformed fragment never counts, and is named.
"""

from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

from release_fragments import (
    FragmentError,
    is_fragment_path,
    is_shipped_path,
    parse_fragment,
)

PACKAGE = "services/provisioning-controller"


def problems(changed: list[str], added_fragments: dict[str, str]) -> list[str]:
    """Every reason the diff is not acceptable, for paths relative to the package; empty when it is."""
    found: list[str] = []
    valid = 0
    for path, text in sorted(added_fragments.items()):
        try:
            parse_fragment(path, text)
            valid += 1
        except FragmentError as error:
            found.append(str(error))
    touched = sorted(p for p in changed if is_shipped_path(p))
    if touched and valid == 0:
        shown = ", ".join(touched[:5]) + (" ..." if len(touched) > 5 else "")
        found.append(
            f"Changed shipped path(s) {shown} with no release fragment added. "
            "Add .release/<slug>.md with `bump: major|minor|patch|none` and a "
            "summary (see services/provisioning-controller/.release/README.md); "
            "`bump: none` releases nothing."
        )
    return found


def _git(args: list[str], root: Path) -> list[str]:
    result = subprocess.run(["git", *args], cwd=root, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        raise SystemExit(f"git {' '.join(args)} failed: {result.stderr.strip()}")
    return [line for line in result.stdout.splitlines() if line]


def _package_relative(paths: list[str]) -> list[str]:
    """Paths under the package, with the package prefix removed; paths outside it are dropped."""
    prefix = PACKAGE + "/"
    return [p.removeprefix(prefix) for p in paths if p.startswith(prefix)]


def run_in(root: Path, argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--base", default="origin/main")
    args = parser.parse_args(argv)
    span = f"{args.base}...HEAD"
    changed = _package_relative(
        _git(["diff", "--name-only", "--no-renames", span, "--", PACKAGE], root)
    )
    added = _package_relative(
        _git(["diff", "--name-only", "--no-renames", "--diff-filter=A", span, "--", PACKAGE], root)
    )
    package = root / PACKAGE
    fragments = {
        path: (package / path).read_text(encoding="utf-8")
        for path in added
        if is_fragment_path(path)
    }
    found = problems(changed, fragments)
    if not found:
        print("release gate: ok")
        return 0
    for message in found:
        print(f"::error::{message}", file=sys.stderr)
    return 1


def main(argv: list[str] | None = None) -> int:
    top = _git(["rev-parse", "--show-toplevel"], Path.cwd())[0]
    return run_in(Path(top), sys.argv[1:] if argv is None else argv)


if __name__ == "__main__":
    sys.exit(main())

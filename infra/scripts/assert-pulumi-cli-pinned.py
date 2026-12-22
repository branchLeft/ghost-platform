#!/usr/bin/env python3
"""Refuse a workflow step that runs `pulumi/actions` without a pinned CLI version.

An unpinned step installs whatever Pulumi CLI the action finds latest, so the
same code can plan differently on two runs. Every such step must name
`pulumi-version` under `with:`, and every step in the directory must name the
same version.

Usage:
    assert-pulumi-cli-pinned.py --scan-dir <workflows-dir>
    assert-pulumi-cli-pinned.py --self-test

Exit 0/1/2 for clean/finding/usage-error.
"""

from __future__ import annotations

import argparse
import pathlib
import re
import sys

ACTION = re.compile(r"^\s*(?:-\s+)?uses:\s*pulumi/actions@", re.IGNORECASE)


def _indent(line: str) -> int:
    return len(line) - len(line.lstrip())


def _unquoted(value: str) -> str:
    value = value.split(" #", 1)[0].strip()
    return value.strip("'\"").strip()


def pulumi_steps(text: str) -> list[tuple[int, str | None]]:
    """Return (1-based line, pinned version or None) for each pulumi/actions step."""
    lines = text.splitlines()
    found: list[tuple[int, str | None]] = []
    for index, line in enumerate(lines):
        if not ACTION.match(line):
            continue
        key_indent = line.index("uses:")
        version: str | None = None
        in_with = False
        for body in lines[index + 1 :]:
            stripped = body.strip()
            if not stripped or stripped.startswith("#"):
                continue
            indent = _indent(body)
            if indent < key_indent:
                break
            if indent == key_indent:
                in_with = stripped.startswith("with:")
            elif in_with and stripped.startswith("pulumi-version:"):
                version = _unquoted(stripped.split(":", 1)[1]) or None
        found.append((index + 1, version))
    return found


def scan_dir(directory: pathlib.Path) -> list[str]:
    """Return one message per problem; an empty list means every step is pinned to one version."""
    problems: list[str] = []
    versions: dict[str, list[str]] = {}
    files = sorted([*directory.glob("*.yml"), *directory.glob("*.yaml")])
    for path in files:
        for line_no, version in pulumi_steps(path.read_text(encoding="utf-8")):
            if version is None:
                problems.append(f"{path.name}:{line_no}: pulumi/actions step has no pulumi-version")
            else:
                versions.setdefault(version, []).append(f"{path.name}:{line_no}")
    if len(versions) > 1:
        detail = "; ".join(f"{v} at {', '.join(where)}" for v, where in sorted(versions.items()))
        problems.append(f"pulumi/actions steps name different CLI versions: {detail}")
    return problems


_PINNED = """\
steps:
  - name: Install Pulumi CLI
    uses: pulumi/actions@0ce33695f880624d4f27bd6db25e680c7df4d551 # v7.2.0
    with:
      pulumi-version: '3.281.0'
  - name: Run
    run: echo pulumi-version
"""

_UNPINNED = """\
steps:
  - name: Install Pulumi CLI
    uses: pulumi/actions@0ce33695f880624d4f27bd6db25e680c7df4d551 # v7.2.0
  - name: Run
    run: pulumi preview
"""

_NO_VERSION_UNDER_WITH = """\
steps:
  - uses: pulumi/actions@0ce33695f880624d4f27bd6db25e680c7df4d551 # v7.2.0
    with:
      command: preview
    env:
      pulumi-version: '3.281.0'
"""

_MIXED = _PINNED + """\
  - uses: pulumi/actions@0ce33695f880624d4f27bd6db25e680c7df4d551 # v7.2.0
    with:
      pulumi-version: '3.278.0'
"""

_OTHER_ACTION = """\
steps:
  - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
"""


def self_test() -> int:
    import tempfile

    cases: list[tuple[str, str, int]] = [
        ("pinned step passes", _PINNED, 0),
        ("unpinned step is a finding", _UNPINNED, 1),
        ("pulumi-version outside with is not a pin", _NO_VERSION_UNDER_WITH, 1),
        ("two different versions are a finding", _MIXED, 1),
        ("a step that is not pulumi/actions is ignored", _OTHER_ACTION, 0),
    ]
    failed = False
    with tempfile.TemporaryDirectory() as root:
        for index, (name, text, expected) in enumerate(cases):
            directory = pathlib.Path(root) / f"case{index}"
            directory.mkdir()
            (directory / "ci.yml").write_text(text, encoding="utf-8")
            actual = 1 if scan_dir(directory) else 0
            ok = actual == expected
            failed |= not ok
            print(f"{'PASS' if ok else 'FAIL'}: {name} -> exit {actual} (expected {expected})")
    return 1 if failed else 0


def main(argv: list[str]) -> int:
    if argv == ["--self-test"]:
        return self_test()
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--scan-dir", type=pathlib.Path, required=True)
    args = parser.parse_args(argv)
    if not args.scan_dir.is_dir():
        print(f"::error::not a directory: {args.scan_dir}")
        return 2
    problems = scan_dir(args.scan_dir)
    for problem in problems:
        print(f"::error::{problem}")
    if problems:
        return 1
    print(f"OK: every pulumi/actions step in {args.scan_dir} names the same CLI version.")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

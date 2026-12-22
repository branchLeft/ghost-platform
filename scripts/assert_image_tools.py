#!/usr/bin/env python3
"""Fail when the image carries package-manager or CLI tools, or lacks Ghost's TypeScript folder.

Usage:
    python3 scripts/assert_image_tools.py --image IMAGE

One `docker run` learns, inside the image, whether each removed tool path exists
and how many TypeScript package directories remain under Ghost's versions folder.
The verdict is made from that output alone: missing or malformed output is
unusable input (exit 2), never a pass.

Exit 0 when clean, 1 when there is any problem (each is listed), 2 on unusable
input. Rules and the reason for each path: assert_image_tools.md.
"""

from __future__ import annotations

import argparse
import subprocess
import sys
from collections.abc import Callable, Sequence
from dataclasses import dataclass

ABSENT_PATHS: tuple[str, ...] = (
    "/usr/local/lib/node_modules/npm",
    "/usr/local/bin/npm",
    "/usr/local/bin/npx",
    "/usr/local/lib/ghost-cli",
    "/usr/local/bin/ghost",
    "/var/lib/ghost/.pnpm-store",
)
TYPESCRIPT_FIND = (
    "find /var/lib/ghost/versions -type d "
    "-path '*/node_modules/.pnpm/@typescript+typescript-*' -prune -print"
)
EXIT_OK = 0
EXIT_PROBLEM = 1
EXIT_USAGE = 2

Runner = Callable[[Sequence[str]], str]


class UsageError(Exception):
    """Output the check cannot use: a failed docker run, a missing or repeated line, a bad count."""


@dataclass(frozen=True)
class ImageState:
    present: frozenset[str]
    typescript_dirs: int


def probe_script() -> str:
    """The shell run inside the image: one line per removed path, then the TypeScript count."""
    checks = "; ".join(
        f'if [ -e "{path}" ] || [ -L "{path}" ]; then echo "present {path}"; '
        f'else echo "absent {path}"; fi'
        for path in ABSENT_PATHS
    )
    return f"{checks}; echo \"typescript-dirs $({TYPESCRIPT_FIND} | wc -l | tr -d ' ')\""


def docker_run(argv: Sequence[str]) -> str:
    """Runs argv and returns its stdout; a non-zero exit is unusable input."""
    done = subprocess.run(list(argv), capture_output=True, text=True, check=False)
    if done.returncode != 0:
        raise UsageError(f"{' '.join(argv[:4])} failed: {done.stderr.strip()}")
    return done.stdout


def probe(image: str, run: Runner = docker_run) -> str:
    """The probe's stdout for image, from one container."""
    return run(["docker", "run", "--rm", "--entrypoint", "sh", image, "-c", probe_script()])


def parse_probe(output: str) -> ImageState:
    """Reads the probe's output. Every path must appear exactly once, and the count must be present."""
    present: set[str] = set()
    seen: set[str] = set()
    typescript: int | None = None
    for line in output.splitlines():
        kind, _, rest = line.partition(" ")
        if kind in ("present", "absent") and rest in ABSENT_PATHS:
            if rest in seen:
                raise UsageError(f"more than one line for {rest}")
            seen.add(rest)
            if kind == "present":
                present.add(rest)
        elif kind == "typescript-dirs" and typescript is None and rest.isdigit():
            typescript = int(rest)
        else:
            raise UsageError(f"unexpected output line: {line!r}")
    missing = set(ABSENT_PATHS) - seen
    if missing:
        raise UsageError(f"no line for: {', '.join(sorted(missing))}")
    if typescript is None:
        raise UsageError("no typescript-dirs count")
    return ImageState(present=frozenset(present), typescript_dirs=typescript)


def judge(state: ImageState) -> list[str]:
    """The problems: a removed tool still present, or no TypeScript folder kept."""
    problems = [f"still in the image: {path}" for path in ABSENT_PATHS if path in state.present]
    if state.typescript_dirs < 1:
        problems.append("no kept TypeScript package directory under the Ghost versions folder")
    return problems


def main(argv: Sequence[str] | None = None, run: Runner = docker_run) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--image", required=True)
    args = parser.parse_args(argv)
    try:
        state = parse_probe(probe(args.image, run))
    except UsageError as error:
        print(f"unusable input: {error}", file=sys.stderr)
        return EXIT_USAGE
    problems = judge(state)
    for problem in problems:
        print(problem)
    if problems:
        print(f"{len(problems)} problem(s) in {args.image}")
        return EXIT_PROBLEM
    print(f"image tools are as expected in {args.image}")
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())

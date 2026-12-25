#!/usr/bin/env python3
"""Fail when the image carries package-manager or CLI tools, or lacks a TypeScript folder its base image holds.

Usage:
    python3 scripts/assert_image_tools.py --image IMAGE [--base-from-dockerfile PATH]

The base image is the `ARG GHOST_BASE=<ref>@sha256:<digest>` line of the Dockerfile.
One `docker run` per image learns, from inside it, whether each removed tool path
exists, which TypeScript package folders sit under Ghost's versions folder, and how
many folders the pnpm stores hold. The verdict is made from that output alone:
missing or malformed output, or output that does not end with `end`, is unusable
input (exit 2), never a pass.

Exit 0 when clean, 1 when there is any problem (each is listed), 2 on unusable
input. Rules and the reason for each path: assert_image_tools.md.
"""

from __future__ import annotations

import argparse
import re
import shlex
import subprocess
import sys
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path

ABSENT_PATHS: tuple[str, ...] = (
    "/usr/local/lib/node_modules/npm",
    "/usr/local/bin/npm",
    "/usr/local/bin/npx",
    "/usr/local/lib/ghost-cli",
    "/usr/local/bin/ghost",
    "/var/lib/ghost/.pnpm-store",
)
VERSIONS_ROOT = "/var/lib/ghost/versions"
TYPESCRIPT_PATTERNS: tuple[str, ...] = (
    "*/node_modules/.pnpm/@typescript+typescript-*",
    "*/node_modules/.pnpm/typescript@*",
)
PNPM_PATTERN = "*/node_modules/.pnpm/*"
DEFAULT_DOCKERFILE = Path(__file__).resolve().parent.parent / "Dockerfile"
BASE_LINE = re.compile(r"^ARG GHOST_BASE=.*$", re.MULTILINE)
BASE_REF = re.compile(r"^ARG GHOST_BASE=(\S+@sha256:[0-9a-f]{64})\s*$")
EXIT_OK = 0
EXIT_PROBLEM = 1
EXIT_USAGE = 2

Runner = Callable[[Sequence[str]], str]


class UsageError(Exception):
    """Input the check cannot use: a missing or repeated ARG line, a failed docker run, or output it cannot read."""


@dataclass(frozen=True)
class ImageState:
    present: frozenset[str]
    typescript_dirs: frozenset[str]
    pnpm_packages: int


def read_base_image(dockerfile: Path) -> str:
    """The `ARG GHOST_BASE=<ref>@sha256:<digest>` reference in the Dockerfile, read-only."""
    try:
        text = dockerfile.read_text(encoding="utf-8")
    except OSError as error:
        raise UsageError(f"cannot read {dockerfile}: {error}") from error
    lines = [match.group(0) for match in BASE_LINE.finditer(text)]
    if not lines:
        raise UsageError(f"{dockerfile} has no `ARG GHOST_BASE=<image>` line")
    if len(lines) > 1:
        raise UsageError(
            f"{dockerfile} has {len(lines)} `ARG GHOST_BASE=` lines; want exactly one"
        )
    match = BASE_REF.match(lines[0])
    if match is None:
        raise UsageError(f"{dockerfile} has no digest on its `ARG GHOST_BASE=` line")
    return match.group(1)


def probe_script(root: str = VERSIONS_ROOT) -> str:
    """The shell run inside an image. Every find must succeed, or the script stops before `end`."""
    quoted_root = shlex.quote(root)
    typescript_tests = " -o ".join(
        f"-path {shlex.quote(pattern)}" for pattern in TYPESCRIPT_PATTERNS
    )
    lines = [
        f'if [ -e "{path}" ] || [ -L "{path}" ]; then echo "present {path}"; '
        f'else echo "absent {path}"; fi'
        for path in ABSENT_PATHS
    ]
    lines += [
        f"ts=$(find {quoted_root} -type d \\( {typescript_tests} \\) -prune -print) || exit 3",
        f"pk=$(find {quoted_root} -type d -path {shlex.quote(PNPM_PATTERN)} -prune -print) || exit 3",
        "n=$(printf '%s' \"$pk\" | awk 'NF { n++ } END { print n + 0 }') || exit 3",
        "printf '%s\\n' \"$ts\" | while IFS= read -r d; do "
        + 'if [ -n "$d" ]; then printf \'typescript-dir %s\\n\' "$d"; fi; done',
        "printf 'pnpm-packages %s\\n' \"$n\"",
        "echo end",
    ]
    return "; ".join(lines)


def docker_run(argv: Sequence[str]) -> str:
    """Runs argv and returns its stdout; a non-zero exit is unusable input."""
    done = subprocess.run(list(argv), capture_output=True, text=True, check=False)
    if done.returncode != 0:
        raise UsageError(f"{' '.join(argv[:4])} failed: {done.stderr.strip()}")
    return done.stdout


def probe(image: str, run: Runner = docker_run) -> str:
    """The probe's stdout for image, from one container."""
    return run(
        ["docker", "run", "--rm", "--entrypoint", "sh", image, "-c", probe_script()]
    )


def parse_probe(output: str) -> ImageState:
    """Reads the probe's output strictly. The output must end with `end`, and the pnpm count must be 1 or more."""
    present: set[str] = set()
    seen: set[str] = set()
    typescript: set[str] = set()
    pnpm: int | None = None
    ended = False
    for line in output.splitlines():
        if ended:
            raise UsageError(f"output after the end line: {line!r}")
        kind, _, rest = line.partition(" ")
        if kind in ("present", "absent") and rest in ABSENT_PATHS:
            if rest in seen:
                raise UsageError(f"more than one line for {rest}")
            seen.add(rest)
            if kind == "present":
                present.add(rest)
        elif kind == "typescript-dir" and rest.startswith("/"):
            if rest in typescript:
                raise UsageError(f"repeated typescript-dir line for {rest}")
            typescript.add(rest)
        elif kind == "pnpm-packages" and pnpm is None and rest.isdigit():
            pnpm = int(rest)
        elif line == "end":
            ended = True
        else:
            raise UsageError(f"unexpected output line: {line!r}")
    if not ended:
        raise UsageError("no end line: the probe did not finish")
    missing = set(ABSENT_PATHS) - seen
    if missing:
        raise UsageError(f"no line for: {', '.join(sorted(missing))}")
    if pnpm is None:
        raise UsageError("no pnpm-packages count")
    if pnpm < 1:
        raise UsageError(
            "pnpm-packages 0: the read did not reach any pnpm package folder"
        )
    return ImageState(
        present=frozenset(present),
        typescript_dirs=frozenset(typescript),
        pnpm_packages=pnpm,
    )


def judge(ours: ImageState, base: ImageState) -> list[str]:
    """The problems: a removed tool still in our image, or a base TypeScript folder our image lacks."""
    problems = [
        f"still in the image: {path}" for path in ABSENT_PATHS if path in ours.present
    ]
    for path in sorted(base.typescript_dirs - ours.typescript_dirs):
        problems.append(f"TypeScript folder of the base image is missing: {path}")
    return problems


def main(argv: Sequence[str] | None = None, run: Runner = docker_run) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--image", required=True)
    parser.add_argument("--base-from-dockerfile", type=Path, default=DEFAULT_DOCKERFILE)
    args = parser.parse_args(argv)
    try:
        base_ref = read_base_image(args.base_from_dockerfile)
        base = parse_probe(probe(base_ref, run))
        ours = parse_probe(probe(args.image, run))
    except UsageError as error:
        print(f"unusable input: {error}", file=sys.stderr)
        return EXIT_USAGE
    problems = judge(ours, base)
    for problem in problems:
        print(problem)
    if problems:
        print(f"{len(problems)} problem(s) in {args.image}")
        return EXIT_PROBLEM
    print(
        f"image tools are as expected in {args.image}; "
        f"base {base_ref} holds {len(base.typescript_dirs)} TypeScript folder(s)"
    )
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())

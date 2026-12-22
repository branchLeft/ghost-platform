#!/usr/bin/env python3
"""Fail when the built image changes any file Ghost ships under core/ or content/themes/.

Usage:
    python3 scripts/assert_ghost_core_untouched.py --base-from-dockerfile Dockerfile --image IMAGE

The base is the image named by the Dockerfile's own `ARG GHOST_BASE` default,
read-only. Every file under core/ and under content/themes/ (Ghost's own shipped
themes, which the image must never write) in the base and in IMAGE is hashed
inside a container. The check passes only when no file was changed or removed,
and every added file under core/ sits under one of ALLOWED_ADDITION_PREFIXES.
No file may be added under content/themes/.

Exit 0 when clean, 1 when there is any problem (each is listed), 2 on unusable
input. Rules and the reason for each prefix: assert_ghost_core_untouched.md.
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
from collections.abc import Callable, Sequence
from pathlib import Path

CORE_ROOT = "/var/lib/ghost/current/core"
THEMES_ROOT = "/var/lib/ghost/current/content/themes"
# The key a theme file gets in the combined tree, so it never clashes with a core path.
THEMES_KEY = "content/themes/"
ALLOWED_ADDITION_PREFIXES: tuple[str, ...] = (
    "server/adapters/sso/",
    "server/adapters/storage/",
    "server/adapters/scheduling/",
    "built/admin/assets/kalotyp/",
)
GHOST_BASE_LINE = re.compile(r"^ARG GHOST_BASE=(\S+)\s*$", re.MULTILINE)
SHA256_LINE = re.compile(r"^([0-9a-f]{64})  (.+)$")
EXIT_OK = 0
EXIT_PROBLEM = 1
EXIT_USAGE = 2

Runner = Callable[[Sequence[str]], str]


class UsageError(Exception):
    """Input the check cannot use: a missing ARG, an empty tree, a failed docker run."""


def read_base_image(dockerfile: Path) -> str:
    """The default of `ARG GHOST_BASE` in the Dockerfile, read-only."""
    try:
        text = dockerfile.read_text(encoding="utf-8")
    except OSError as error:
        raise UsageError(f"cannot read {dockerfile}: {error}") from error
    match = GHOST_BASE_LINE.search(text)
    if match is None:
        raise UsageError(f"{dockerfile} has no `ARG GHOST_BASE=<image>` line")
    return match.group(1)


def docker_run(argv: Sequence[str]) -> str:
    """Runs argv and returns its stdout; a non-zero exit is unusable input."""
    done = subprocess.run(list(argv), capture_output=True, text=True, check=False)
    if done.returncode != 0:
        raise UsageError(f"{' '.join(argv[:4])} failed: {done.stderr.strip()}")
    return done.stdout


def parse_sha256sum(output: str) -> dict[str, str]:
    """Maps each core-relative path to its sha256, from `sha256sum` output."""
    tree: dict[str, str] = {}
    for line in output.splitlines():
        match = SHA256_LINE.match(line)
        if match is None:
            continue
        path = match.group(2).removeprefix("./")
        tree[path] = match.group(1)
    return tree


def hash_tree(image: str, root: str, run: Runner = docker_run) -> dict[str, str]:
    """The sha256 of every file under root in image. An empty tree is unusable."""
    output = run(
        [
            "docker",
            "run",
            "--rm",
            "--entrypoint",
            "sh",
            image,
            "-c",
            f"cd {root} && find . -type f -exec sha256sum {{}} +",
        ]
    )
    tree = parse_sha256sum(output)
    if not tree:
        raise UsageError(f"no files under {root} in {image}")
    return tree


def hash_core(image: str, run: Runner = docker_run) -> dict[str, str]:
    """The sha256 of every file under core/ in image. An empty tree is unusable."""
    return hash_tree(image, CORE_ROOT, run)


def hash_shipped(image: str, run: Runner = docker_run) -> dict[str, str]:
    """Core and Ghost's shipped themes in one map; theme paths carry THEMES_KEY."""
    themes = hash_tree(image, THEMES_ROOT, run)
    return {**hash_core(image, run), **{THEMES_KEY + path: h for path, h in themes.items()}}


def judge(base: dict[str, str], built: dict[str, str]) -> list[str]:
    """The problems: changed or missing base files, and added files outside the allowed prefixes."""
    problems: list[str] = []
    for path in sorted(base):
        if path not in built:
            problems.append(f"removed from Ghost: {path}")
        elif built[path] != base[path]:
            problems.append(f"changed in Ghost: {path}")
    for path in sorted(set(built) - set(base)):
        if not path.startswith(ALLOWED_ADDITION_PREFIXES):
            problems.append(f"added outside the allowed prefixes: {path}")
    return problems


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--base-from-dockerfile", type=Path, required=True)
    parser.add_argument("--image", required=True)
    args = parser.parse_args(argv)
    try:
        base_image = read_base_image(args.base_from_dockerfile)
        base = hash_shipped(base_image)
        built = hash_shipped(args.image)
    except UsageError as error:
        print(f"unusable input: {error}", file=sys.stderr)
        return EXIT_USAGE
    problems = judge(base, built)
    for problem in problems:
        print(problem)
    if problems:
        print(f"{len(problems)} problem(s): Ghost core or its shipped themes differ from base {base_image}")
        return EXIT_PROBLEM
    print(f"Ghost core and its shipped themes are unchanged from base {base_image}")
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())

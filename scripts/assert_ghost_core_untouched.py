#!/usr/bin/env python3
"""Fail when the built image changes anything Ghost ships under core/ or content/themes/.

Usage:
    python3 scripts/assert_ghost_core_untouched.py --base-from-dockerfile Dockerfile --image IMAGE

The base is the image named by the Dockerfile's own `ARG GHOST_BASE` default,
read-only. One listing of every entry under core/ and under content/themes/ (Ghost's
own shipped themes) is taken inside a container for the base and for IMAGE: its type,
its mode, and for a regular file its sha256, for a link its target. The check passes
only when no entry was changed, re-typed, re-moded or removed, and every added entry
under core/ sits under one of ALLOWED_ADDITION_PREFIXES and is a regular file or a
directory. Nothing may be added under content/themes/.

Exit 0 when clean, 1 when there is any problem (each is listed), 2 on unusable
input (a failed docker run, or a listing line the parser does not understand).
Rules, and what is not checked: assert_ghost_core_untouched.md.
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path

CORE_ROOT = "/var/lib/ghost/current/core"
THEMES_ROOT = "/var/lib/ghost/current/content/themes"
# The key a theme entry gets in the combined tree, so it never clashes with a core path.
THEMES_KEY = "content/themes/"
ALLOWED_ADDITION_PREFIXES: tuple[str, ...] = (
    "server/adapters/sso/",
    "server/adapters/storage/",
    "server/adapters/scheduling/",
    "built/admin/assets/kalotyp/",
)
MODE = re.compile(r"^[0-7]{3,4}$")
SHA256 = re.compile(r"^[0-9a-f]{64}$")
EXIT_OK = 0
EXIT_PROBLEM = 1
EXIT_USAGE = 2

Runner = Callable[[Sequence[str]], str]


class UsageError(Exception):
    """Input the check cannot use: a missing ARG, a failed docker run, an empty or unreadable listing."""


@dataclass(frozen=True)
class Entry:
    kind: str  # "file", "link", "dir" or "other"
    mode: str  # octal permission bits, as stat prints them
    value: str  # sha256 for a file, the target for a link, empty otherwise


def read_base_image(dockerfile: Path) -> str:
    """The default of `ARG GHOST_BASE` in the Dockerfile, read-only."""
    try:
        text = dockerfile.read_text(encoding="utf-8")
    except OSError as error:
        raise UsageError(f"cannot read {dockerfile}: {error}") from error
    match = re.search(r"^ARG GHOST_BASE=(\S+)\s*$", text, re.MULTILINE)
    if match is None:
        raise UsageError(f"{dockerfile} has no `ARG GHOST_BASE=<image>` line")
    return match.group(1)


def docker_run(argv: Sequence[str]) -> str:
    """Runs argv and returns its stdout; a non-zero exit is unusable input."""
    done = subprocess.run(list(argv), capture_output=True, text=True, check=False)
    if done.returncode != 0:
        raise UsageError(f"{' '.join(argv[:4])} failed: {done.stderr.strip()}")
    return done.stdout


def listing_script(root: str) -> str:
    """The sh script that prints one line per entry under root, sorted, in the format parse_listing reads.

    One line per entry, fields separated by a tab. A path or target that holds a tab
    or a newline cannot be read back, so it fails the parse and the check is unusable.
    """
    return (
        f"cd {root} && find . -mindepth 1 >/tmp/core-list && LC_ALL=C sort /tmp/core-list | "
        "while IFS= read -r f; do "
        "m=$(stat -c '%a' \"$f\") || exit 3; "
        'if [ -L "$f" ]; then printf \'link\\t%s\\t%s\\t%s\\n\' "$m" "$f" "$(readlink "$f")"; '
        'elif [ -d "$f" ]; then printf \'dir\\t%s\\t%s\\n\' "$m" "$f"; '
        'elif [ -f "$f" ]; then printf \'file\\t%s\\t%s\\t%s\\n\' "$m" "$(sha256sum < "$f" | cut -c1-64)" "$f"; '
        "else printf 'other\\t%s\\t%s\\n' \"$m\" \"$f\"; fi; "
        "done"
    )


def parse_listing(output: str, root: str = CORE_ROOT) -> dict[str, Entry]:
    """Maps each root-relative path to its entry. Any line it does not understand is unusable."""
    tree: dict[str, Entry] = {}
    for line in output.splitlines():
        fields = line.split("\t")
        kind = fields[0]
        if kind == "file" and len(fields) == 4 and MODE.match(fields[1]) and SHA256.match(fields[2]):
            path, entry = fields[3], Entry("file", fields[1], fields[2])
        elif kind == "link" and len(fields) == 4 and MODE.match(fields[1]) and fields[3] != "":
            path, entry = fields[2], Entry("link", fields[1], fields[3])
        elif kind == "dir" and len(fields) == 3 and MODE.match(fields[1]):
            path, entry = fields[2], Entry("dir", fields[1], "")
        elif kind == "other" and len(fields) == 3 and MODE.match(fields[1]):
            path, entry = fields[2], Entry("other", fields[1], "")
        else:
            raise UsageError(f"unrecognised listing line: {line!r}")
        path = path.removeprefix("./")
        if path == "" or path in tree:
            raise UsageError(f"empty or repeated path: {line!r}")
        tree[path] = entry
    if not tree:
        raise UsageError(f"no entries under {root}")
    return tree


def list_tree(image: str, root: str, run: Runner = docker_run) -> dict[str, Entry]:
    """One listing of every entry under root in image."""
    output = run(["docker", "run", "--rm", "--entrypoint", "sh", image, "-c", listing_script(root)])
    return parse_listing(output, root)


def list_core(image: str, run: Runner = docker_run) -> dict[str, Entry]:
    """One listing of every entry under core/ in image."""
    return list_tree(image, CORE_ROOT, run)


def list_shipped(image: str, run: Runner = docker_run) -> dict[str, Entry]:
    """Core and Ghost's shipped themes in one map; theme paths carry THEMES_KEY."""
    core = list_core(image, run)
    themes = list_tree(image, THEMES_ROOT, run)
    if any(path.startswith(THEMES_KEY) for path in core):
        raise UsageError(f"a core path starts with {THEMES_KEY} in {image}")
    return {**core, **{THEMES_KEY + path: entry for path, entry in themes.items()}}


def where(path: str) -> str:
    """The name of the tree a path belongs to, for the problem messages."""
    return "shipped themes" if path.startswith(THEMES_KEY) else "core"


def is_allowed_addition(path: str, entry: Entry) -> bool:
    """True when an added entry sits under an allowed prefix, or is the allowed directory itself.

    The directory check is equality of `path + "/"` with a prefix, not startswith: a parent
    of an allowed directory (for example `built/admin/assets`) is not allowed by it.
    Nothing under the shipped themes is ever an allowed addition.
    """
    if path.startswith(THEMES_KEY):
        return False
    if path.startswith(ALLOWED_ADDITION_PREFIXES):
        return True
    return entry.kind == "dir" and path + "/" in ALLOWED_ADDITION_PREFIXES


def judge(base: dict[str, Entry], built: dict[str, Entry]) -> list[str]:
    """The problems: changed, re-typed, re-moded, re-pointed or removed base entries, and added entries that are not allowed."""
    problems: list[str] = []
    for path in sorted(base):
        if path not in built:
            problems.append(f"removed from {where(path)}: {path}")
            continue
        old, new = base[path], built[path]
        if old.kind != new.kind:
            problems.append(f"changed in {where(path)}: {path} ({old.kind} -> {new.kind})")
        elif old.mode != new.mode:
            problems.append(f"changed in {where(path)}: {path} (mode {old.mode} -> {new.mode})")
        elif old.kind == "link" and old.value != new.value:
            problems.append(
                f"changed in {where(path)}: {path} (link target {old.value} -> {new.value})"
            )
        elif old.kind == "file" and old.value != new.value:
            problems.append(f"changed in {where(path)}: {path}")
    for path in sorted(set(built) - set(base)):
        entry = built[path]
        if not is_allowed_addition(path, entry):
            problems.append(f"added outside the allowed prefixes: {path} ({entry.kind})")
        elif entry.kind in ("link", "other") and path.startswith(ALLOWED_ADDITION_PREFIXES):
            problems.append(f"added an entry of kind {entry.kind} in an allowed place: {path}")
    return problems


def main(argv: Sequence[str] | None = None, run: Runner = docker_run) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--base-from-dockerfile", type=Path, required=True)
    parser.add_argument("--image", required=True)
    args = parser.parse_args(argv)
    try:
        base_image = read_base_image(args.base_from_dockerfile)
        base = list_shipped(base_image, run)
        built = list_shipped(args.image, run)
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

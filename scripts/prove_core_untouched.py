#!/usr/bin/env python3
"""Prove that the core check refuses a tampered Ghost core, on the real image, each run.

Usage:
    python3 -I scripts/prove_core_untouched.py --base-from-dockerfile Dockerfile --image IMAGE

For each case, a throwaway image `FROM IMAGE` is built from a Dockerfile given on
stdin, with one RUN that tampers with Ghost's core. The core check
(assert_ghost_core_untouched.py) is then run against that image and must exit 1 and
name the tampered path in its output. Exit 0 or 2, or a missing path, fails the proof.
The throwaway tags are removed at the end.

Exit 0 when every case is refused as it should be, 1 when a case is not, 2 on unusable
input (a failed docker build or remove). Rules: prove_core_untouched.md.
"""

from __future__ import annotations

import argparse
import io
import subprocess
import sys
from collections.abc import Callable, Sequence
from contextlib import redirect_stdout
from dataclasses import dataclass
from pathlib import Path

# The workflow runs this with `python3 -I`, which leaves the script's own directory off
# sys.path, so the sibling check is imported from the script's directory explicitly.
sys.path.insert(0, str(Path(__file__).resolve().parent))
import assert_ghost_core_untouched as check  # noqa: E402

TAG_PREFIX = "ghost-platform-core-proof"
EXIT_OK = 0
EXIT_PROBLEM = 1
EXIT_USAGE = 2
CORE = "/var/lib/ghost/current/core"
THEMES = "/var/lib/ghost/current/content/themes"

Runner = Callable[[Sequence[str], str | None], str]


class UsageError(Exception):
    """A docker command failed, so the proof cannot be made."""


@dataclass(frozen=True)
class Case:
    name: str  # printed in the "refused as it should be" line
    run_line: str  # the RUN instruction that tampers with the core
    expected_path: str  # the core-relative path the check must name


CASES: tuple[Case, ...] = (
    Case(
        name="append a byte to server/services/themes/theme-storage.js",
        run_line=f"printf x >> {CORE}/server/services/themes/theme-storage.js",
        expected_path="server/services/themes/theme-storage.js",
    ),
    Case(
        name="add a symlink in server/adapters/sso/",
        run_line=(
            f"mkdir -p {CORE}/server/adapters/sso && "
            f"ln -s /etc/hostname {CORE}/server/adapters/sso/planted.js"
        ),
        expected_path="server/adapters/sso/planted.js",
    ),
    Case(
        name="chmod 0777 server/services/themes/storage.js",
        run_line=f"chmod 0777 {CORE}/server/services/themes/storage.js",
        expected_path="server/services/themes/storage.js",
    ),
    Case(
        name="remove server/services/themes/validate.js",
        run_line=f"rm {CORE}/server/services/themes/validate.js",
        expected_path="server/services/themes/validate.js",
    ),
    Case(
        name="append a byte to content/themes/casper/default.hbs",
        run_line=f"printf x >> {THEMES}/casper/default.hbs",
        expected_path="content/themes/casper/default.hbs",
    ),
)


def docker_run(argv: Sequence[str], stdin_text: str | None = None) -> str:
    """Runs argv, feeding stdin_text if given, and returns its stdout; non-zero is unusable."""
    done = subprocess.run(
        list(argv), input=stdin_text, capture_output=True, text=True, check=False
    )
    if done.returncode != 0:
        raise UsageError(f"{' '.join(argv[:3])} failed: {done.stderr.strip()}")
    return done.stdout


def throwaway_dockerfile(image: str, run_line: str) -> str:
    return f"FROM {image}\nUSER root\nRUN {run_line}\n"


def prove_case(
    case: Case, tag: str, args: argparse.Namespace, run: Runner, built: list[str]
) -> str | None:
    """Builds the tampered image, runs the check on it, and returns a failure line, or None when refused."""
    run(["docker", "build", "--tag", tag, "-"], throwaway_dockerfile(args.image, case.run_line))
    built.append(tag)
    output = io.StringIO()
    with redirect_stdout(output):
        code = check.main(
            ["--base-from-dockerfile", str(args.base_from_dockerfile), "--image", tag],
            run=lambda argv: run(argv, None),
        )
    text = output.getvalue()
    if code != EXIT_PROBLEM or case.expected_path not in text:
        return (
            f"NOT refused as it should be: {case.name} (exit {code}, expected exit {EXIT_PROBLEM} "
            f"and {case.expected_path} in the output):\n{text}"
        )
    return None


def main(argv: Sequence[str] | None = None, run: Runner = docker_run) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--base-from-dockerfile", type=Path, required=True)
    parser.add_argument("--image", required=True)
    args = parser.parse_args(argv)
    built: list[str] = []
    failures: list[str] = []
    code = EXIT_OK
    try:
        for index, case in enumerate(CASES):
            failure = prove_case(case, f"{TAG_PREFIX}:{index}", args, run, built)
            if failure is not None:
                failures.append(failure)
                continue
            print(f"refused as it should be: {case.name}")
    except UsageError as error:
        print(f"unusable input: {error}", file=sys.stderr)
        code = EXIT_USAGE
    finally:
        for tag in built:
            try:
                run(["docker", "image", "rm", "--force", tag], None)
            except UsageError as error:
                print(f"could not remove throwaway tag {tag}: {error}", file=sys.stderr)
                code = EXIT_USAGE
    for failure in failures:
        print(failure, file=sys.stderr)
    if code == EXIT_USAGE:
        return EXIT_USAGE
    return EXIT_PROBLEM if failures else EXIT_OK


if __name__ == "__main__":
    sys.exit(main())

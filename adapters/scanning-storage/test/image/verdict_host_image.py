"""The verdict host end is in the built image, with what it loads at run time.

Usage (run by the test:image script, after the Node image tests):
    IMAGE=ghost-platform:ci python3 test/image/verdict_host_image.py

A tenant slot runs the verdict-host sidecar from this image, with `node` on
the entry below. The entry loads its own modules, the two `../src` modules it
requires and the generated signed-request bundle before it reads any setting.
With any of them missing the process dies at load time with a module error and
never reaches its start-up line, so this check exits non-zero.
"""

from __future__ import annotations

import os
import subprocess
import sys

ENTRY: str = "/opt/branchleft/adapters/scanning-storage/verdict-host/main.js"
START_FAILED: str = "VERDICT_HOST_START_FAILED"
MODULE_ERRORS: tuple[str, ...] = ("Cannot find module", "MODULE_NOT_FOUND")


def check(image: str) -> list[str]:
    """Run the entry in the image with no settings; return what went wrong."""
    # No VERDICT_HOST_* settings are given, so the entry must reach its own
    # start-up code and refuse with its typed line. It refuses before it
    # listens, so the run ends on its own.
    run = subprocess.run(
        ["docker", "run", "--rm", "--entrypoint", "node", image, ENTRY],
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    out = run.stdout + run.stderr
    problems: list[str] = []
    if any(err in out for err in MODULE_ERRORS):
        problems.append("a module the host end loads is missing from the image")
    if START_FAILED not in out:
        problems.append(f"the entry did not reach its start-up code ({START_FAILED} absent)")
    if run.returncode != 1:
        problems.append(f"the entry exited {run.returncode}, expected 1")
    if problems:
        problems.append(out.strip())
    return problems


def main() -> int:
    image = os.environ.get("IMAGE", "")
    if not image:
        print("IMAGE must name the built Ghost image, e.g. IMAGE=ghost-platform:ci", file=sys.stderr)
        return 2
    problems = check(image)
    if problems:
        for line in problems:
            print(line, file=sys.stderr)
        return 1
    print(f"verdict host end starts from {image}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

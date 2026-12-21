"""Our adapters load through Ghost's own adapter manager in the built image.

Usage (run by the test:image script, after the Node image tests):
    IMAGE=ghost-platform:ci python3 test/image/adapter_load_image.py

The in-image script (helpers/adapter-load-in-image.ts) gets each adapter from
Ghost's adapter manager, the one boot uses, and checks that it constructs and
satisfies its base class. The ScanningStorageAdapter also loads the Ghost class
it wraps by name, and it resolves ghost-storage-base from the image. Any of
those missing makes that adapter fail here, so this check exits non-zero.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

HERE: Path = Path(__file__).resolve().parent
IN_IMAGE_SCRIPT: Path = HERE.parent / "helpers" / "adapter-load-in-image.ts"
IN_IMAGE_PATH: str = "/adapter-load-in-image.ts"

# The configuration boot would read. The storage settings match the importer
# image test, with the scanning decorator over the local images store.
ENV: dict[str, str] = {
    "url": "http://localhost:2368",
    "paths__contentPath": "/tmp/adapter-load-content",
    "privacy__useUpdateCheck": "false",
    "database__client": "sqlite3",
    "database__connection__filename": "/tmp/adapter-load.db",
    "adapters__sso__active": "BreakGlassSSO",
    "storage__images__adapter": "ScanningStorageAdapter",
    "storage__images__verdictSource": "in-process-fake",
    "storage__images__wraps": "LocalImagesStorage",
    "storage__images__quarantinePath": "/tmp/adapter-load-quarantine",
}


def run_in_image(image: str) -> tuple[int, str]:
    """Run the in-image check; return its exit code and combined output."""
    env_args: list[str] = []
    for key, value in ENV.items():
        env_args += ["-e", f"{key}={value}"]
    run = subprocess.run(
        [
            "docker",
            "run",
            "--rm",
            "--user",
            "node",
            "--entrypoint",
            "node",
            *env_args,
            "-v",
            f"{IN_IMAGE_SCRIPT}:{IN_IMAGE_PATH}:ro",
            image,
            IN_IMAGE_PATH,
        ],
        capture_output=True,
        text=True,
        timeout=300,
        check=False,
    )
    return run.returncode, run.stdout + run.stderr


def check(image: str) -> list[str]:
    """Return what went wrong; an empty list means every adapter loaded."""
    code, out = run_in_image(image)
    if code != 0:
        return [f"the in-image check exited {code}", out.strip()]
    facts_line = next((line for line in out.splitlines() if line.startswith("{")), None)
    if facts_line is None:
        return ["the in-image check printed no facts line", out.strip()]
    facts: dict[str, Any] = json.loads(facts_line)
    problems: list[str] = []
    if facts.get("initError"):
        problems.append(f"Ghost's boot validation (init) refused the configuration: {facts['initError']}")
    for adapter in facts.get("adapters", []):
        if not adapter.get("ok"):
            problems.append(
                f"{adapter.get('name')} ({adapter.get('expectClass')}) did not load: {adapter.get('error')}"
            )
        elif adapter.get("constructorName") != adapter.get("expectClass"):
            problems.append(
                f"{adapter.get('name')} loaded as {adapter.get('constructorName')}, "
                f"expected {adapter.get('expectClass')}"
            )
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
    print(f"our adapters load through Ghost's adapter manager in {image}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""Keep the mirrored images that still need an attestation. See mirror-images.md#attestation."""

from __future__ import annotations

import json
import subprocess
import sys
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Final, TypedDict

VERIFY: Final = str(Path(__file__).resolve().parent / "verify-image-attestation.sh")
MIRROR: Final = "ghcr.io/branchleft/mirror-private2"
REPO: Final = "branchLeft/ghost-platform"
SIGNER: Final = f"{REPO}/.github/workflows/image-mirror.yml"
# The registry bundle is what a host reads; the API record is what the attest action also proves.
PATHS: Final[tuple[tuple[str, ...], ...]] = (("--bundle-from-oci",), ())
CALL_SECONDS: Final = 60
TOTAL_SECONDS: Final = 360
# One at a time, a list of this size does not fit the budget: a check takes about 11 seconds.
WORKERS: Final = 8


class Subject(TypedDict):
    name: str
    digest: str


Runner = Callable[[list[str]], int]


def run_verify(argv: list[str]) -> int:
    # The verifier's output goes to stderr: stdout carries only the list.
    return subprocess.run(argv, stdout=sys.stderr, check=False, timeout=CALL_SECONDS).returncode


def is_attested(subject: Subject, run: Runner) -> bool:
    """True only when both verifications exit 0. Anything else, including an error, is False."""
    ref = f"{MIRROR}/{subject['name']}@{subject['digest']}"
    try:
        return all(run(["sh", VERIFY, ref, REPO, SIGNER, *flags]) == 0 for flags in PATHS)
    except (OSError, subprocess.SubprocessError) as error:
        print(f"could not check {ref}: {error}", file=sys.stderr)
        return False


def unattested(
    subjects: list[Subject], run: Runner, clock: Callable[[], float] = time.monotonic
) -> list[Subject]:
    """The subjects to attest. Those not reached before the time budget ends are kept."""
    deadline = clock() + TOTAL_SECONDS
    unreached: list[Subject] = []

    def keep(subject: Subject) -> bool:
        if clock() >= deadline:
            unreached.append(subject)
            return True
        return not is_attested(subject, run)

    # The first check runs alone, so that it fills gh's trust-root cache before the rest share it.
    decisions = [keep(s) for s in subjects[:1]]
    with ThreadPoolExecutor(max_workers=WORKERS) as pool:
        decisions += pool.map(keep, subjects[1:])
    if unreached:
        print(f"::warning::{len(unreached)} images not checked in time", file=sys.stderr)
    return [s for s, kept in zip(subjects, decisions, strict=True) if kept]


def main() -> int:
    subjects: list[Subject] = json.load(sys.stdin)
    keep = unattested(subjects, run_verify)
    print(f"{len(keep)} of {len(subjects)} images to attest", file=sys.stderr)
    print(json.dumps(keep, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    sys.exit(main())

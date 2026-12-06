"""Sabotage for the service's refusal of a request that carries no credential.

Each mutant removes the one line of src/service/auth.ts that answers
`unauthenticated` when no issued credential is presented: once in authorizeOwner
and once in authorizeTenant. For each mutant the driver runs the named test in
test/unit/serviceAuth.test.ts and requires it to fail. It then restores the
original file, byte for byte, and requires the same test to pass. A mutant that
leaves the named test green, or a restore that does not pass it, fails the run.

Run from services/provisioning-controller after `pnpm install --frozen-lockfile`:

    python3 sabotage/no_credential_sabotage.py
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path

PACKAGE_ROOT = Path(__file__).resolve().parent.parent
AUTH_FILE = PACKAGE_ROOT / "src" / "service" / "auth.ts"
TEST_FILE = "test/unit/serviceAuth.test.ts"
DESCRIBE = "the real service refuses what the contract says it refuses"
NAMED_TEST = "answers 401 to every operation with no credential"
FULL_NAME = f"{DESCRIBE} {NAMED_TEST}"


class SabotageError(RuntimeError):
    """A step of the proof did not hold."""


@dataclass(frozen=True)
class Mutant:
    """One line of auth.ts replaced: `old` must occur exactly once in the file."""

    name: str
    old: str
    new: str


MUTANTS: tuple[Mutant, ...] = (
    Mutant(
        name="authorizeOwner",
        old=(
            "  if (issued(credentials, ownerHeader) !== undefined) return 'forbidden';\n"
            "  return 'unauthenticated';\n"
            "}"
        ),
        new=(
            "  if (issued(credentials, ownerHeader) !== undefined) return 'forbidden';\n"
            "  return undefined;\n"
            "}"
        ),
    ),
    Mutant(
        name="authorizeTenant",
        old=(
            "    return 'forbidden';\n"
            "  }\n"
            "  return 'unauthenticated';\n"
            "}"
        ),
        new=(
            "    return 'forbidden';\n"
            "  }\n"
            "  return undefined;\n"
            "}"
        ),
    ),
)


def named_status(report: Path) -> str:
    """Runs the named test alone and returns its vitest status: passed or failed."""
    subprocess.run(
        [
            "pnpm",
            "exec",
            "vitest",
            "run",
            TEST_FILE,
            "-t",
            NAMED_TEST,
            "--reporter=json",
            f"--outputFile={report}",
        ],
        cwd=PACKAGE_ROOT,
        check=False,
        capture_output=True,
        text=True,
    )
    try:
        data = json.loads(report.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise SabotageError(f"vitest wrote no readable report at {report}: {error}") from error
    rows = [
        row
        for file_result in data["testResults"]
        for row in file_result["assertionResults"]
        if row["fullName"] == FULL_NAME
    ]
    if len(rows) != 1:
        raise SabotageError(f"expected one run of the named test, saw {len(rows)}")
    status: str = rows[0]["status"]
    return status


def sabotage(mutant: Mutant, report_dir: Path) -> None:
    original = AUTH_FILE.read_bytes()
    text = original.decode("utf-8")
    if text.count(mutant.old) != 1:
        raise SabotageError(
            f"{mutant.name}: the refusal line occurs {text.count(mutant.old)} times in auth.ts, not once"
        )
    red = ""
    try:
        AUTH_FILE.write_bytes(text.replace(mutant.old, mutant.new).encode("utf-8"))
        red = named_status(report_dir / f"{mutant.name}-red.json")
    finally:
        AUTH_FILE.write_bytes(original)
    if red != "failed":
        raise SabotageError(
            f"{mutant.name}: with the refusal removed the named test is {red!r}, not 'failed'"
        )
    if AUTH_FILE.read_bytes() != original:
        raise SabotageError(f"{mutant.name}: auth.ts was not restored byte for byte")
    green = named_status(report_dir / f"{mutant.name}-green.json")
    if green != "passed":
        raise SabotageError(f"{mutant.name}: restored, the named test is {green!r}, not 'passed'")
    print(f"{mutant.name}: red with the refusal removed, then green once restored")


def main() -> int:
    try:
        with tempfile.TemporaryDirectory() as tmp:
            for mutant in MUTANTS:
                sabotage(mutant, Path(tmp))
    except SabotageError as error:
        print(f"no-credential sabotage: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

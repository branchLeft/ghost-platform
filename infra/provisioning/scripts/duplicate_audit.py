"""The duplicate audit. Counts the (email, recipient) pairs above one in a
tenant's Ghost database: a recipient who holds more than one delivery row for
the same email, which is what a double send leaves behind.

It reports counts only, never an address, a member id or any row content. An
unreadable database, a query that fails, or output it cannot read is an error,
never a zero. See duplicate_audit.md.
"""

from __future__ import annotations

import dataclasses
import pathlib
import re
import subprocess
import sys
from collections.abc import Callable
from typing import Any

# `-I` drops the script's own directory from the import path; the sibling this
# imports by name is put back explicitly, from this file's resolved location.
_HERE = str(pathlib.Path(__file__).resolve().parent)
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import restore_drill as rd

Runner = Callable[..., subprocess.CompletedProcess[Any]]


class DuplicateAuditError(rd.DrillError):
    """The audit could not run, so it cannot say whether duplicates exist."""


class DuplicatesFoundError(rd.DrillError):
    """The audited database holds at least one (email, recipient) pair above one."""


# Two integers, tab-separated, with -N -B: every delivery row, then the number
# of (email, recipient) pairs whose delivery rows number more than one.
DUPLICATE_AUDIT_QUERY = (
    "SELECT (SELECT COUNT(*) FROM email_recipients), "
    "(SELECT COUNT(*) FROM (SELECT 1 FROM email_recipients "
    "GROUP BY email_id, member_id HAVING COUNT(*) > 1) AS duplicate_pairs);"
)

_COUNT = re.compile(r"[0-9]+")


@dataclasses.dataclass(frozen=True)
class DuplicateCounts:
    """What the audit found. Integers only, so nothing personal can leave here."""

    recipient_rows: int
    duplicate_pairs: int

    def lines(self) -> list[str]:
        return [
            f"duplicate_audit: recipient_rows={self.recipient_rows} duplicate_pairs={self.duplicate_pairs}",
        ]


def parse_counts(stdout: str) -> DuplicateCounts:
    """Reads the audit's output strictly. Anything but two whole non-negative
    integers is an error: an empty or NULL answer is never read as zero. The
    output is not echoed, so a malformed row cannot reach a log."""
    fields = stdout.rstrip("\n").split("\t")
    if len(fields) != 2 or not all(_COUNT.fullmatch(field) for field in fields):
        raise DuplicateAuditError(f"the audit's output was not two counts ({len(fields)} fields read)")
    return DuplicateCounts(recipient_rows=int(fields[0]), duplicate_pairs=int(fields[1]))


def run_audit(*, run: Runner, host: str, password: str, database: str) -> DuplicateCounts:
    """Runs the audit against one database on one host. Read-only. Raises
    DuplicateAuditError whenever the count cannot be read for certain."""
    try:
        result = run(
            ["mysql", "--host", host, "--user", "root", "--database", database, "-N", "-B",
             "-e", DUPLICATE_AUDIT_QUERY],
            env={"MYSQL_PWD": password}, capture_output=True, text=True, check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise DuplicateAuditError(f"the duplicate audit could not run: {type(exc).__name__}") from exc
    if result.returncode != 0:
        detail = (result.stderr or "").strip() or "mysql exited nonzero"
        raise DuplicateAuditError(f"the duplicate audit could not read {database}: {detail}")
    return parse_counts(result.stdout or "")


def refuse_on_duplicates(counts: DuplicateCounts) -> None:
    """A swap is refused while any (email, recipient) pair is above one."""
    if counts.duplicate_pairs > 0:
        raise DuplicatesFoundError(
            f"the scratch copy holds {counts.duplicate_pairs} (email, recipient) pair(s) above one; "
            "the swap is refused"
        )


def check_scratch_copy(*, run: Runner, host: str, password: str, database: str) -> DuplicateCounts:
    """The pre-flight's duplicate step: audits, then refuses on any duplicate.
    Raises DuplicateAuditError or DuplicatesFoundError; returns the counts only
    when the copy is clean."""
    counts = run_audit(run=run, host=host, password=password, database=database)
    refuse_on_duplicates(counts)
    return counts

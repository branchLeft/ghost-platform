"""Unit tests for duplicate_audit.py. The database is a fake runner that returns
what mysql would print, so no server and no tenant data are involved. The
counting SQL is exercised for real by test_scratch_preflight.py, whose gate
restores a miniature schema and runs the audit against it."""

from __future__ import annotations

import pathlib
import subprocess
import sys
import unittest
from typing import Any

_HERE = str(pathlib.Path(__file__).resolve().parent)
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

import duplicate_audit as da
import restore_drill as rd

PASSWORD = "not-a-real-password"


def completed(stdout: str = "", stderr: str = "", returncode: int = 0) -> subprocess.CompletedProcess[Any]:
    return subprocess.CompletedProcess(args=[], returncode=returncode, stdout=stdout, stderr=stderr)


class FakeMysql:
    """Records every call and answers with one fixed result."""

    def __init__(self, result: subprocess.CompletedProcess[Any] | Exception) -> None:
        self.result = result
        self.calls: list[tuple[list[str], dict[str, str]]] = []

    def __call__(self, argv: Any, **kwargs: Any) -> subprocess.CompletedProcess[Any]:
        self.calls.append((list(argv), dict(kwargs.get("env") or {})))
        if isinstance(self.result, Exception):
            raise self.result
        return self.result


def audit(fake: FakeMysql) -> da.DuplicateCounts:
    return da.run_audit(run=fake, host="scratch-host", password=PASSWORD, database="ghost_blog")


class ParseCounts(unittest.TestCase):
    def test_two_counts_are_read(self) -> None:
        self.assertEqual(da.parse_counts("12\t3\n"), da.DuplicateCounts(recipient_rows=12, duplicate_pairs=3))

    def test_zero_duplicates_is_a_real_zero_from_a_readable_database(self) -> None:
        self.assertEqual(da.parse_counts("5\t0\n").duplicate_pairs, 0)

    def test_an_empty_answer_is_an_error_never_zero(self) -> None:
        for bad in ("", "\n"):
            with self.subTest(stdout=bad), self.assertRaises(da.DuplicateAuditError):
                da.parse_counts(bad)

    def test_a_null_or_non_numeric_field_is_an_error(self) -> None:
        for bad in ("NULL\t0\n", "1\tNULL\n", "x\t0\n", "-1\t0\n", "1.5\t0\n", " 1\t0\n"):
            with self.subTest(stdout=bad), self.assertRaises(da.DuplicateAuditError):
                da.parse_counts(bad)

    def test_the_wrong_number_of_fields_is_an_error(self) -> None:
        for bad in ("1\n", "1\t2\t3\n"):
            with self.subTest(stdout=bad), self.assertRaises(da.DuplicateAuditError):
                da.parse_counts(bad)


class RunAudit(unittest.TestCase):
    def test_counts_are_returned_from_the_query(self) -> None:
        fake = FakeMysql(completed("9\t2\n"))
        self.assertEqual(audit(fake), da.DuplicateCounts(recipient_rows=9, duplicate_pairs=2))

    def test_a_failing_query_is_an_error_and_its_output_is_not_trusted(self) -> None:
        fake = FakeMysql(completed("0\t0\n", stderr="ERROR 1146: Table 'email_recipients' doesn't exist", returncode=1))
        with self.assertRaises(da.DuplicateAuditError) as ctx:
            audit(fake)
        self.assertIn("doesn't exist", str(ctx.exception))

    def test_a_runner_that_cannot_start_is_an_error(self) -> None:
        with self.assertRaises(da.DuplicateAuditError):
            audit(FakeMysql(OSError("docker missing")))

    def test_the_password_crosses_as_an_environment_value_never_argv(self) -> None:
        fake = FakeMysql(completed("1\t0\n"))
        audit(fake)
        argv, env = fake.calls[0]
        self.assertEqual(env, {"MYSQL_PWD": PASSWORD})
        self.assertNotIn(PASSWORD, " ".join(argv))

    def test_the_query_is_read_only(self) -> None:
        upper = da.DUPLICATE_AUDIT_QUERY.upper()
        for verb in ("INSERT", "UPDATE", "DELETE", "DROP", "ALTER", "TRUNCATE", "CREATE"):
            self.assertNotIn(verb, upper)

    def test_the_query_selects_no_address_or_member_content(self) -> None:
        self.assertNotIn("email`", da.DUPLICATE_AUDIT_QUERY.lower())
        self.assertNotIn("SELECT email ", da.DUPLICATE_AUDIT_QUERY)
        self.assertNotIn("SELECT *", da.DUPLICATE_AUDIT_QUERY)


class Refusal(unittest.TestCase):
    def test_a_copy_with_a_duplicate_pair_is_refused(self) -> None:
        fake = FakeMysql(completed("7\t1\n"))
        with self.assertRaises(da.DuplicatesFoundError) as ctx:
            da.check_scratch_copy(run=fake, host="h", password=PASSWORD, database="d")
        self.assertIn("1 (email, recipient) pair", str(ctx.exception))

    def test_a_clean_copy_passes_with_its_counts(self) -> None:
        fake = FakeMysql(completed("7\t0\n"))
        counts = da.check_scratch_copy(run=fake, host="h", password=PASSWORD, database="d")
        self.assertEqual(counts.duplicate_pairs, 0)

    def test_an_audit_that_cannot_run_refuses_rather_than_passing(self) -> None:
        fake = FakeMysql(completed("", stderr="ERROR 2002", returncode=1))
        with self.assertRaises(rd.DrillError):
            da.check_scratch_copy(run=fake, host="h", password=PASSWORD, database="d")


class CountsOnly(unittest.TestCase):
    def test_the_report_lines_carry_integers_and_no_row_content(self) -> None:
        lines = da.DuplicateCounts(recipient_rows=40, duplicate_pairs=2).lines()
        self.assertEqual(lines, ["duplicate_audit: recipient_rows=40 duplicate_pairs=2"])
        self.assertNotIn("@", "".join(lines))


if __name__ == "__main__":
    unittest.main()

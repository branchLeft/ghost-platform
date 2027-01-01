"""The skip rule: only a verified attestation is skipped."""

from __future__ import annotations

import subprocess
import unittest

from unattested_subjects import TOTAL_SECONDS, Runner, Subject, unattested

SUBJECT: Subject = {"name": "caddy", "digest": "sha256:" + "a" * 64}


def exits(oci: int, api: int) -> Runner:
    return lambda argv: oci if argv[-1] == "--bundle-from-oci" else api


def raising(error: Exception) -> Runner:
    def run(argv: list[str]) -> int:
        raise error

    return run


class SkipConditionTests(unittest.TestCase):
    def test_present_is_skipped(self) -> None:
        self.assertEqual(unattested([SUBJECT], exits(0, 0)), [])

    def test_absent_is_attested(self) -> None:
        self.assertEqual(unattested([SUBJECT], exits(1, 1)), [SUBJECT])

    def test_present_on_one_path_only_is_attested(self) -> None:
        self.assertEqual(unattested([SUBJECT], exits(1, 0)), [SUBJECT])
        self.assertEqual(unattested([SUBJECT], exits(0, 1)), [SUBJECT])

    def test_unreadable_is_attested(self) -> None:
        errors = (OSError("no sh"), subprocess.TimeoutExpired("gh", 60))
        for error in errors:
            with self.subTest(error=error):
                self.assertEqual(unattested([SUBJECT], raising(error)), [SUBJECT])

    def test_past_the_time_budget_is_attested_unchecked(self) -> None:
        ticks = iter([0.0, float(TOTAL_SECONDS)])
        self.assertEqual(unattested([SUBJECT], exits(0, 0), lambda: next(ticks)), [SUBJECT])

    def test_each_subject_is_decided_on_its_own(self) -> None:
        other: Subject = {"name": "alpine", "digest": "sha256:" + "b" * 64}
        run: Runner = lambda argv: 1 if "/alpine@" in argv[2] else 0
        self.assertEqual(unattested([SUBJECT, other], run), [other])


if __name__ == "__main__":
    unittest.main()

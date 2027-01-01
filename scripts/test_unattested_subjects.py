"""The skip rule: only a verified attestation is skipped."""

from __future__ import annotations

import math
import subprocess
import threading
import time
import unittest

from unattested_subjects import TOTAL_SECONDS, WORKERS, Runner, Subject, unattested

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

    def test_a_full_list_fits_the_time_budget(self) -> None:
        images, seconds_each = 100, 12
        self.assertLess(math.ceil(images / WORKERS) * seconds_each, TOTAL_SECONDS)

    def test_images_are_checked_side_by_side(self) -> None:
        subjects: list[Subject] = [
            {"name": f"image{n}", "digest": "sha256:" + "c" * 64} for n in range(47)
        ]
        lock = threading.Lock()
        running: list[int] = [0, 0]  # now, peak

        def run(argv: list[str]) -> int:
            with lock:
                running[0] += 1
                running[1] = max(running)
            time.sleep(0.02)
            with lock:
                running[0] -= 1
            return 0

        self.assertEqual(unattested(subjects, run), [])
        self.assertEqual(running[1], WORKERS)


if __name__ == "__main__":
    unittest.main()

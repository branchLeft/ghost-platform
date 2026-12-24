"""Tests for the promotion from-version: only a promoted release is a baseline."""

from __future__ import annotations

import unittest
from typing import Any

from promote_baseline import RecordUnreadable, decide, last_promoted, version_of_pin

PIN = "ARG GHOST_BASE=ghost:6.85.0-alpine@sha256:" + "a" * 64


def run(conclusion: str, title: str) -> dict[str, Any]:
    return {"conclusion": conclusion, "displayTitle": title}


class LastPromotedTests(unittest.TestCase):
    def test_no_record_means_no_baseline(self) -> None:
        self.assertIsNone(last_promoted([]))

    def test_newest_successful_record_is_the_baseline(self) -> None:
        runs = [run("success", "Promote candidate v6.84.0"), run("success", "Promote candidate v6.83.0")]
        self.assertEqual(last_promoted(runs), "v6.84.0")

    def test_failed_promotion_is_skipped(self) -> None:
        # An errored promotion is not a baseline; a held one concludes success and is.
        runs = [run("failure", "Promote candidate v6.85.0"), run("success", "Promote candidate v6.84.0")]
        self.assertEqual(last_promoted(runs), "v6.84.0")

    def test_unreadable_successful_record_fails_closed(self) -> None:
        with self.assertRaises(RecordUnreadable):
            last_promoted([run("success", "Promote candidate")])

    def test_unreadable_newest_success_is_not_skipped_past(self) -> None:
        runs = [run("success", "Promote candidate"), run("success", "Promote candidate v6.84.0")]
        with self.assertRaises(RecordUnreadable):
            last_promoted(runs)


class DecideTests(unittest.TestCase):
    def test_failed_candidate_is_classified_from_the_promoted_release(self) -> None:
        # v6.85.0 was never promoted, so v6.86.0 is classified from v6.84.0 and covers both.
        runs = [run("failure", "Promote candidate v6.85.0"), run("success", "Promote candidate v6.84.0")]
        decision = decide("v6.86.0", last_promoted(runs))
        assert decision is not None
        self.assertTrue(decision.changed)
        self.assertEqual(decision.from_version, "v6.84.0")
        self.assertEqual(decision.to_version, "v6.86.0")

    def test_failed_candidate_can_be_tried_again(self) -> None:
        runs = [run("success", "Promote candidate v6.84.0")]
        decision = decide("v6.85.0", last_promoted(runs))
        assert decision is not None
        self.assertTrue(decision.changed)
        self.assertEqual(decision.from_version, "v6.84.0")

    def test_head_already_promoted_starts_nothing(self) -> None:
        decision = decide("v6.84.0", last_promoted([run("success", "Promote candidate v6.84.0")]))
        assert decision is not None
        self.assertFalse(decision.changed)

    def test_nothing_promoted_dispatches_nothing(self) -> None:
        self.assertIsNone(decide("v6.84.0", None))


class PinTests(unittest.TestCase):
    def test_pin_reads_the_release_tag(self) -> None:
        self.assertEqual(version_of_pin(PIN), "v6.85.0")

    def test_malformed_pin_fails_closed(self) -> None:
        with self.assertRaises(RecordUnreadable):
            version_of_pin("ARG GHOST_BASE=ghost:6.85.0-alpine")


if __name__ == "__main__":
    unittest.main()

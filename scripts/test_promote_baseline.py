"""Tests for the promotion from-version: only a trigger-dispatched promotion on main is a baseline."""

from __future__ import annotations

import unittest
from typing import Any

from promote_baseline import SEED_FROM_VERSION, RecordUnreadable, decide, last_promoted, resolve, version_of_pin

PIN = "ARG GHOST_BASE=ghost:6.86.0-alpine@sha256:" + "a" * 64


def run(conclusion: str, title: str, branch: str = "main") -> dict[str, Any]:
    return {"conclusion": conclusion, "displayTitle": title, "headBranch": branch}


def titled(version: str, conclusion: str = "success") -> dict[str, Any]:
    return run(conclusion, f"Promote candidate {version} [promote-candidate-trigger]")


class LastPromotedTests(unittest.TestCase):
    def test_no_record_means_no_baseline(self) -> None:
        self.assertIsNone(last_promoted([]))

    def test_newest_trigger_success_is_the_baseline(self) -> None:
        self.assertEqual(last_promoted([titled("v6.84.0"), titled("v6.83.0")]), "v6.84.0")

    def test_failed_promotion_is_skipped(self) -> None:
        self.assertEqual(last_promoted([titled("v6.85.0", "failure"), titled("v6.84.0")]), "v6.84.0")

    def test_hand_dispatch_is_never_a_baseline(self) -> None:
        # A hand dispatch with any from/to carries origin by-hand, so it does not qualify.
        hand = run("success", "Promote candidate v6.84.0 [by-hand]")
        self.assertIsNone(last_promoted([hand]))

    def test_hand_dispatch_does_not_hide_a_trigger_run(self) -> None:
        hand = run("success", "Promote candidate v6.85.0 [by-hand]")
        self.assertEqual(last_promoted([hand, titled("v6.84.0")]), "v6.84.0")

    def test_run_on_another_branch_is_never_a_baseline(self) -> None:
        self.assertIsNone(last_promoted([run("success", "Promote candidate v6.84.0 [promote-candidate-trigger]", "feature")]))

    def test_untitled_success_from_before_the_title_is_skipped(self) -> None:
        self.assertIsNone(last_promoted([run("success", "Promote candidate")]))


class ResolveTests(unittest.TestCase):
    def test_seed_is_v6_85_0(self) -> None:
        self.assertEqual(SEED_FROM_VERSION, "v6.85.0")

    def test_no_titled_run_uses_the_seed_as_baseline(self) -> None:
        decision = resolve(PIN, [run("success", "Promote candidate")])
        self.assertTrue(decision.changed)
        self.assertEqual(decision.from_version, "v6.85.0")
        self.assertEqual(decision.to_version, "v6.86.0")

    def test_no_titled_run_and_head_is_the_seed_starts_nothing(self) -> None:
        decision = resolve(PIN.replace("6.86.0", "6.85.0"), [])
        self.assertFalse(decision.changed)

    def test_errored_promotion_in_the_window_is_not_skipped(self) -> None:
        # Review fault: an errored promotion with no titled success must not hide the candidate.
        decision = resolve(PIN, [titled("v6.86.0", "failure")])
        self.assertTrue(decision.changed)
        self.assertEqual(decision.from_version, "v6.85.0")

    def test_titled_run_overrides_the_seed(self) -> None:
        decision = resolve(PIN, [titled("v6.84.0")])
        self.assertEqual(decision.from_version, "v6.84.0")

    def test_failed_candidate_is_classified_from_the_promoted_release(self) -> None:
        decision = decide("v6.86.0", last_promoted([titled("v6.85.0", "failure"), titled("v6.84.0")]))
        self.assertEqual((decision.from_version, decision.to_version), ("v6.84.0", "v6.86.0"))

    def test_head_already_promoted_starts_nothing(self) -> None:
        decision = decide("v6.84.0", last_promoted([titled("v6.84.0")]))
        self.assertFalse(decision.changed)

    def test_malformed_pin_fails_closed(self) -> None:
        with self.assertRaises(RecordUnreadable):
            resolve("ARG GHOST_BASE=ghost:6.85.0-alpine", [])


class PinTests(unittest.TestCase):
    def test_pin_reads_the_release_tag(self) -> None:
        self.assertEqual(version_of_pin(PIN), "v6.86.0")

    def test_malformed_pin_fails_closed(self) -> None:
        with self.assertRaises(RecordUnreadable):
            version_of_pin("ARG GHOST_BASE=ghost:6.85.0-alpine")


if __name__ == "__main__":
    unittest.main()

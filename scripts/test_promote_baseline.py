"""Tests for the promotion from-version: only a trigger-dispatched promotion on main is a baseline."""

from __future__ import annotations

import unittest
from typing import Any

from promote_baseline import RecordUnreadable, decide, decide_from_pin, last_promoted, resolve, version_of_pin

PIN = "ARG GHOST_BASE=ghost:6.85.0-alpine@sha256:" + "a" * 64
OLD_PIN = "ARG GHOST_BASE=ghost:6.84.0-alpine@sha256:" + "b" * 64


def run(conclusion: str, title: str, branch: str = "main") -> dict[str, Any]:
    return {"conclusion": conclusion, "displayTitle": title, "headBranch": branch}


def titled(version: str, conclusion: str = "success") -> dict[str, Any]:
    return run(conclusion, f"Promote candidate {version} [promote-candidate-trigger]")


def no_read(sha: str) -> str:
    raise AssertionError(f"pin_at must not be read (got {sha})")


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
    def test_no_qualifying_titled_run_falls_back_to_last_trigger_pin(self) -> None:
        # High: a repository with only untitled history must not fail closed forever.
        decision = resolve(PIN, [run("success", "Promote candidate")], "abc123", lambda sha: OLD_PIN)
        assert decision is not None
        self.assertTrue(decision.changed)
        self.assertEqual(decision.from_version, "v6.84.0")
        self.assertEqual(decision.to_version, "v6.85.0")

    def test_fallback_unchanged_pin_starts_nothing(self) -> None:
        decision = resolve(PIN, [], "abc123", lambda sha: PIN)
        assert decision is not None
        self.assertFalse(decision.changed)

    def test_no_trigger_run_and_no_titled_run_dispatches_nothing(self) -> None:
        self.assertIsNone(resolve(PIN, [], "", no_read))

    def test_titled_run_is_used_without_reading_the_pin(self) -> None:
        decision = resolve(PIN, [titled("v6.84.0")], "abc123", no_read)
        assert decision is not None
        self.assertEqual(decision.from_version, "v6.84.0")

    def test_unreadable_fallback_pin_fails_closed(self) -> None:
        with self.assertRaises(RecordUnreadable):
            resolve(PIN, [], "abc123", lambda sha: "ARG GHOST_BASE=ghost:6.84.0-alpine")

    def test_failed_candidate_is_classified_from_the_promoted_release(self) -> None:
        decision = decide("v6.86.0", last_promoted([titled("v6.85.0", "failure"), titled("v6.84.0")]))
        assert decision is not None
        self.assertEqual((decision.from_version, decision.to_version), ("v6.84.0", "v6.86.0"))

    def test_head_already_promoted_starts_nothing(self) -> None:
        decision = decide("v6.84.0", last_promoted([titled("v6.84.0")]))
        assert decision is not None
        self.assertFalse(decision.changed)

    def test_pin_decision_reads_both_pins(self) -> None:
        decision = decide_from_pin(PIN, OLD_PIN)
        self.assertTrue(decision.changed)


class PinTests(unittest.TestCase):
    def test_pin_reads_the_release_tag(self) -> None:
        self.assertEqual(version_of_pin(PIN), "v6.85.0")

    def test_malformed_pin_fails_closed(self) -> None:
        with self.assertRaises(RecordUnreadable):
            version_of_pin("ARG GHOST_BASE=ghost:6.85.0-alpine")


if __name__ == "__main__":
    unittest.main()

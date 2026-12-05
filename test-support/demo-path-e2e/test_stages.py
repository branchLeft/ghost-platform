"""Each built stage against an in-memory edge: green on a sound one, red on each fault the sabotage makes."""

from __future__ import annotations

import unittest

from demo_path_e2e.report import Outcome
from demo_path_e2e.runner import run_stages
from demo_path_e2e.stages import STAGES
from test_support import FakeEdge


def outcomes(edge: FakeEdge) -> dict[str, Outcome]:
    return {r.stage_id: r.outcome for r in run_stages(STAGES, edge).results}


class StagesAgainstAFakeEdge(unittest.TestCase):
    def test_a_sound_edge_passes_every_built_stage(self) -> None:
        got = outcomes(FakeEdge())
        self.assertEqual(Outcome.PASSED, got["gated-read"])
        self.assertEqual(Outcome.PASSED, got["recycle"])

    def test_a_hash_that_is_not_the_issued_passphrases_is_red_at_gated_read_only(self) -> None:
        got = outcomes(FakeEdge(wrong_hash=True))
        self.assertEqual(Outcome.FAILED, got["gated-read"])
        self.assertEqual(Outcome.NOT_RUN, got["recycle"])

    def test_an_ungated_admin_area_is_red_at_gated_read_only(self) -> None:
        got = outcomes(FakeEdge(exempt_ghost=True))
        self.assertEqual(Outcome.FAILED, got["gated-read"])
        self.assertEqual(Outcome.NOT_RUN, got["recycle"])

    def test_a_recycle_that_keeps_the_hash_is_red_at_recycle_only(self) -> None:
        got = outcomes(FakeEdge(keep_hash_on_recycle=True))
        self.assertEqual(Outcome.PASSED, got["gated-read"])
        self.assertEqual(Outcome.FAILED, got["recycle"])

    def test_a_recycle_that_leaves_residue_is_red_at_recycle_only(self) -> None:
        got = outcomes(FakeEdge(residue_kept=True))
        self.assertEqual(Outcome.PASSED, got["gated-read"])
        self.assertEqual(Outcome.FAILED, got["recycle"])

    def test_a_recycle_that_keeps_mail_is_red_at_recycle_only(self) -> None:
        got = outcomes(FakeEdge(mail_kept=True))
        self.assertEqual(Outcome.PASSED, got["gated-read"])
        self.assertEqual(Outcome.FAILED, got["recycle"])

    def test_residue_and_mail_failures_name_what_was_left(self) -> None:
        residue = run_stages(STAGES, FakeEdge(residue_kept=True))
        mail = run_stages(STAGES, FakeEdge(mail_kept=True))
        residue_detail = next(r for r in residue.results if r.stage_id == "recycle").detail
        mail_detail = next(r for r in mail.results if r.stage_id == "recycle").detail
        self.assertIn("colour-b/data/ghost.db", residue_detail)
        self.assertIn("unsent.json", mail_detail)

    def test_the_failure_names_what_was_seen(self) -> None:
        report = run_stages(STAGES, FakeEdge(keep_hash_on_recycle=True))
        failed = next(r for r in report.results if r.outcome is Outcome.FAILED)
        self.assertIn("outgoing passphrase after the recycle", failed.detail)
        self.assertIn("saw 303", failed.detail)

    def test_a_landing_page_not_served_is_red_at_landing_only(self) -> None:
        got = outcomes(FakeEdge(landing_not_served=True))
        self.assertEqual(Outcome.FAILED, got["landing"])
        self.assertEqual(Outcome.NOT_RUN, got["gated-read"])
        self.assertEqual(Outcome.NOT_RUN, got["recycle"])

    def test_the_landing_passes_on_a_sound_edge(self) -> None:
        self.assertEqual(Outcome.PASSED, outcomes(FakeEdge())["landing"])

    def test_the_arrival_passes_on_a_sound_edge(self) -> None:
        self.assertEqual(Outcome.PASSED, outcomes(FakeEdge())["arrival"])

    def test_a_reusable_arrival_link_is_red_at_arrival_only(self) -> None:
        got = outcomes(FakeEdge(token_reusable=True))
        self.assertEqual(Outcome.FAILED, got["arrival"])
        self.assertEqual(Outcome.NOT_RUN, got["gated-read"])
        self.assertEqual(Outcome.NOT_RUN, got["recycle"])

    def test_a_reused_arrival_link_names_the_replay(self) -> None:
        report = run_stages(STAGES, FakeEdge(token_reusable=True))
        failed = next(r for r in report.results if r.outcome is Outcome.FAILED)
        self.assertIn("a replayed arrival form", failed.detail)
        self.assertIn("saw 303", failed.detail)

    def test_a_passphrase_in_the_arrival_link_is_red_at_arrival_only(self) -> None:
        got = outcomes(FakeEdge(passphrase_in_url=True))
        self.assertEqual(Outcome.FAILED, got["arrival"])
        self.assertEqual(Outcome.NOT_RUN, got["gated-read"])

    def test_a_broken_mail_path_that_still_says_ready_is_red_at_arrival_only(self) -> None:
        got = outcomes(FakeEdge(mail_broken=True))
        self.assertEqual(Outcome.FAILED, got["arrival"])
        self.assertEqual(Outcome.NOT_RUN, got["gated-read"])
        report = run_stages(STAGES, FakeEdge(mail_broken=True))
        failed = next(r for r in report.results if r.outcome is Outcome.FAILED)
        self.assertIn("the arrival link with the mail path down", failed.detail)

    def test_a_sound_run_is_green_and_not_complete_while_stages_are_pending(self) -> None:
        report = run_stages(STAGES, FakeEdge())
        self.assertTrue(report.green)
        self.assertFalse(report.complete)


if __name__ == "__main__":
    unittest.main()

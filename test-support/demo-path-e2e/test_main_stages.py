"""The CLI's --stages selector: only the named stages, in path order, and a bad list is refused."""

from __future__ import annotations

import unittest

from demo_path_e2e.__main__ import select_stages
from demo_path_e2e.stages import STAGES


class SelectStages(unittest.TestCase):
    def test_landing_only(self) -> None:
        self.assertEqual([s.stage_id for s in select_stages("landing")], ["landing"])

    def test_path_order_is_kept_whatever_the_list_order(self) -> None:
        ids = [s.stage_id for s in select_stages("gated-read, landing")]
        self.assertEqual(ids, [s.stage_id for s in STAGES if s.stage_id in ("landing", "gated-read")])

    def test_unknown_stage_is_refused(self) -> None:
        with self.assertRaises(SystemExit):
            select_stages("landing,nonsense")

    def test_empty_list_is_refused(self) -> None:
        with self.assertRaises(SystemExit):
            select_stages(" , ")


if __name__ == "__main__":
    unittest.main()

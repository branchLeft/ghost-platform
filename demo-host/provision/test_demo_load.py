#!/usr/bin/env python3
"""Unit tests for demo_load: a host off the list, a rate over its cap, a
duration over its cap, a slot not in production mode, and a dry run that sends
nothing each refuse or behave as the plan says. Uses only a fake sender."""

from __future__ import annotations

import contextlib
import io
import json
import os
import tempfile
import unittest

import demo_load as dl
from render_slot_sudoers import SLOT_NAMES

HOST = dl.ALLOWED_HOSTS[0]
ALL_PRODUCTION = {slot: "production" for slot in SLOT_NAMES}


class FakeSender:
    def __init__(self, status: int = 200) -> None:
        self.status = status
        self.calls: list[str] = []

    def __call__(self, url: str) -> int:
        self.calls.append(url)
        return self.status


def no_sleep(_seconds: float) -> None:
    return None


def fake_clock() -> float:
    return 0.0


class PlanTests(unittest.TestCase):
    def test_a_host_off_the_list_is_refused(self) -> None:
        with self.assertRaisesRegex(dl.DemoLoadRefused, "not on the demo host list"):
            dl.build_plan("example.com")

    def test_a_rate_over_the_cap_is_refused(self) -> None:
        with self.assertRaisesRegex(dl.DemoLoadRefused, "rate 5 is outside"):
            dl.build_plan(HOST, rate=dl.MAX_RATE_PER_SECOND + 1)

    def test_a_duration_over_the_cap_is_refused(self) -> None:
        with self.assertRaisesRegex(dl.DemoLoadRefused, "duration 301s is outside"):
            dl.build_plan(HOST, duration=dl.MAX_DURATION_SECONDS + 1)

    def test_a_zero_or_negative_rate_is_refused(self) -> None:
        with self.assertRaises(dl.DemoLoadRefused):
            dl.build_plan(HOST, rate=0)

    def test_the_planned_figures_are_within_the_caps(self) -> None:
        plan = dl.build_plan(HOST)
        self.assertEqual(plan.rate, dl.PLANNED_RATE_PER_SECOND)
        self.assertEqual(plan.duration, dl.PLANNED_DURATION_SECONDS)
        self.assertLessEqual(plan.rate, dl.MAX_RATE_PER_SECOND)
        self.assertLessEqual(plan.duration, dl.MAX_DURATION_SECONDS)

    def test_main_refuses_an_argument_over_the_cap(self) -> None:
        sender = FakeSender()
        with contextlib.redirect_stderr(io.StringIO()):
            code = dl.main(["--host", HOST, "--rate", "50"], send=sender, sleep=no_sleep)
        self.assertNotEqual(code, 0)
        self.assertEqual(sender.calls, [])


class DryRunTests(unittest.TestCase):
    def test_a_dry_run_sends_nothing_and_prints_the_plan(self) -> None:
        sender = FakeSender()
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = dl.main(["--host", HOST], send=sender, sleep=no_sleep)
        self.assertEqual(code, 0)
        self.assertEqual(sender.calls, [])
        self.assertIn("dry run: nothing was sent", out.getvalue())
        self.assertIn(f"https://{HOST}/start", out.getvalue())


class ProductionModeTests(unittest.TestCase):
    def test_every_slot_in_production_passes(self) -> None:
        dl.check_production_mode(ALL_PRODUCTION)

    def test_a_slot_in_development_mode_is_refused_and_named(self) -> None:
        modes = {**ALL_PRODUCTION, "3": "development"}
        with self.assertRaisesRegex(dl.DemoLoadRefused, "slot 3: NODE_ENV is 'development'"):
            dl.check_production_mode(modes)

    def test_a_slot_not_reported_is_refused(self) -> None:
        modes = {k: v for k, v in ALL_PRODUCTION.items() if k != "6"}
        with self.assertRaisesRegex(dl.DemoLoadRefused, "slot 6: no NODE_ENV reported"):
            dl.check_production_mode(modes)

    def test_send_is_refused_without_a_modes_file(self) -> None:
        sender = FakeSender()
        with contextlib.redirect_stderr(io.StringIO()):
            code = dl.main(["--host", HOST, "--send"], send=sender, sleep=no_sleep)
        self.assertEqual(code, 2)
        self.assertEqual(sender.calls, [])

    def test_send_is_refused_when_a_slot_is_in_development_mode(self) -> None:
        sender = FakeSender()
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "modes.json")
            with open(path, "w", encoding="utf-8") as handle:
                json.dump({**ALL_PRODUCTION, "0": "development"}, handle)
            with contextlib.redirect_stderr(io.StringIO()) as err:
                code = dl.main(["--host", HOST, "--send", "--modes-json", path], send=sender, sleep=no_sleep)
        self.assertEqual(code, 2)
        self.assertIn("slot 0", err.getvalue())
        self.assertEqual(sender.calls, [])


class RunTests(unittest.TestCase):
    def test_a_clean_run_passes_and_sends_every_request(self) -> None:
        plan = dl.build_plan(HOST, rate=1, duration=5)
        sender = FakeSender(200)
        result = dl.run_plan(plan, sender, fake_clock, no_sleep)
        self.assertEqual(result.sent, 5)
        self.assertEqual(len(sender.calls), 5)
        self.assertTrue(result.passes())

    def test_consecutive_failures_stop_the_run_early(self) -> None:
        plan = dl.build_plan(HOST, rate=1, duration=60)
        sender = FakeSender(503)
        result = dl.run_plan(plan, sender, fake_clock, no_sleep)
        self.assertTrue(result.stopped_early)
        self.assertEqual(len(sender.calls), dl.MAX_CONSECUTIVE_ERRORS)
        self.assertFalse(result.passes())

    def test_p95_is_nearest_rank(self) -> None:
        self.assertEqual(dl.p95([float(i) for i in range(1, 21)]), 19.0)
        self.assertEqual(dl.p95([]), 0.0)


if __name__ == "__main__":
    unittest.main()

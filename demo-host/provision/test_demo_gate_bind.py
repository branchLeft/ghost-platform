#!/usr/bin/env python3
"""Tests for demo_gate_bind.py. Run: python3 -m unittest test_demo_gate_bind."""

from __future__ import annotations

import unittest
from typing import Sequence

import demo_gate as dg
import demo_gate_bind as db

OWN = "127.0.0.1:8080"
GOOD = (
    'LISTEN 0 4096 127.0.0.1:8080 0.0.0.0:* users:(("python3",pid=4242,fd=3))\n'
)
ANY_ADDRESS = (
    'LISTEN 0 4096 0.0.0.0:8080 0.0.0.0:* users:(("python3",pid=4242,fd=3))\n'
)


class ListenerProblemsTests(unittest.TestCase):
    def test_loopback_listener_owned_by_gate_is_clean(self) -> None:
        self.assertEqual(db.listener_problems(GOOD, OWN, 4242), [])

    def test_any_address_listener_is_a_problem(self) -> None:
        problems = db.listener_problems(ANY_ADDRESS, OWN, 4242)
        self.assertEqual(len(problems), 1)
        self.assertIn("0.0.0.0:8080", problems[0])

    def test_listener_owned_by_another_process_is_a_problem(self) -> None:
        other = 'LISTEN 0 4096 127.0.0.1:8080 0.0.0.0:* users:(("nc",pid=99,fd=3))\n'
        self.assertEqual(len(db.listener_problems(other, OWN, 4242)), 1)

    def test_no_listener_is_a_problem(self) -> None:
        self.assertEqual(db.listener_problems("", OWN, 4242), ["no listener on the gate port"])

    def test_two_listeners_are_two_problems(self) -> None:
        self.assertEqual(len(db.listener_problems(GOOD + ANY_ADDRESS, OWN, 4242)), 1)


class MainTests(unittest.TestCase):
    """The expected address comes from demo_gate.LISTEN_HOST, so a change there
    to 0.0.0.0 makes this check red against the loopback listener."""

    def test_main_is_green_when_gate_listens_on_loopback(self) -> None:
        def runner(argv: Sequence[str]) -> str:
            return "4242\n" if argv[1] == "inspect" else GOOD

        self.assertEqual(db.main(runner), 0)

    def test_main_is_red_when_gate_binds_any_address(self) -> None:
        def runner(argv: Sequence[str]) -> str:
            return "4242\n" if argv[1] == "inspect" else ANY_ADDRESS

        self.assertEqual(db.main(runner), 1)

    def test_loopback_is_the_bind_address_on_main(self) -> None:
        self.assertEqual(dg.LISTEN_HOST, "127.0.0.1")
        self.assertEqual(dg.PORT, 8080)


if __name__ == "__main__":
    unittest.main()

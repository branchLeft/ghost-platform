"""docker-entrypoint.branchleft.sh: a site whose mail is held also runs no scheduled job.

Runs the real wrapper with a stand-in for the upstream entrypoint, which prints the scheduler
Ghost would be started with. Needs no Docker.
"""

from __future__ import annotations

import os
import subprocess
import tempfile
import unittest
from pathlib import Path

WRAPPER = Path(__file__).resolve().parent.parent / "docker-entrypoint.branchleft.sh"


def start(**env: str) -> subprocess.CompletedProcess[str]:
    with tempfile.TemporaryDirectory() as folder:
        upstream = Path(folder, "docker-entrypoint.sh")
        upstream.write_text('#!/bin/sh\necho "scheduler=${adapters__scheduling__active:-default}"\n')
        upstream.chmod(0o755)
        return subprocess.run(
            ["sh", str(WRAPPER), "true"],
            env={"PATH": f"{folder}{os.pathsep}/usr/bin{os.pathsep}/bin", **env},
            capture_output=True,
            text=True,
            check=True,
        )


def scheduler(**env: str) -> str:
    return start(**env).stdout.strip()


class SchedulerHold(unittest.TestCase):
    def test_held_mail_holds_the_scheduler(self) -> None:
        self.assertEqual(scheduler(mail__transport="stub"), "scheduler=SchedulingDisabled")

    def test_held_mail_wins_over_a_named_scheduler(self) -> None:
        got = scheduler(mail__transport="stub", adapters__scheduling__active="SchedulingDefault")
        self.assertEqual(got, "scheduler=SchedulingDisabled")

    def test_only_a_held_start_says_so(self) -> None:
        self.assertIn("mail is held", start(mail__transport="stub").stderr)
        self.assertEqual(start(mail__transport="SMTP").stderr, "")

    def test_every_other_site_keeps_ghosts_own(self) -> None:
        for env in ({}, {"mail__transport": "SMTP"}, {"mail__transport": ""}):
            with self.subTest(env=env):
                self.assertEqual(scheduler(**env), "scheduler=default")


if __name__ == "__main__":
    unittest.main()

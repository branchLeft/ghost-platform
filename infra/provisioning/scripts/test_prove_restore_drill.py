#!/usr/bin/env python3
"""Static checks on prove-restore-drill.sh: every MySQL call it makes goes
over TCP to the final server, and every container it starts has --init.

The live proof needs Docker and the pinned images, so these checks read the
script text. A MySQL call over the local socket can answer from the official
image's first-boot temporary server (started with --skip-networking) and then
fail with ERROR 2002 once the server restarts. A container without --init
keeps the zombie left by that restart, and `docker rm -f` then refuses."""

from __future__ import annotations

import pathlib
import re
import unittest

SCRIPT = pathlib.Path(__file__).resolve().parent / "prove-restore-drill.sh"


def logical_lines(text: str) -> list[str]:
    """Joins backslash-continued lines, so one shell command is one string."""
    lines: list[str] = []
    pending = ""
    for raw in text.splitlines():
        line = raw.rstrip()
        if line.endswith("\\"):
            pending += line[:-1] + " "
            continue
        lines.append(pending + line)
        pending = ""
    return lines


class ProveRestoreDrillStaticTests(unittest.TestCase):
    def setUp(self) -> None:
        self.lines = logical_lines(SCRIPT.read_text(encoding="utf-8"))

    def test_every_container_the_script_starts_runs_under_an_init(self):
        runs = [line.strip() for line in self.lines if re.search(r"\bdocker run\b", line)]
        self.assertGreaterEqual(len(runs), 5, "the script starts more containers than this check saw")
        missing = [line for line in runs if "--init" not in line]
        self.assertEqual(missing, [], "docker run without --init: a first-boot zombie cannot be reaped")

    def test_every_mysql_call_in_the_script_goes_over_tcp_to_the_final_server(self):
        calls = [line.strip() for line in self.lines if re.search(r"docker exec\b.*\bmysql(admin)?\b", line)]
        self.assertGreaterEqual(len(calls), 2, "the script's MySQL calls were not all seen")
        over_socket = [line for line in calls if not re.search(r"-h\s*127\.0\.0\.1\b", line)]
        self.assertEqual(over_socket, [], "a MySQL call without -h 127.0.0.1 goes over the local socket")


if __name__ == "__main__":
    unittest.main()

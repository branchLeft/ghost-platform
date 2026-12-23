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

    def test_the_diagnose_function_shows_container_state_and_logs_but_never_the_full_inspect(self):
        match = re.search(r"^diagnose\(\) \{\n(.*?)^\}", SCRIPT.read_text(encoding="utf-8"), re.S | re.M)
        self.assertIsNotNone(match, "the script defines no diagnose() function")
        body = match.group(1)
        self.assertIn("{{.State.Status}}", body)
        self.assertIn("{{.State.ExitCode}}", body)
        self.assertIn("{{.State.OOMKilled}}", body)
        self.assertIn("docker logs --tail 60", body)
        self.assertNotIn("Config", body, "diagnose() must not print the container config: it holds the passwords")
        self.assertNotIn("Env", body, "diagnose() must not print the container environment")
        self.assertNotIn("/dev/null", body, "diagnose() must not discard what it reports")

    def test_a_failing_database_statement_keeps_its_stderr_and_prints_diagnostics(self):
        grants = [line for line in self.lines if "CREATE USER" in line and "docker exec" in line]
        self.assertEqual(len(grants), 1, "the CREATE USER / GRANT call was not seen once")
        self.assertNotIn("/dev/null", grants[0], "the CREATE USER / GRANT call discards its stderr")
        self.assertRegex(grants[0], r"\|\|\s*\{[^}]*diagnose \"\$SOURCE_DB\"", "a failing grant prints no diagnostics")

    def test_every_readiness_wait_that_gives_up_prints_its_container_diagnostics(self):
        for message, container in [
            ("source MySQL never ready", "$SOURCE_DB"),
            ("source Ghost never answered 200", "$SOURCE_GHOST"),
            ("S3 gateway never answered", "$S3"),
        ]:
            with self.subTest(wait=message):
                lines = [line for line in self.lines if message in line]
                self.assertEqual(len(lines), 1, f"the wait '{message}' was not seen once")
                self.assertIn(f'diagnose "{container}"', lines[0])


if __name__ == "__main__":
    unittest.main()

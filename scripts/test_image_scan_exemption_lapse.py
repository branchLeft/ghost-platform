#!/usr/bin/env python3
"""Tests for image_scan_exemption_lapse: eight days away is quiet, seven warns,
an expired or unreadable file is loud.

Run: python3 -m unittest discover -s scripts -p 'test_image_scan_exemption_lapse.py'
"""

from __future__ import annotations

import datetime
import io
import json
import re
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

import image_scan_exemption_lapse as lapse

TODAY = datetime.date(2026, 12, 14)


def entry(expires: str) -> dict[str, str]:
    return {
        "vulnerability": "CVE-0000-0000",
        "package": "examplelib",
        "image": "ghcr.io/branchleft/example",
        "reason": "test",
        "granted": "2026-12-01",
        "expires": expires,
    }


def write(directory: Path, body: str) -> Path:
    path = directory / ".image-scan-exemptions.json"
    path.write_text(body, encoding="utf-8")
    return path


def document(*entries: dict[str, str]) -> str:
    return json.dumps({"exemptions": list(entries)})


def run_mode(path: Path, mode: str, today: datetime.date = TODAY) -> tuple[int, str]:
    out = io.StringIO()
    with redirect_stdout(out):
        code = lapse.main(["--file", str(path), "--today", today.isoformat(), "--mode", mode])
    return code, out.getvalue()


def run(path: Path, today: datetime.date = TODAY) -> tuple[int, str]:
    return run_mode(path, "schedule", today)


class JudgeTests(unittest.TestCase):
    def status_for(self, days: int, warn_days: int) -> str:
        expires = TODAY + datetime.timedelta(days=days)
        exemption = lapse.Exemption("v", "p", "i", expires)
        (finding,) = lapse.judge([exemption], TODAY, warn_days)
        return finding.status

    def test_schedule_eight_days_away_is_quiet(self) -> None:
        self.assertEqual(self.status_for(8, lapse.SCHEDULE_WARN_DAYS), lapse.OK)

    def test_schedule_seven_days_away_warns(self) -> None:
        self.assertEqual(self.status_for(7, lapse.SCHEDULE_WARN_DAYS), lapse.WARNING)

    def test_schedule_six_days_away_warns(self) -> None:
        self.assertEqual(self.status_for(6, lapse.SCHEDULE_WARN_DAYS), lapse.WARNING)

    def test_gate_eight_days_away_is_quiet(self) -> None:
        self.assertEqual(self.status_for(8, lapse.GATE_WARN_DAYS), lapse.OK)

    def test_gate_seven_days_away_is_quiet(self) -> None:
        self.assertEqual(self.status_for(7, lapse.GATE_WARN_DAYS), lapse.OK)

    def test_gate_six_days_away_fails(self) -> None:
        self.assertEqual(self.status_for(6, lapse.GATE_WARN_DAYS), lapse.WARNING)

    def test_expiring_today_warns_because_the_scan_still_accepts_it(self) -> None:
        self.assertEqual(self.status_for(0, lapse.GATE_WARN_DAYS), lapse.WARNING)

    def test_one_day_past_is_expired_in_both_modes(self) -> None:
        self.assertEqual(self.status_for(-1, lapse.SCHEDULE_WARN_DAYS), lapse.EXPIRED)
        self.assertEqual(self.status_for(-1, lapse.GATE_WARN_DAYS), lapse.EXPIRED)


class FileTests(unittest.TestCase):
    def setUp(self) -> None:
        self._dir = tempfile.TemporaryDirectory()
        self.directory = Path(self._dir.name)

    def tearDown(self) -> None:
        self._dir.cleanup()

    def test_eight_days_away_exits_quiet(self) -> None:
        code, out = run(write(self.directory, document(entry("2026-12-22"))))
        self.assertEqual(code, lapse.EXIT_QUIET)
        self.assertTrue(out.startswith("OK:"))

    def test_seven_days_away_exits_due_and_names_the_entry(self) -> None:
        code, out = run(write(self.directory, document(entry("2026-12-21"))))
        self.assertEqual(code, lapse.EXIT_DUE)
        self.assertIn("WARNING: ghcr.io/branchleft/example examplelib CVE-0000-0000 expires 2026-12-21 (7 days)", out)

    def test_gate_mode_passes_seven_days_and_fails_six(self) -> None:
        path = write(self.directory, document(entry("2026-12-21")))
        self.assertEqual(run_mode(path, "gate")[0], lapse.EXIT_QUIET)
        path = write(self.directory, document(entry("2026-12-20")))
        self.assertEqual(run_mode(path, "gate")[0], lapse.EXIT_DUE)

    def test_gate_mode_eight_days_quiet_six_days_fails(self) -> None:
        self.assertEqual(run_mode(write(self.directory, document(entry("2026-12-22"))), "gate")[0], lapse.EXIT_QUIET)
        self.assertEqual(run_mode(write(self.directory, document(entry("2026-12-20"))), "gate")[0], lapse.EXIT_DUE)

    def test_expired_entry_exits_due(self) -> None:
        code, out = run(write(self.directory, document(entry("2026-12-13"))))
        self.assertEqual(code, lapse.EXIT_DUE)
        self.assertIn("EXPIRED:", out)

    def test_one_near_entry_among_quiet_ones_still_fails(self) -> None:
        code, _ = run(write(self.directory, document(entry("2027-06-01"), entry("2026-12-20"))))
        self.assertEqual(code, lapse.EXIT_DUE)

    def test_empty_list_is_quiet(self) -> None:
        code, _ = run(write(self.directory, document()))
        self.assertEqual(code, lapse.EXIT_QUIET)

    def test_missing_file_is_unreadable(self) -> None:
        code, out = run(self.directory / "absent.json")
        self.assertEqual(code, lapse.EXIT_UNREADABLE)
        self.assertTrue(out.startswith("UNREADABLE:"))

    def test_invalid_json_is_unreadable(self) -> None:
        code, out = run(write(self.directory, "{not json"))
        self.assertEqual(code, lapse.EXIT_UNREADABLE)
        self.assertIn("not JSON", out)

    def test_missing_exemptions_key_is_unreadable(self) -> None:
        code, _ = run(write(self.directory, json.dumps({"entries": []})))
        self.assertEqual(code, lapse.EXIT_UNREADABLE)

    def test_impossible_date_is_unreadable(self) -> None:
        code, out = run(write(self.directory, document(entry("2026-02-30"))))
        self.assertEqual(code, lapse.EXIT_UNREADABLE)
        self.assertIn("not a real date", out)

    def test_wrongly_shaped_date_is_unreadable(self) -> None:
        code, _ = run(write(self.directory, document(entry("14/12/2026"))))
        self.assertEqual(code, lapse.EXIT_UNREADABLE)

    def test_missing_expires_is_unreadable(self) -> None:
        bad = entry("2027-01-01")
        del bad["expires"]
        code, _ = run(write(self.directory, document(bad)))
        self.assertEqual(code, lapse.EXIT_UNREADABLE)

    def test_missing_image_is_unreadable(self) -> None:
        bad = entry("2027-01-01")
        del bad["image"]
        code, _ = run(write(self.directory, document(bad)))
        self.assertEqual(code, lapse.EXIT_UNREADABLE)


WORKFLOW = Path(__file__).resolve().parent.parent / ".github" / "workflows" / "image-scan-exemption-lapse.yml"
EVENTS = ("pull_request", "push", "schedule", "workflow_dispatch")


def steps_with_mode() -> list[tuple[str, str]]:
    """(if-expression, mode) for each judge step of the workflow, in file order."""
    found: list[tuple[str, str]] = []
    condition = None
    for line in WORKFLOW.read_text(encoding="utf-8").splitlines():
        if line.strip().startswith("if:"):
            condition = line.split("if:", 1)[1].strip()
        elif line.strip().startswith("run:") and "scripts/image_scan_exemption_lapse.py" in line and "--mode" in line:
            assert condition is not None, "judge step has no if: condition"
            mode = line.split("--mode", 1)[1].split()[0]
            found.append((condition, mode))
            condition = None
    return found


def event_matches(condition: str, event: str) -> bool:
    """Evaluate `${{ github.event_name == 'x' || ... }}` for one event name."""
    body = condition.removeprefix("${{").removesuffix("}}").strip()
    for term in (t.strip() for t in body.split("||")):
        match = re.fullmatch(r"github\.event_name\s*(==|!=)\s*'([a-z_]+)'", term)
        if match is None:
            raise AssertionError(f"unsupported condition term: {term}")
        operator, name = match.groups()
        if (operator == "==") == (name == event):
            return True
    return False


class WorkflowModeTests(unittest.TestCase):
    def mode_for(self, event: str) -> str:
        selected = [mode for condition, mode in steps_with_mode() if event_matches(condition, event)]
        self.assertEqual(len(selected), 1, f"{event} selects {len(selected)} judge steps, want exactly one")
        return selected[0]

    def test_pull_request_selects_gate_mode(self) -> None:
        self.assertEqual(self.mode_for("pull_request"), "gate")

    def test_push_to_main_selects_gate_mode(self) -> None:
        self.assertEqual(self.mode_for("push"), "gate")

    def test_schedule_selects_schedule_mode(self) -> None:
        self.assertEqual(self.mode_for("schedule"), "schedule")

    def test_manual_dispatch_selects_schedule_mode(self) -> None:
        self.assertEqual(self.mode_for("workflow_dispatch"), "schedule")

    def test_every_event_selects_exactly_one_mode(self) -> None:
        for event in EVENTS:
            self.mode_for(event)


if __name__ == "__main__":
    unittest.main()

#!/usr/bin/env python3
"""Tests for image_scan_exemption_lapse: eight days away is quiet, seven warns,
an expired or unreadable file is loud.

Run: python3 -m unittest discover -s scripts -p 'test_image_scan_exemption_lapse.py'
"""

from __future__ import annotations

import datetime
import io
import json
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


def run(path: Path, today: datetime.date = TODAY) -> tuple[int, str]:
    out = io.StringIO()
    with redirect_stdout(out):
        code = lapse.main(["--file", str(path), "--today", today.isoformat()])
    return code, out.getvalue()


class JudgeTests(unittest.TestCase):
    def status_for(self, days: int) -> str:
        expires = TODAY + datetime.timedelta(days=days)
        exemption = lapse.Exemption("v", "p", "i", expires)
        (finding,) = lapse.judge([exemption], TODAY)
        return finding.status

    def test_eight_days_away_is_quiet(self) -> None:
        self.assertEqual(self.status_for(8), lapse.OK)

    def test_seven_days_away_warns(self) -> None:
        self.assertEqual(self.status_for(7), lapse.WARNING)

    def test_expiring_today_warns_because_the_scan_still_accepts_it(self) -> None:
        self.assertEqual(self.status_for(0), lapse.WARNING)

    def test_one_day_past_is_expired(self) -> None:
        self.assertEqual(self.status_for(-1), lapse.EXPIRED)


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


if __name__ == "__main__":
    unittest.main()

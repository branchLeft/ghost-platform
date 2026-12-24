"""Tests for write_hold_gauge: a held candidate writes a series, a release clears it."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from typing import Any

from write_hold_gauge import HELD_METRIC, main, read_hold, render


def consent_predicate(**overrides: Any) -> dict[str, Any]:
    predicate: dict[str, Any] = {
        "digest": "sha256:" + "a" * 64,
        "version": "v6.85.0",
        "fromVersion": "v6.78.0",
        "route": "consent",
        "refusals": [
            {"source": "classification", "reason": "forward-only migration", "detail": "x"},
        ],
    }
    predicate.update(overrides)
    return predicate


class HoldGaugeTest(unittest.TestCase):
    def test_consent_predicate_writes_one_series_per_refusal(self) -> None:
        hold = read_hold(consent_predicate())
        assert hold is not None
        text = render(hold, now=1_800_000_000)
        series = [line for line in text.splitlines() if line.startswith(HELD_METRIC + "{")]
        self.assertEqual(len(series), 1)
        self.assertIn('version="v6.85.0"', series[0])
        self.assertIn('reason="forward-only migration"', series[0])
        self.assertTrue(series[0].endswith(" 1"))
        self.assertIn("ghost_platform_release_held_timestamp_seconds{version=\"v6.85.0\"} 1800000000", text)

    def test_fast_path_writes_no_series(self) -> None:
        predicate = consent_predicate(route="fast-path", refusals=[])
        self.assertIsNone(read_hold(predicate))
        text = render(None, now=1)
        self.assertFalse([line for line in text.splitlines() if not line.startswith("#")])

    def test_quotes_and_newlines_are_escaped(self) -> None:
        predicate = consent_predicate(
            refusals=[{"source": "gates", "reason": 'say "no"\nnow\\'}],
        )
        hold = read_hold(predicate)
        assert hold is not None
        text = render(hold, now=1)
        self.assertIn('reason="say \\"no\\"\\nnow\\\\"', text)

    def test_unknown_route_is_refused(self) -> None:
        with self.assertRaises(ValueError):
            read_hold(consent_predicate(route="maybe"))

    def test_consent_without_refusal_is_refused(self) -> None:
        with self.assertRaises(ValueError):
            read_hold(consent_predicate(refusals=[]))

    def test_non_tag_version_is_refused(self) -> None:
        with self.assertRaises(ValueError):
            read_hold(consent_predicate(version="6.85.0"))

    def test_main_writes_file_and_clears_on_release(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            predicate_path = Path(tmp) / "predicate.json"
            out_path = Path(tmp) / "release-held.prom"
            predicate_path.write_text(json.dumps(consent_predicate()), encoding="utf-8")
            self.assertEqual(main(["--predicate", str(predicate_path), "--out", str(out_path), "--now", "5"]), 0)
            self.assertIn(HELD_METRIC + "{", out_path.read_text(encoding="utf-8"))
            predicate_path.write_text(json.dumps(consent_predicate(route="fast-path", refusals=[])), encoding="utf-8")
            self.assertEqual(main(["--predicate", str(predicate_path), "--out", str(out_path), "--now", "6"]), 0)
            self.assertNotIn(HELD_METRIC + "{", out_path.read_text(encoding="utf-8"))

    def test_main_fails_on_unreadable_predicate(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bad = Path(tmp) / "bad.json"
            bad.write_text("[]", encoding="utf-8")
            self.assertEqual(main(["--predicate", str(bad), "--out", str(Path(tmp) / "o.prom")]), 1)


if __name__ == "__main__":
    unittest.main()

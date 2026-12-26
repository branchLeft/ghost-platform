"""Tests for write_hold_gauge: a held candidate writes a series, a release clears it."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from typing import Any

from write_hold_gauge import HELD_METRIC, TIMESTAMP_METRIC, main, read_hold, render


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

    def _held_once(self, tmp: Path, version: str, now: str, previous: Path | None) -> Path:
        predicate_path = tmp / "predicate.json"
        out_path = tmp / "release-held.prom"
        predicate_path.write_text(json.dumps(consent_predicate(version=version)), encoding="utf-8")
        args = ["--predicate", str(predicate_path), "--out", str(out_path), "--now", now]
        if previous is not None:
            args += ["--previous", str(previous)]
        self.assertEqual(main(args), 0)
        return out_path

    def test_nightly_rerun_of_same_held_version_keeps_first_held_time(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            first = self._held_once(base, "v6.85.0", "100", None)
            (base / "rerun").mkdir()
            rerun = self._held_once(base / "rerun", "v6.85.0", "900", first)
            self.assertIn(f"{TIMESTAMP_METRIC}{{version=\"v6.85.0\"}} 100", rerun.read_text(encoding="utf-8"))

    def test_new_held_version_gets_its_own_time(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            first = self._held_once(base, "v6.85.0", "100", None)
            (base / "next").mkdir()
            newer = self._held_once(base / "next", "v6.86.0", "900", first)
            self.assertIn(f"{TIMESTAMP_METRIC}{{version=\"v6.86.0\"}} 900", newer.read_text(encoding="utf-8"))

    def test_hold_after_release_restarts_the_clock(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            first = self._held_once(base, "v6.85.0", "100", None)
            cleared = base / "cleared.prom"
            cleared.write_text(render(None, now=200), encoding="utf-8")
            (base / "predicate.json").write_text(json.dumps(consent_predicate(version="v6.85.0")), encoding="utf-8")
            _ = first
            later = base / "later.prom"
            self.assertEqual(main(["--predicate", str(base / "predicate.json"), "--out", str(later), "--now", "700", "--previous", str(cleared)]), 0)
            self.assertIn(f"{TIMESTAMP_METRIC}{{version=\"v6.85.0\"}} 700", later.read_text(encoding="utf-8"))

    def _run(self, tmp: Path, predicate: dict[str, Any], out: Path, previous: Path | None, now: str) -> int:
        predicate_path = tmp / f"predicate-{now}.json"
        predicate_path.write_text(json.dumps(predicate), encoding="utf-8")
        args = ["--predicate", str(predicate_path), "--out", str(out), "--now", now]
        if previous is not None:
            args += ["--previous", str(previous)]
        return main(args)

    def _fast(self, version: str) -> dict[str, Any]:
        return consent_predicate(version=version, route="fast-path", refusals=[])

    def test_fast_path_for_a_different_older_version_leaves_the_hold(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            held = self._held_once(base, "v6.85.0", "100", None)
            before = held.read_text(encoding="utf-8")
            out = base / "after.prom"
            self.assertEqual(self._run(base, self._fast("v6.84.0"), out, held, "500"), 0)
            self.assertEqual(out.read_text(encoding="utf-8"), before)
            self.assertIn(f"{TIMESTAMP_METRIC}{{version=\"v6.85.0\"}} 100", out.read_text(encoding="utf-8"))

    def test_fast_path_for_an_unrelated_version_leaves_the_hold(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            held = self._held_once(base, "v6.85.0", "100", None)
            before = held.read_text(encoding="utf-8")
            out = base / "after.prom"
            self.assertEqual(self._run(base, self._fast("v6.83.1"), out, held, "500"), 0)
            self.assertEqual(out.read_text(encoding="utf-8"), before)

    def test_fast_path_for_the_held_version_clears_it(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            held = self._held_once(base, "v6.85.0", "100", None)
            out = base / "after.prom"
            self.assertEqual(self._run(base, self._fast("v6.85.0"), out, held, "500"), 0)
            self.assertNotIn(HELD_METRIC + "{", out.read_text(encoding="utf-8"))
            self.assertNotIn(TIMESTAMP_METRIC + "{", out.read_text(encoding="utf-8"))

    def test_fast_path_for_a_newer_promoted_version_supersedes_the_hold(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            held = self._held_once(base, "v6.85.0", "100", None)
            out = base / "after.prom"
            self.assertEqual(self._run(base, self._fast("v6.86.0"), out, held, "500"), 0)
            self.assertNotIn(HELD_METRIC + "{", out.read_text(encoding="utf-8"))

    def test_newer_version_compares_numerically_not_as_text(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            held = self._held_once(base, "v6.85.0", "100", None)
            out = base / "after.prom"
            self.assertEqual(self._run(base, self._fast("v6.100.0"), out, held, "500"), 0)
            self.assertNotIn(HELD_METRIC + "{", out.read_text(encoding="utf-8"))

    def test_consent_for_another_version_restarts_the_clock_for_that_version(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            held = self._held_once(base, "v6.85.0", "100", None)
            out = base / "after.prom"
            self.assertEqual(self._run(base, consent_predicate(version="v6.86.0"), out, held, "500"), 0)
            text = out.read_text(encoding="utf-8")
            self.assertIn(f"{TIMESTAMP_METRIC}{{version=\"v6.86.0\"}} 500", text)

    def test_main_fails_on_unreadable_predicate(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bad = Path(tmp) / "bad.json"
            bad.write_text("[]", encoding="utf-8")
            self.assertEqual(main(["--predicate", str(bad), "--out", str(Path(tmp) / "o.prom")]), 1)


if __name__ == "__main__":
    unittest.main()

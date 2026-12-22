"""The shell: evidence and cards are read exactly, a refusal writes nothing, and one run goes end to end."""

from __future__ import annotations

import contextlib
import copy
import io
import json
import tempfile
import unittest
from collections.abc import Callable
from datetime import timedelta
from pathlib import Path
from typing import cast
from unittest import mock

from scenarios import NOW, TODAY
from warmup_controller.model import Feed, SeedPlacement
from warmup_controller.shell import (
    EXIT_LEDGER,
    EXIT_OK,
    EXIT_REFUSED,
    HEARTBEAT_ENV,
    EvidenceFileError,
    main,
    parse_cards,
    parse_evidence,
)
from warmup_controller.store import HEARTBEAT_METRIC, Ledger, LedgerError

Doc = dict[str, object]


def days_of(doc: Doc) -> list[Doc]:
    return cast(list[Doc], doc["days"])


def feeds_of(doc: Doc) -> Doc:
    return cast(Doc, doc["feeds"])


def document() -> Doc:
    """A clean evidence document for TODAY: 14 complete days of real mail, feeds fresh."""
    fresh = NOW.isoformat()
    days = []
    for offset in range(14, 0, -1):
        days.append(
            {
                "day": (TODAY - timedelta(days=offset)).isoformat(),
                "realSent": 30,
                "seedSent": 0,
                "hardBounces": 0,
                "rejections57": 0,
                "blocklisted": False,
            }
        )
    return {
        "version": 1,
        "feeds": dict.fromkeys(("delivery", "blocklist", "seed_placement", "dmarc"), fresh),
        "days": days,
        "deferrals": [],
        "blocklistedNow": False,
        "seedPlacement": "inbox",
        "dmarcAlignmentPct": 100.0,
        "gmailSpamRatePct": 0.01,
        "gmailSpamRateAt": fresh,
    }


class ParseEvidenceTests(unittest.TestCase):
    def test_a_documented_document_reads_to_the_evidence_the_gates_use(self) -> None:
        evidence = parse_evidence(document())
        self.assertEqual(evidence.seed_placement, SeedPlacement.INBOX)
        self.assertEqual(len(evidence.days), 14)
        self.assertEqual(evidence.day(TODAY - timedelta(days=1)).real_sent, 30)
        self.assertIsNotNone(evidence.feeds[Feed.DMARC])

    def test_a_missing_feed_reads_as_none_so_the_gate_holds(self) -> None:
        raw = document()
        feeds_of(raw)["dmarc"] = None
        self.assertIsNone(parse_evidence(raw).feeds[Feed.DMARC])

    def test_each_refusal_names_its_field(self) -> None:
        cases: list[tuple[str, Callable[[Doc], object]]] = [
            ("extra top-level key", lambda d: d.update(surprise=1)),
            ("missing top-level key", lambda d: d.pop("deferrals")),
            ("version 2", lambda d: d.update(version=2)),
            ("boolean count", lambda d: days_of(d)[0].update(realSent=True)),
            ("negative count", lambda d: days_of(d)[0].update(hardBounces=-1)),
            ("float count", lambda d: days_of(d)[0].update(realSent=1.5)),
            ("duplicate day", lambda d: days_of(d).append(copy.deepcopy(days_of(d)[0]))),
            ("naive timestamp", lambda d: feeds_of(d).update(delivery="2026-12-10T05:00:00")),
            (
                "unknown receiver",
                lambda d: d.update(deferrals=[{"receiver": "aol", "at": feeds_of(d)["delivery"]}]),
            ),
            ("unknown seed placement", lambda d: d.update(seedPlacement="maybe")),
            ("seed placement not text", lambda d: d.update(seedPlacement=3)),
            ("spam rate over 100", lambda d: d.update(gmailSpamRatePct=101.0)),
            ("blocked flag not bool", lambda d: d.update(blocklistedNow="no")),
        ]
        for label, mutate in cases:
            with self.subTest(label):
                raw = document()
                mutate(raw)
                with self.assertRaises(EvidenceFileError):
                    parse_evidence(raw)

    def test_a_cards_document_has_at_most_a_resume_card_with_a_timezone(self) -> None:
        self.assertIsNone(parse_cards({"resume": None}).resume)
        card = parse_cards({"resume": {"stoppedAt": "2026-12-09T08:00:00+00:00"}}).resume
        self.assertIsNotNone(card)
        with self.assertRaises(EvidenceFileError):
            parse_cards({"resume": {"stoppedAt": "2026-12-09T08:00:00"}})
        with self.assertRaises(EvidenceFileError):
            parse_cards({"resume": None, "approve": True})


class MainTests(unittest.TestCase):
    def setUp(self) -> None:
        holder = tempfile.TemporaryDirectory()
        self.addCleanup(holder.cleanup)
        self.root = Path(holder.name)
        self.evidence = self.root / "evidence.json"
        self.args = [
            "--evidence",
            str(self.evidence),
            "--controller-state",
            str(self.root / "controller.json"),
            "--published-state",
            str(self.root / "ip2.json"),
            "--ledger",
            str(self.root / "ledger.jsonl"),
        ]
        self.at = NOW

    def run_main(self, environ: dict[str, str] | None = None) -> tuple[int, str]:
        out = io.StringIO()
        env = {} if environ is None else environ
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            code = main(self.args, clock=lambda: self.at, environ=env)
        return code, out.getvalue()

    def test_the_gauge_is_written_when_the_variable_names_a_prom_file(self) -> None:
        self.write(document())
        gauge = self.root / "warmup.prom"
        code, _ = self.run_main({HEARTBEAT_ENV: str(gauge)})
        self.assertEqual(code, EXIT_OK)
        self.assertTrue(gauge.exists(), "a finished tick must record its finish time in the gauge")
        self.assertIn(f"{HEARTBEAT_METRIC} {int(self.at.timestamp())}\n", gauge.read_text())

    def test_an_unset_variable_writes_no_gauge(self) -> None:
        self.write(document())
        code, _ = self.run_main({})
        self.assertEqual(code, EXIT_OK)
        self.assertEqual(list(self.root.glob("*.prom")), [])

    def test_a_relative_or_non_prom_path_is_refused_before_any_write(self) -> None:
        self.write(document())
        for bad in ("relative.prom", str(self.root / "gauge.txt")):
            with self.subTest(value=bad):
                code, _ = self.run_main({HEARTBEAT_ENV: bad})
                self.assertEqual(code, EXIT_REFUSED)
                self.assertFalse((self.root / "controller.json").exists())

    def run_main_with_errors(self, environ: dict[str, str]) -> tuple[int, str, str]:
        out = io.StringIO()
        err = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = main(self.args, clock=lambda: self.at, environ=environ)
        return code, out.getvalue(), err.getvalue()

    def test_each_alert_the_run_raised_is_printed_on_stderr_in_order(self) -> None:
        raw = document()
        raw["seedPlacement"] = "spam"
        self.write(raw)
        # A half-written ledger row makes the stop's ledger row fail: ledger_unwritable.
        self.paths_ledger().write_text('{"kind": "ev')
        # A gauge in a directory that does not exist: heartbeat_unwritable.
        gauge = self.root / "missing-dir" / "warmup.prom"
        code, out, err = self.run_main_with_errors({HEARTBEAT_ENV: str(gauge)})
        self.assertEqual(code, EXIT_OK)
        self.assertEqual(
            err.splitlines(),
            ["alert ledger_unwritable", "alert heartbeat_unwritable"],
            "each alert the decision holds is one stderr line, in the order it is held",
        )
        self.assertEqual(len(out.splitlines()), 1)
        self.assertTrue(out.startswith("warmup_controller: day="), out)
        self.assertIn("action=stop", out)

    def test_a_run_with_no_alert_prints_no_alert_line_on_stderr(self) -> None:
        self.write(document())
        code, _, err = self.run_main_with_errors({})
        self.assertEqual(code, EXIT_OK)
        self.assertFalse(
            [line for line in err.splitlines() if line.startswith("alert")],
            "a run with no alert must not print an alert line",
        )

    def paths_ledger(self) -> Path:
        return self.root / "ledger.jsonl"

    def write(self, raw: object) -> None:
        self.evidence.write_text(json.dumps(raw))

    def test_one_run_writes_the_two_state_files_and_one_daily_row(self) -> None:
        self.write(document())
        code, out = self.run_main()
        self.assertEqual(code, EXIT_OK)
        self.assertIn("action=", out)
        self.assertTrue((self.root / "controller.json").exists())
        self.assertTrue((self.root / "ip2.json").exists())
        self.assertEqual(len(Ledger(self.root / "ledger.jsonl").rows()), 1)

    def test_a_second_run_the_same_day_adds_no_second_daily_row(self) -> None:
        self.write(document())
        self.run_main()
        self.run_main()
        self.assertEqual(len(Ledger(self.root / "ledger.jsonl").rows()), 1)

    def test_a_refused_evidence_file_writes_nothing(self) -> None:
        raw = document()
        days_of(raw)[0]["realSent"] = -4
        self.write(raw)
        code, _ = self.run_main()
        self.assertEqual(code, EXIT_REFUSED)
        self.assertFalse((self.root / "controller.json").exists())
        self.assertFalse((self.root / "ip2.json").exists())
        self.assertFalse((self.root / "ledger.jsonl").exists())

    def test_an_unreadable_evidence_file_is_refused(self) -> None:
        self.evidence.write_text("{not json")
        code, _ = self.run_main()
        self.assertEqual(code, EXIT_REFUSED)

    def test_a_ledger_that_cannot_be_written_is_exit_3_and_changes_no_state(self) -> None:
        self.write(document())
        self.run_main()
        before = (self.root / "controller.json").read_bytes()
        self.at = NOW + timedelta(days=1)
        with mock.patch.object(Ledger, "append", side_effect=LedgerError("full")):
            code, _ = self.run_main()
        self.assertEqual(code, EXIT_LEDGER)
        self.assertEqual((self.root / "controller.json").read_bytes(), before)

    def test_a_stop_on_spam_seed_is_published_by_the_shell(self) -> None:
        raw = document()
        raw["seedPlacement"] = "spam"
        self.write(raw)
        code, out = self.run_main()
        self.assertEqual(code, EXIT_OK)
        self.assertIn("action=stop", out)
        self.assertIn('"held": true', (self.root / "ip2.json").read_text())


if __name__ == "__main__":
    unittest.main()

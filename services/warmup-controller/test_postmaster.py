"""The Postmaster reader on recorded test doubles: a figure, no data, an error, and a malformed answer. No live call, no credential."""

from __future__ import annotations

import tempfile
import unittest
from datetime import UTC, date, datetime
from pathlib import Path

from warmup_controller.evidence_writer import write_evidence
from warmup_controller.model import DayEvidence, Evidence, Feed
from warmup_controller.postmaster import (
    PostmasterError,
    RecordedPostmaster,
    read_gmail_spam,
    with_gmail_reading,
)
from warmup_controller.shell import load_evidence

TODAY = date(2026, 12, 20)
NOW = datetime(2026, 12, 20, 9, 0, tzinfo=UTC)


def _base_evidence() -> Evidence:
    return Evidence(
        feeds={Feed.DELIVERY: NOW, Feed.BLOCKLIST: NOW, Feed.SEED_PLACEMENT: NOW, Feed.DMARC: NOW},
        days=(DayEvidence(day=date(2026, 12, 19), real_sent=120),),
    )


class ReadGmailSpamTest(unittest.TestCase):
    def test_newest_dated_figure_is_taken_with_its_closing_time(self) -> None:
        source = RecordedPostmaster(
            {"days": [{"date": "2026-12-17", "spamRatePct": 0.02}, {"date": "2026-12-18", "spamRatePct": 0.05}]}
        )
        reading = read_gmail_spam(source, "example.test", TODAY)
        self.assertEqual(reading.pct, 0.05)
        self.assertEqual(reading.at, datetime(2026, 12, 19, 0, 0, tzinfo=UTC))

    def test_a_null_figure_is_not_a_reading(self) -> None:
        source = RecordedPostmaster(
            {"days": [{"date": "2026-12-18", "spamRatePct": 0.05}, {"date": "2026-12-19", "spamRatePct": None}]}
        )
        reading = read_gmail_spam(source, "example.test", TODAY)
        self.assertEqual(reading.pct, 0.05)

    def test_no_data_is_null_with_no_time(self) -> None:
        reading = read_gmail_spam(RecordedPostmaster({"days": []}), "example.test", TODAY)
        self.assertIsNone(reading.pct)
        self.assertIsNone(reading.at)

    def test_source_error_is_raised_never_read_as_no_data(self) -> None:
        source = RecordedPostmaster(error=PostmasterError("permission denied"))
        with self.assertRaises(PostmasterError):
            read_gmail_spam(source, "example.test", TODAY)

    def test_malformed_answer_is_refused(self) -> None:
        for response in ({}, {"days": "nope"}, {"days": [{"date": "not-a-day", "spamRatePct": 0.1}]}):
            with self.subTest(response=response), self.assertRaises(PostmasterError):
                read_gmail_spam(RecordedPostmaster(response), "example.test", TODAY)

    def test_figure_is_written_and_read_back_by_the_shell(self) -> None:
        source = RecordedPostmaster({"days": [{"date": "2026-12-18", "spamRatePct": 0.05}]})
        evidence = with_gmail_reading(_base_evidence(), read_gmail_spam(source, "example.test", TODAY))
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "evidence.json"
            write_evidence(path, evidence)
            back = load_evidence(path)
        self.assertEqual(back.gmail_spam_rate_pct, 0.05)
        self.assertEqual(back.gmail_spam_rate_at, datetime(2026, 12, 19, 0, 0, tzinfo=UTC))

    def test_no_data_writes_null_fields(self) -> None:
        evidence = with_gmail_reading(_base_evidence(), read_gmail_spam(RecordedPostmaster({"days": []}), "d", TODAY))
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "evidence.json"
            write_evidence(path, evidence)
            back = load_evidence(path)
        self.assertIsNone(back.gmail_spam_rate_pct)
        self.assertIsNone(back.gmail_spam_rate_at)


if __name__ == "__main__":
    unittest.main()

"""The writer's file is one the shell reads back exactly; a missing feed stays missing; a refused write leaves no file."""

from __future__ import annotations

import tempfile
import unittest
from datetime import UTC, date, datetime
from pathlib import Path
from typing import cast

from warmup_controller.evidence_writer import evidence_document, write_evidence
from warmup_controller.model import DayEvidence, Deferral, Evidence, Feed, SeedPlacement
from warmup_controller.shell import EvidenceFileError, load_evidence, parse_evidence
from warmup_controller.stages import DestinationGroup

NOW = datetime(2026, 12, 20, 9, 0, tzinfo=UTC)


def _evidence(dmarc: datetime | None = NOW) -> Evidence:
    return Evidence(
        feeds={
            Feed.DELIVERY: NOW,
            Feed.BLOCKLIST: NOW,
            Feed.SEED_PLACEMENT: NOW,
            Feed.DMARC: dmarc,
        },
        days=(
            DayEvidence(day=date(2026, 12, 18), real_sent=95, rejections_5_7=0),
            DayEvidence(day=date(2026, 12, 19), real_sent=120, seed_sent=2, hard_bounces=1),
        ),
        deferrals=(Deferral(receiver=DestinationGroup.GMAIL, at=NOW),),
        blocklisted_now=False,
        seed_placement=SeedPlacement.INBOX,
        dmarc_alignment_pct=100.0,
        gmail_spam_rate_pct=0.02,
        gmail_spam_rate_at=NOW,
    )


class EvidenceWriterTests(unittest.TestCase):
    def test_what_is_written_is_read_back_exactly(self) -> None:
        evidence = _evidence()
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "evidence.json"
            write_evidence(path, evidence)
            self.assertEqual(load_evidence(path), evidence)

    def test_the_document_round_trips_through_the_shell(self) -> None:
        evidence = _evidence()
        self.assertEqual(parse_evidence(evidence_document(evidence)), evidence)

    def test_a_missing_feed_is_written_as_null_and_stays_missing(self) -> None:
        document = evidence_document(_evidence(dmarc=None))
        feeds = cast(dict[str, object], document["feeds"])
        self.assertIsNone(feeds["dmarc"])
        self.assertIsNone(parse_evidence(document).feeds[Feed.DMARC])

    def test_a_naive_timestamp_is_refused_and_no_file_is_written(self) -> None:
        naive = Evidence(
            feeds={Feed.DELIVERY: datetime(2026, 12, 20, 9, 0), Feed.BLOCKLIST: NOW,
                   Feed.SEED_PLACEMENT: NOW, Feed.DMARC: NOW},
            days=(),
        )
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "evidence.json"
            with self.assertRaises(EvidenceFileError):
                write_evidence(path, naive)
            self.assertFalse(path.exists())

    def test_a_refused_write_leaves_the_existing_file_unchanged(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "evidence.json"
            write_evidence(path, _evidence())
            before = path.read_text(encoding="utf-8")
            naive = Evidence(
                feeds={Feed.DELIVERY: None, Feed.BLOCKLIST: datetime(2026, 12, 20),
                       Feed.SEED_PLACEMENT: NOW, Feed.DMARC: NOW},
                days=(),
            )
            with self.assertRaises(EvidenceFileError):
                write_evidence(path, naive)
            self.assertEqual(path.read_text(encoding="utf-8"), before)


if __name__ == "__main__":
    unittest.main()

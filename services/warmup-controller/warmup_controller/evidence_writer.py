"""Writes the day's evidence file, the one file the thin shell reads. The inverse of `shell.parse_evidence`. See ../README.md.

A feed with no reading is written as null, never as a made-up time, so the controller holds on it. A file is written only
if the shell would read it exactly.
"""

from __future__ import annotations

from datetime import datetime
from pathlib import Path

from .model import DayEvidence, Evidence, Feed
from .shell import EVIDENCE_VERSION, parse_evidence
from .store import JsonObject, write_json_atomic


def _iso(moment: datetime) -> str:
    return moment.isoformat()


def _optional_iso(moment: datetime | None) -> str | None:
    return None if moment is None else moment.isoformat()


def _day_document(entry: DayEvidence) -> JsonObject:
    return {
        "day": entry.day.isoformat(),
        "realSent": entry.real_sent,
        "seedSent": entry.seed_sent,
        "hardBounces": entry.hard_bounces,
        "rejections57": entry.rejections_5_7,
        "blocklisted": entry.blocklisted,
    }


def evidence_document(evidence: Evidence) -> JsonObject:
    """The evidence as the document the shell reads: exactly the documented keys, in the documented shape."""
    return {
        "version": EVIDENCE_VERSION,
        "feeds": {feed.value: _optional_iso(evidence.feeds.get(feed)) for feed in Feed},
        "days": [_day_document(entry) for entry in sorted(evidence.days, key=lambda d: d.day)],
        "deferrals": [
            {"receiver": deferral.receiver.value, "at": _iso(deferral.at)}
            for deferral in evidence.deferrals
        ],
        "blocklistedNow": evidence.blocklisted_now,
        "seedPlacement": evidence.seed_placement.value,
        "dmarcAlignmentPct": evidence.dmarc_alignment_pct,
        "gmailSpamRatePct": evidence.gmail_spam_rate_pct,
        "gmailSpamRateAt": _optional_iso(evidence.gmail_spam_rate_at),
    }


def write_evidence(path: Path, evidence: Evidence) -> None:
    """Writes the evidence file whole, only after the shell's own check accepts it.

    Raises:
        EvidenceFileError: the evidence would not be read exactly by the shell. Nothing is written.
    """
    document = evidence_document(evidence)
    parse_evidence(document)
    write_json_atomic(path, document)

"""The thin shell: reads one day's evidence file and the owner's cards, then calls `run_once`. Nothing here decides. See ../README.md.

The evidence file is written by the readers (Postmaster, SNDS, DMARC, DNSBL, the collector's delivery
counts). This module does not fetch from those services: it reads their one file, strictly. Anything it
cannot read exactly is refused before `run_once` is called, so a refusal changes no state.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import UTC, date, datetime
from pathlib import Path

from .decide import NaiveClockError
from .model import (
    DayEvidence,
    Deferral,
    Evidence,
    EvidenceError,
    Feed,
    OwnerCards,
    ResumeCard,
    SeedPlacement,
)
from .runner import Paths, run_once
from .stages import DestinationGroup
from .store import LedgerError, StateCorruptError

EVIDENCE_VERSION = 1
EXIT_OK = 0
EXIT_REFUSED = 2
EXIT_LEDGER = 3

_TOP_KEYS = frozenset(
    {
        "version",
        "feeds",
        "days",
        "deferrals",
        "blocklistedNow",
        "seedPlacement",
        "dmarcAlignmentPct",
        "gmailSpamRatePct",
        "gmailSpamRateAt",
    }
)
_DAY_KEYS = frozenset({"day", "realSent", "seedSent", "hardBounces", "rejections57", "blocklisted"})
_DEFERRAL_KEYS = frozenset({"receiver", "at"})
_FEED_NAMES = frozenset(feed.value for feed in Feed)


class EvidenceFileError(ValueError):
    """The evidence or cards file cannot be read exactly. Names the field, never a value."""

    def __init__(self, field: str, expected: str) -> None:
        super().__init__(f"{field}: expected {expected}")


def _object(raw: object, field: str) -> Mapping[str, object]:
    if not isinstance(raw, dict):
        raise EvidenceFileError(field, "object")
    return raw


def _exact_keys(raw: Mapping[str, object], allowed: frozenset[str], field: str) -> None:
    unknown = set(raw) - allowed
    missing = allowed - set(raw)
    if unknown or missing:
        raise EvidenceFileError(field, "exactly the documented keys")


def _count(raw: object, field: str) -> int:
    if not isinstance(raw, int) or isinstance(raw, bool):
        raise EvidenceFileError(field, "whole number")
    return raw


def _flag(raw: object, field: str) -> bool:
    if not isinstance(raw, bool):
        raise EvidenceFileError(field, "true or false")
    return raw


def _moment(raw: object, field: str) -> datetime:
    if not isinstance(raw, str):
        raise EvidenceFileError(field, "timestamp")
    try:
        parsed = datetime.fromisoformat(raw)
    except ValueError as error:
        raise EvidenceFileError(field, "timestamp") from error
    if parsed.tzinfo is None:
        raise EvidenceFileError(field, "timestamp with a timezone")
    return parsed


def _optional_moment(raw: object, field: str) -> datetime | None:
    return None if raw is None else _moment(raw, field)


def _day(raw: object, field: str) -> date:
    if not isinstance(raw, str):
        raise EvidenceFileError(field, "date")
    try:
        return date.fromisoformat(raw)
    except ValueError as error:
        raise EvidenceFileError(field, "date") from error


def _percent(raw: object, field: str) -> float | None:
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise EvidenceFileError(field, "number or null")
    return float(raw)


def _group(raw: object, field: str) -> DestinationGroup:
    if not isinstance(raw, str):
        raise EvidenceFileError(field, "gmail, microsoft or yahoo")
    try:
        return DestinationGroup(raw)
    except ValueError as error:
        raise EvidenceFileError(field, "gmail, microsoft or yahoo") from error


def _feeds(raw: object) -> dict[Feed, datetime | None]:
    obj = _object(raw, "feeds")
    _exact_keys(obj, _FEED_NAMES, "feeds")
    return {Feed(name): _optional_moment(obj[name], f"feeds.{name}") for name in _FEED_NAMES}


def _days(raw: object) -> tuple[DayEvidence, ...]:
    if not isinstance(raw, list):
        raise EvidenceFileError("days", "array")
    seen: set[date] = set()
    days: list[DayEvidence] = []
    for entry in raw:
        obj = _object(entry, "days[]")
        _exact_keys(obj, _DAY_KEYS, "days[]")
        day = _day(obj["day"], "days[].day")
        if day in seen:
            raise EvidenceFileError("days[].day", "each day once")
        seen.add(day)
        try:
            days.append(
                DayEvidence(
                    day=day,
                    real_sent=_count(obj["realSent"], "days[].realSent"),
                    seed_sent=_count(obj["seedSent"], "days[].seedSent"),
                    hard_bounces=_count(obj["hardBounces"], "days[].hardBounces"),
                    rejections_5_7=_count(obj["rejections57"], "days[].rejections57"),
                    blocklisted=_flag(obj["blocklisted"], "days[].blocklisted"),
                )
            )
        except EvidenceError as error:
            raise EvidenceFileError("days[]", "counts that are not negative") from error
    return tuple(days)


def _deferrals(raw: object) -> tuple[Deferral, ...]:
    if not isinstance(raw, list):
        raise EvidenceFileError("deferrals", "array")
    out: list[Deferral] = []
    for entry in raw:
        obj = _object(entry, "deferrals[]")
        _exact_keys(obj, _DEFERRAL_KEYS, "deferrals[]")
        out.append(
            Deferral(
                receiver=_group(obj["receiver"], "deferrals[].receiver"),
                at=_moment(obj["at"], "deferrals[].at"),
            )
        )
    return tuple(out)


def _seed_placement(raw: object) -> SeedPlacement:
    if not isinstance(raw, str):
        raise EvidenceFileError("seedPlacement", "inbox, spam or not_recorded")
    try:
        return SeedPlacement(raw)
    except ValueError as error:
        raise EvidenceFileError("seedPlacement", "inbox, spam or not_recorded") from error


def parse_evidence(raw: object) -> Evidence:
    """Reads an evidence document exactly: every documented key, its type, and nothing else.

    Raises:
        EvidenceFileError: any key is missing or extra, or any value is not what the design accepts.
    """
    obj = _object(raw, "evidence")
    _exact_keys(obj, _TOP_KEYS, "evidence")
    if obj["version"] != EVIDENCE_VERSION:
        raise EvidenceFileError("version", f"{EVIDENCE_VERSION}")
    try:
        return Evidence(
            feeds=_feeds(obj["feeds"]),
            days=_days(obj["days"]),
            deferrals=_deferrals(obj["deferrals"]),
            blocklisted_now=_flag(obj["blocklistedNow"], "blocklistedNow"),
            seed_placement=_seed_placement(obj["seedPlacement"]),
            dmarc_alignment_pct=_percent(obj["dmarcAlignmentPct"], "dmarcAlignmentPct"),
            gmail_spam_rate_pct=_percent(obj["gmailSpamRatePct"], "gmailSpamRatePct"),
            gmail_spam_rate_at=_optional_moment(obj["gmailSpamRateAt"], "gmailSpamRateAt"),
        )
    except EvidenceError as error:
        raise EvidenceFileError("gmailSpamRatePct", "0 to 100 percent") from error


def parse_cards(raw: object) -> OwnerCards:
    """The owner's cards: at most a resume card, which names the stop it answers.

    Raises:
        EvidenceFileError: the cards document is not exactly the documented shape.
    """
    obj = _object(raw, "cards")
    _exact_keys(obj, frozenset({"resume"}), "cards")
    resume = obj["resume"]
    if resume is None:
        return OwnerCards()
    card = _object(resume, "cards.resume")
    _exact_keys(card, frozenset({"stoppedAt"}), "cards.resume")
    return OwnerCards(resume=ResumeCard(stopped_at=_moment(card["stoppedAt"], "cards.resume")))


def _read_json(path: Path, field: str) -> object:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as error:
        raise EvidenceFileError(field, "JSON") from error


def load_evidence(path: Path) -> Evidence:
    """Raises:
    EvidenceFileError: the file is not exactly one evidence document.
    """
    return parse_evidence(_read_json(path, "evidence"))


def load_cards(path: Path | None) -> OwnerCards | None:
    """No file is no card. A file that is there must parse exactly.

    Raises:
        EvidenceFileError: the file is there and is not exactly one cards document.
    """
    if path is None or not path.exists():
        return None
    return parse_cards(_read_json(path, "cards"))


@dataclass(frozen=True)
class ShellArgs:
    evidence: Path
    cards: Path | None
    paths: Paths


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="warmup_controller", description=__doc__.splitlines()[0])
    parser.add_argument("--evidence", type=Path, required=True, help="the day's evidence document")
    parser.add_argument("--cards", type=Path, help="the owner's cards document, if any")
    parser.add_argument("--controller-state", type=Path, required=True)
    parser.add_argument("--published-state", type=Path, required=True)
    parser.add_argument("--ledger", type=Path, required=True)
    return parser


def _args(argv: Sequence[str]) -> ShellArgs:
    ns = _parser().parse_args(argv)
    return ShellArgs(
        evidence=ns.evidence,
        cards=ns.cards,
        paths=Paths(ns.controller_state, ns.published_state, ns.ledger),
    )


HEARTBEAT_ENV = "WARMUP_CONTROLLER_HEARTBEAT_FILE"


def heartbeat_from(environ: Mapping[str, str]) -> Path | None:
    """The collector's textfile gauge, named by an environment variable the unit sets. Unset writes
    no gauge. Set, it must be an absolute path ending `.prom`, as the verdict host's is.

    Raises:
        EvidenceFileError: the variable is set and is not an absolute path ending `.prom`.
    """
    raw = environ.get(HEARTBEAT_ENV)
    if raw is None:
        return None
    path = Path(raw)
    if not path.is_absolute() or path.suffix != ".prom":
        raise EvidenceFileError(HEARTBEAT_ENV, "an absolute path ending .prom")
    return path


def main(
    argv: Sequence[str] | None = None,
    clock: Callable[[], datetime] = lambda: datetime.now(UTC),
    environ: Mapping[str, str] | None = None,
) -> int:
    """Runs the controller once. Exit 0 on a decision; 2 when an input is refused and nothing is
    written; 3 when the ledger cannot be written and nothing is written.
    """
    args = _args(sys.argv[1:] if argv is None else argv)
    try:
        heartbeat = heartbeat_from(os.environ if environ is None else environ)
        evidence = load_evidence(args.evidence)
        cards = load_cards(args.cards)
        decision = run_once(evidence, clock, replace(args.paths, heartbeat=heartbeat), cards)
    except (EvidenceFileError, StateCorruptError, NaiveClockError) as error:
        print(f"warmup_controller refused: {error}", file=sys.stderr)
        return EXIT_REFUSED
    except LedgerError as error:
        print(f"warmup_controller: ledger not written, nothing changed: {error}", file=sys.stderr)
        return EXIT_LEDGER
    print(
        f"warmup_controller: day={decision.day.isoformat()} action={decision.action.value} "
        f"stage={decision.state.stage} cap={decision.effective_cap}"
    )
    for alert in decision.alerts:
        print(f"alert {alert}", file=sys.stderr)
    return EXIT_OK

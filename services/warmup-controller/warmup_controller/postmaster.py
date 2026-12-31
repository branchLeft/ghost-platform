"""Reads the Gmail spam rate from Postmaster Tools and maps it onto the evidence's two Postmaster fields.

The design is `ghost-platform-docs` `29a-gmail-postmaster-data-path.md`; this file is its reader.
It does I/O only through a `PostmasterSource`, so the live client (which needs the owner's credential file)
is supplied by the caller and the tests use a recorded test double. Nothing here reads a credential.
The spam rate is a percent, not a fraction: `gmail_spam_rate_pct` is 0 to 100.

Three cases, kept apart:
- readings present: the most recent dated figure becomes `gmail_spam_rate_pct`, and its time becomes `gmail_spam_rate_at`;
- no figure (a successful response with no reading): both fields are None, so the controller reads "Postmaster shows no data";
- an error (permission denied, server error, a malformed response): `PostmasterError` is raised, and nothing is written.
  An error is never read as "no data", because that would hide a broken credential.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, replace
from datetime import UTC, date, datetime, time, timedelta
from typing import Protocol

from .model import Evidence

# The metric name and the response shape are NOT verified against the live API (29a, question 3 and 4).
# They are pinned here to the shape the test double records. The first live response replaces them
# and the change is to be recorded in the design doc.
SPAM_RATE_METRIC = "spamRatePct"
WINDOW_DAYS = 7


class PostmasterError(Exception):
    """The source failed or answered in a shape the reader does not know. Names the field, never a value."""

    def __init__(self, field: str, expected: str = "") -> None:
        self.field = field
        super().__init__(f"{field}: {expected}" if expected else field)


class PostmasterSource(Protocol):
    """Anything that answers one daily-statistics query for a domain: the live client, or a recorded test double."""

    def domain_stats(self, domain: str, start: date, end: date) -> Mapping[str, object]:
        """Returns the parsed response. Raises PostmasterError when the source refuses or fails."""
        ...


@dataclass(frozen=True)
class GmailReading:
    """What the reader writes. `pct` is the spam rate as a percent (0 to 100), not a fraction. `pct` and `at` are both None when Postmaster shows no data."""

    pct: float | None
    at: datetime | None


def _days_list(response: Mapping[str, object]) -> list[object]:
    raw = response.get("days")
    if not isinstance(raw, list):
        raise PostmasterError("days", "array")
    return list(raw)


def _dated_readings(response: Mapping[str, object]) -> list[tuple[date, float]]:
    """Each reading that carries a day and a number. A day with a null figure is not a reading.

    Raises:
        PostmasterError: an entry or its day or figure has a shape the reader does not know.
    """
    readings: list[tuple[date, float]] = []
    for entry in _days_list(response):
        if not isinstance(entry, Mapping):
            raise PostmasterError("days[]", "object")
        raw_day = entry.get("date")
        raw_value = entry.get(SPAM_RATE_METRIC)
        if not isinstance(raw_day, str):
            raise PostmasterError("days[].date", "string")
        try:
            day = date.fromisoformat(raw_day)
        except ValueError as error:
            raise PostmasterError("days[].date", "YYYY-MM-DD") from error
        if raw_value is None:
            continue
        if isinstance(raw_value, bool) or not isinstance(raw_value, (int, float)):
            raise PostmasterError(f"days[].{SPAM_RATE_METRIC}", "number or null")
        readings.append((day, float(raw_value)))
    return readings


def read_gmail_spam(source: PostmasterSource, domain: str, today: date) -> GmailReading:
    """Reads the complete days before `today` and returns the newest figure with its time.

    The time is the moment that day closed (midnight UTC after it), because a reading is stale on age,
    not on when the reader happened to run. A stale reading must stay stale, so the reader never stamps it with now.

    Raises:
        PostmasterError: the source failed, or its answer has a shape the reader does not know.
    """
    start = today - timedelta(days=WINDOW_DAYS)
    end = today - timedelta(days=1)
    response = source.domain_stats(domain, start, end)
    readings = _dated_readings(response)
    if not readings:
        return GmailReading(pct=None, at=None)
    day, value = max(readings, key=lambda reading: reading[0])
    closed = datetime.combine(day + timedelta(days=1), time(0), tzinfo=UTC)
    return GmailReading(pct=value, at=closed)


def with_gmail_reading(evidence: Evidence, reading: GmailReading) -> Evidence:
    """The evidence with the two Postmaster fields set from the reading. Every other field is kept.

    Raises:
        EvidenceError: the percentage is outside 0 to 100 (raised by `Evidence`).
    """
    return replace(evidence, gmail_spam_rate_pct=reading.pct, gmail_spam_rate_at=reading.at)


class RecordedPostmaster:
    """A test double: answers every query with one recorded response, or raises the recorded error."""

    def __init__(
        self, response: Mapping[str, object] | None = None, error: PostmasterError | None = None
    ) -> None:
        self._response = response
        self._error = error

    def domain_stats(self, domain: str, start: date, end: date) -> Mapping[str, object]:
        del domain, start, end
        if self._error is not None:
            raise self._error
        if self._response is None:
            raise PostmasterError("response", "recorded")
        return self._response

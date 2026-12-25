"""Caps how many pictures the deleting step may remove each UTC day: 20 for a
site and 50 in all. A library: no command line, no network. The count is one
JSON file. Any doubt about it is a Refusal, never a permission to delete.
"""

from __future__ import annotations

import contextlib
import datetime
import fcntl
import hashlib
import json
import os
import secrets
import stat
from collections.abc import Callable, Iterator
from typing import Any, Final

from erase_tenant_media import Refusal

SITE_LIMIT: Final = 20
TOTAL_LIMIT: Final = 50
MAX_FILE_BYTES: Final = 64 * 1024
LOCK_SUFFIX: Final = ".lock"
NO_ZONE: Final = "the clock gave a time without a zone"
UNREADABLE: Final = "the count file cannot be read as a safe count"
NOT_WRITTEN: Final = "the count could not be written; nothing is deleted"
HELD: Final = "another run holds the count; nothing is deleted"

Clock = Callable[[], datetime.datetime]
Day = datetime.date
Sites = dict[str, list[str]]


def _digest(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _is_digest(value: object) -> bool:
    return isinstance(value, str) and len(value) == 64 and all(c in "0123456789abcdef" for c in value)


def _utc_day(clock: Clock) -> Day:
    # A clock that raises ends take with that exception, which is never True.
    now = clock()
    if not isinstance(now, datetime.datetime) or now.utcoffset() is None:
        raise Refusal(NO_ZONE)
    return now.astimezone(datetime.UTC).date()


def _encode(day: Day, sites: Sites) -> bytes:
    return json.dumps({"date": day.isoformat(), "sites": sites}, sort_keys=True).encode("utf-8")


def _no_repeated_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("repeated key")
        result[key] = value
    return result


def _decode(raw: bytes) -> tuple[Day, Sites]:
    if len(raw) > MAX_FILE_BYTES:
        raise Refusal(UNREADABLE)
    try:
        doc = json.loads(raw.decode("utf-8"), object_pairs_hook=_no_repeated_keys)
    except (ValueError, RecursionError):
        raise Refusal(UNREADABLE) from None
    if not isinstance(doc, dict) or set(doc) != {"date", "sites"}:
        raise Refusal(UNREADABLE)
    day_text = doc["date"]
    if not isinstance(day_text, str):
        raise Refusal(UNREADABLE)
    try:
        day = datetime.date.fromisoformat(day_text)
    except ValueError:
        raise Refusal(UNREADABLE) from None
    if day.isoformat() != day_text or not isinstance(doc["sites"], dict):
        raise Refusal(UNREADABLE)
    sites: Sites = {}
    seen: set[str] = set()
    total = 0
    for site, pictures in doc["sites"].items():
        if not _is_digest(site) or not isinstance(pictures, list) or len(pictures) > SITE_LIMIT:
            raise Refusal(UNREADABLE)
        for picture in pictures:
            if not _is_digest(picture) or picture in seen:
                raise Refusal(UNREADABLE)
            seen.add(picture)
        total += len(pictures)
        sites[site] = list(pictures)
    if total > TOTAL_LIMIT:
        raise Refusal(UNREADABLE)
    return day, sites


def _read(path: str) -> bytes:
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        raise Refusal(UNREADABLE) from None
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
            raise Refusal(UNREADABLE)
        chunks: list[bytes] = []
        size = 0
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            size += len(chunk)
            if size > MAX_FILE_BYTES:
                raise Refusal(UNREADABLE)
            chunks.append(chunk)
    except OSError:
        raise Refusal(UNREADABLE) from None
    finally:
        os.close(fd)
    return b"".join(chunks)


def _sync_directory(directory: str) -> None:
    try:
        fd = os.open(directory, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    except OSError:
        raise Refusal(NOT_WRITTEN) from None


def _replace(path: str, data: bytes) -> None:
    directory = os.path.dirname(os.path.abspath(path))
    temporary = os.path.join(directory, f".{os.path.basename(path)}.{secrets.token_hex(8)}.tmp")
    try:
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    except OSError:
        with contextlib.suppress(OSError):
            os.unlink(temporary)
        raise Refusal(NOT_WRITTEN) from None
    _sync_directory(directory)


def create(path: str, clock: Clock) -> None:
    """Makes the count file once, for today, with no pictures. Refuses if it exists."""
    data = _encode(_utc_day(clock), {})
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    except OSError:
        raise Refusal(NOT_WRITTEN) from None
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        _sync_directory(os.path.dirname(os.path.abspath(path)))
    except (OSError, Refusal):
        # The file was made by this call, so it is removed and a later create can run again.
        with contextlib.suppress(OSError):
            os.unlink(path)
        raise Refusal(NOT_WRITTEN) from None


class DailyDeletionLimit:
    """Answers whether one more picture may be deleted today, and counts it."""

    def __init__(self, path: str, clock: Clock) -> None:
        self._path = path
        self._clock = clock

    @contextlib.contextmanager
    def _locked(self) -> Iterator[None]:
        try:
            fd = os.open(self._path + LOCK_SUFFIX, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        except OSError:
            raise Refusal(HELD) from None
        try:
            try:
                if not stat.S_ISREG(os.fstat(fd).st_mode):
                    raise Refusal(HELD)
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                raise Refusal(HELD) from None
            yield
        finally:
            os.close(fd)  # closing the descriptor releases the lock

    def _today(self, sites_day: Day, sites: Sites, today: Day) -> Sites:
        if sites_day > today:
            raise Refusal(UNREADABLE)
        return sites if sites_day == today else {}

    def take(self, folder: str, object_key: str) -> bool:
        """True when the picture may be deleted; it is then already counted on disk.
        False when today's limit is reached; nothing is written then."""
        today = _utc_day(self._clock)
        site = _digest(folder)
        picture = _digest(folder + "\0" + object_key)
        with self._locked():
            day, stored = _decode(_read(self._path))
            sites = self._today(day, stored, today)
            if any(picture in pictures for pictures in sites.values()):
                return True
            total = sum(len(pictures) for pictures in sites.values())
            if len(sites.get(site, [])) >= SITE_LIMIT or total >= TOTAL_LIMIT:
                return False
            sites.setdefault(site, []).append(picture)
            _replace(self._path, _encode(today, sites))
            return True

    def used(self) -> int:
        """How many pictures are counted for today."""
        today = _utc_day(self._clock)
        day, stored = _decode(_read(self._path))
        return sum(len(pictures) for pictures in self._today(day, stored, today).values())

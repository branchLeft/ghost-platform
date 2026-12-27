"""Deletes older copies of one stored picture only when a proven sealed record
holds each of them at the version named. A library: no command line, no timer,
no network, and no store or service client of its own. Every deletion goes
through seal_matched_picture.delete_proven. See delete_sealed_picture.md.
"""

from __future__ import annotations

import dataclasses
import datetime
import enum
import hashlib
from collections.abc import Callable
from typing import Final, Protocol

from erase_tenant_media import (
    NULL_VERSION_ID,
    ObjectVersion,
    Refusal,
    StoreError,
    VersionedStore,
    blank_picture_sha256,
    check_object_name,
    folder_prefix,
)
from seal_matched_picture import (
    IMAGES_ROOT,
    SealedProof,
    delete_proven,
    family_key,
    family_versions,
)

RESIZED_PREFIXES: Final = ("size/", "format/")


class Answer(enum.Enum):
    EXACT = "exact"
    NEAR = "near"
    NONE = "none"
    UNAVAILABLE = "unavailable"


Ask = Callable[[bytes], Answer]


def answer_of(classification: object, match_type: object) -> Answer:
    """Turns the safety service's classification into an answer. A classification
    that is missing or not text is UNAVAILABLE; a match is EXACT only when the
    service says so."""
    if not isinstance(classification, str) or classification in ("", "unavailable"):
        return Answer.UNAVAILABLE
    if classification == "test":
        return Answer.EXACT
    if classification == "no-known-match":
        return Answer.NONE
    if classification == "csam":
        return Answer.EXACT if match_type == "exact" else Answer.NEAR
    return Answer.NEAR


class DailyLimit(Protocol):
    def take(self, folder: str, object_key: str) -> bool: ...


class Reason(enum.Enum):
    NOT_CONFIRMED = "not confirmed"
    NOT_COVERED = "newest version not the blank picture"
    NOT_SEALED = "version not in the sealed record"
    KEPT = "kept by the answer rules"
    LIMIT = "daily limit reached"
    LEFT_BEHIND = "deleted version still listed"
    REFUSED = "a deletion was refused"


@dataclasses.dataclass(frozen=True)
class Outcome:
    deleted: int
    kept: int
    retry: bool
    reasons: frozenset[Reason]

    @property
    def ring(self) -> bool:
        return bool(self.reasons)


class _Stop(enum.Enum):
    DONE = "done"
    NOT_COVERED = "not covered"
    REFUSED = "refused"
    FAILED = "failed"
    CHANGED = "changed"


def next_look(finished_at: datetime.datetime, looks_done: int) -> datetime.datetime | None:
    """When to look again: an hour after the finish, then a day after it, then
    never. Both times count from `finished_at`."""
    if finished_at.utcoffset() is None:
        raise Refusal("the finish time must carry a zone; nothing changed")
    if looks_done < 0:
        raise Refusal("the number of looks cannot be negative; nothing changed")
    if looks_done == 0:
        return finished_at + datetime.timedelta(hours=1)
    if looks_done == 1:
        return finished_at + datetime.timedelta(days=1)
    return None


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _images_root(folder: str) -> str:
    return folder_prefix(folder) + IMAGES_ROOT


def _is_resized(images: str, key: str) -> bool:
    return key[len(images) :].startswith(RESIZED_PREFIXES)


def _family_name(folder: str, object_key: str) -> str:
    """Checks the caller's name and returns the family's one name, which the
    daily limit counts. A resized copy is refused before the store is asked."""
    check_object_name(folder, object_key)
    images = _images_root(folder)
    if not object_key.startswith(images):
        raise Refusal("the picture is not under the folder's images; nothing changed")
    if _is_resized(images, object_key):
        raise Refusal("the name is a resized copy; nothing changed")
    return images + family_key(object_key[len(images) :])


def _list(store: VersionedStore, folder: str) -> list[ObjectVersion]:
    try:
        return store.list_versions(folder_prefix(folder))
    except StoreError:
        raise Refusal("the store could not be listed; nothing deleted") from None


def _read(store: VersionedStore, version: ObjectVersion) -> bytes:
    try:
        return store.read_version(version)
    except StoreError:
        raise Refusal("a stored version could not be read; nothing deleted") from None


def _read_checked(store: VersionedStore, proof: SealedProof, version: ObjectVersion) -> bytes:
    """Reads one version's bytes now. A covered version must hash to what was
    sealed, or nothing is deleted."""
    data = _read(store, version)
    if proof.covers(version):
        expected = proof.digests.get((version.key, version.version_id, version.kind))
        if expected is None or _sha(data) != expected:
            raise Refusal("a sealed version no longer holds what was sealed; nothing deleted")
    return data


class _AskFailed(Exception):
    """The safety service did not answer; nothing is deleted."""


def _ask(ask: Ask, data: bytes) -> Answer:
    try:
        return ask(data)
    except Exception as error:
        raise _AskFailed from error


def _newest_is_blank(store: VersionedStore, name: str, blank: str) -> bool | None:
    """Whether the newest version of exactly `name` is the blank picture now.
    None when the store failed while it was asked."""
    try:
        listed = [version for version in store.list_versions(name) if version.key == name]
        newest = [version for version in listed if version.is_latest]
        if len(newest) != 1:
            return False
        only = newest[0]
        if only.kind != "version" or only.version_id in ("", NULL_VERSION_ID):
            return False
        return _sha(store.read_version(only)) == blank
    except StoreError:
        return None


@dataclasses.dataclass(frozen=True)
class _Family:
    """The family as the first listing saw it, and a way to list it again."""

    store: VersionedStore
    folder: str
    object_key: str
    listed: frozenset[tuple[str, str, str]]

    def still_same(self) -> _Stop:
        """A version the first listing did not hold stops the run, and so does a
        failed listing. Versions that have gone are not a stop."""
        try:
            now = family_versions(_list(self.store, self.folder), self.folder, self.object_key)
        except Refusal:
            return _Stop.FAILED
        if any(_identity(version) not in self.listed for version in now):
            return _Stop.CHANGED
        return _Stop.DONE


def _delete_in_order(
    store: VersionedStore,
    proof: SealedProof,
    versions: list[ObjectVersion],
    blank: str,
    family: _Family | None,
) -> tuple[list[ObjectVersion], _Stop]:
    """Deletes the versions in the order given. Before each one, its name's newest
    version is checked again and, when `family` is given, the family is listed
    again. Returns those deleted and why the run stopped."""
    returned: list[ObjectVersion] = []
    for version in versions:
        blank_now = _newest_is_blank(store, version.key, blank)
        if blank_now is None:
            return returned, _Stop.FAILED
        if not blank_now:
            return returned, _Stop.NOT_COVERED
        if family is not None:
            state = family.still_same()
            if state is not _Stop.DONE:
                return returned, state
        try:
            delete_proven(store, proof, version)
        except Refusal:
            return returned, _Stop.REFUSED
        except StoreError:
            return returned, _Stop.FAILED
        returned.append(version)
    return returned, _Stop.DONE


def _identity(version: ObjectVersion) -> tuple[str, str, str]:
    return (version.key, version.version_id, version.kind)


def _split_listed(
    store: VersionedStore, folder: str, versions: list[ObjectVersion]
) -> tuple[list[ObjectVersion], list[ObjectVersion]]:
    """Splits the deleted versions into those no longer listed and those still
    listed. When the listing fails, every one counts as still listed."""
    if not versions:
        return [], []
    try:
        listed = {(v.key, v.version_id, v.kind) for v in _list(store, folder)}
    except Refusal:
        return [], list(versions)
    gone = [v for v in versions if (v.key, v.version_id, v.kind) not in listed]
    left = [v for v in versions if (v.key, v.version_id, v.kind) in listed]
    return gone, left


def remove_sealed(
    *,
    store: VersionedStore,
    proof: SealedProof,
    folder: str,
    object_key: str,
    ask: Ask,
    limit: DailyLimit,
) -> Outcome:
    """Deletes the older copies of one picture that the sealed record proves and
    the answers allow, in the order the rules give. Nothing is deleted unless
    every check before the deletions holds."""
    family_name = _family_name(folder, object_key)
    images = _images_root(folder)
    blank = blank_picture_sha256()
    family = family_versions(_list(store, folder), folder, object_key)
    if not family:
        raise Refusal("the picture has no versions in the listing; nothing changed")
    members = [version for version in family if version.kind == "version"]
    blank_of: dict[ObjectVersion, bool] = {}
    for version in members:
        blank_of[version] = _sha(_read_checked(store, proof, version)) == blank
    kept_before = sum(1 for version in members if not blank_of[version])

    reasons: set[Reason] = set()
    retry = False
    ok_names: set[str] = set()
    held_names: set[str] = set()
    for name in sorted({version.key for version in family}):
        newest = [version for version in family if version.key == name and version.is_latest]
        if (
            len(newest) == 1
            and newest[0].kind == "version"
            and newest[0].version_id not in ("", NULL_VERSION_ID)
            and blank_of[newest[0]]
        ):
            ok_names.add(name)
        else:
            reasons.add(Reason.NOT_COVERED)
            retry = True
            held_names.add(name)

    candidates = [version for version in members if not version.is_latest and version.key in ok_names]
    uncovered = [version for version in candidates if not proof.covers(version) and not blank_of[version]]
    if uncovered:
        reasons.add(Reason.NOT_SEALED)
        retry = True
        held_names.update(version.key for version in uncovered)
    if kept_before == 0:
        return Outcome(0, 0, retry, frozenset(reasons))
    full_size_held = any(_is_resized(images, name) for name in held_names)

    def full_size(version: ObjectVersion) -> bool:
        return not _is_resized(images, version.key)

    live = [version for version in candidates if proof.covers(version) and not blank_of[version]]
    wanted = set(live) | {version for version in members if full_size(version) and not blank_of[version]}

    answers: dict[ObjectVersion, Answer] = {}
    for version in [v for v in members if v in wanted]:
        data = _read_checked(store, proof, version)
        try:
            answer = _ask(ask, data)
        except _AskFailed:
            return Outcome(0, kept_before, True, frozenset(reasons))
        if not isinstance(answer, Answer) or answer is Answer.UNAVAILABLE:
            return Outcome(0, kept_before, True, frozenset(reasons))
        answers[version] = answer

    if not any(answers[v] is Answer.EXACT for v in live if full_size(v)):
        reasons.add(Reason.NOT_CONFIRMED)
        return Outcome(0, kept_before, retry, frozenset(reasons))

    full_exact = all(answers[v] is Answer.EXACT for v in wanted if full_size(v))
    doomed: list[ObjectVersion] = []
    for version in live:
        if full_size(version):
            allowed = answers[version] is Answer.EXACT
        else:
            allowed = answers[version] is Answer.EXACT or (answers[version] is Answer.NEAR and full_exact)
        if not allowed:
            reasons.add(Reason.KEPT)
        elif full_size(version) and full_size_held:
            continue
        else:
            doomed.append(version)

    if not doomed:
        return Outcome(0, kept_before, retry, frozenset(reasons))
    watch = _Family(store, folder, object_key, frozenset(_identity(version) for version in family))
    if watch.still_same() is not _Stop.DONE:
        return Outcome(0, kept_before, True, frozenset(reasons))
    if not limit.take(folder, family_name):
        reasons.add(Reason.LIMIT)
        return Outcome(0, kept_before, retry, frozenset(reasons))

    gone_total: list[ObjectVersion] = []
    left_total: list[ObjectVersion] = []
    stop = _Stop.DONE
    resized_first = [v for v in doomed if not full_size(v)]
    full_size_last = [v for v in doomed if full_size(v)]
    for index, phase in enumerate((resized_first, full_size_last)):
        if index > 0:
            stop = watch.still_same()
            if stop is not _Stop.DONE:
                break
        returned, stop = _delete_in_order(store, proof, phase, blank, watch if index == 0 else None)
        gone, left = _split_listed(store, folder, returned)
        gone_total += gone
        left_total += left
        if stop is not _Stop.DONE or left:
            break
    if stop is _Stop.DONE:
        stop = watch.still_same()
    if stop is _Stop.NOT_COVERED:
        reasons.add(Reason.NOT_COVERED)
    if stop is _Stop.REFUSED:
        reasons.add(Reason.REFUSED)
    if left_total:
        reasons.add(Reason.LEFT_BEHIND)
    removed = len(gone_total)
    retry = retry or stop is not _Stop.DONE or bool(left_total)
    return Outcome(removed, kept_before - removed, retry, frozenset(reasons))


def versions_left(store: VersionedStore, folder: str, object_key: str) -> int:
    """How many listed versions of the picture's family are not the blank
    picture. Delete markers do not count."""
    check_object_name(folder, object_key)
    blank = blank_picture_sha256()
    family = family_versions(_list(store, folder), folder, object_key)
    if not family:
        raise Refusal("the picture has no versions in the listing; nothing changed")
    count = 0
    for version in family:
        if version.kind == "version" and _sha(_read(store, version)) != blank:
            count += 1
    return count

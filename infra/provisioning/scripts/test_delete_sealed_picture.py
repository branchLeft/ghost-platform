"""Tests for delete_sealed_picture.py. The sealing comes from seal_matched_picture
with its StandInTools runner; the store is in memory; the pictures are generated
patterns, and the blank picture is the repository's own file. See
delete_sealed_picture.md.
"""

from __future__ import annotations

import base64
import dataclasses
import datetime
import hashlib
import os
import random
import shutil
import tempfile
import unittest
from collections.abc import Callable, Mapping
from typing import cast

import delete_sealed_picture as dsp
import erase_tenant_media as em
import seal_matched_picture as sm
import test_seal_matched_picture as tsm
from delete_sealed_picture import Answer, Outcome, Reason

FOLDER = tsm.FOLDER
IMAGES = tsm.IMAGES
OBJECT = tsm.OBJECT
ORIG = IMAGES + "2026/12/photo_o.png"
RESIZED = IMAGES + "size/w600/2026/12/photo.png"
FORMAT = IMAGES + "size/w600/format/webp/2026/12/photo.png"
OTHER = IMAGES + "2026/12/photo-2.png"
BLANK_PATH = os.path.join(os.path.dirname(os.path.abspath(em.__file__)), em.BLANK_PICTURE_FILE)
WHEN = tsm.WHEN


def blank_bytes() -> bytes:
    with open(BLANK_PATH, "rb") as handle:
        return base64.b64decode(handle.read().strip(), validate=True)


BLANK = blank_bytes()
assert len(BLANK) < 100  # generated patterns are at least 101 bytes, so they never equal it


class Store(tsm.FakeStore):
    """A store that forgets a version when it is deleted, unless told not to.
    Every call that matters is written to a shared log."""

    def __init__(self, objects: Mapping[em.ObjectVersion, bytes], log: list[str]) -> None:
        super().__init__(objects)
        self.log = log
        self.forget_on_delete = True
        self.fail_list = False
        self.fail_list_names: set[str] = set()
        self.fail_folder_list_after_delete = False
        self.fail_delete_at: int | None = None
        self.delete_calls = 0
        self.stubborn_names: set[str] = set()
        self.snapshots: list[tuple[em.ObjectVersion, dict[em.ObjectVersion, bytes]]] = []
        self.on_delete: Callable[[], None] | None = None

    def list_versions(self, prefix: str) -> list[em.ObjectVersion]:
        self.log.append("list")
        if self.fail_list or prefix in self.fail_list_names:
            raise em.StoreError("list failed", 500)
        if self.fail_folder_list_after_delete and prefix == em.folder_prefix(FOLDER) and self.delete_calls >= 1:
            raise em.StoreError("list failed", 500)
        return super().list_versions(prefix)

    def read_version(self, version_: em.ObjectVersion) -> bytes:
        self.log.append("read")
        if version_ not in self.objects:
            raise em.StoreError("the version is no longer stored", 404)
        return super().read_version(version_)

    def delete_version(self, version_: em.ObjectVersion) -> None:
        self.delete_calls += 1
        if self.delete_calls == self.fail_delete_at:
            raise em.StoreError("delete failed", 500)
        self.log.append("delete")
        self.deleted.append(version_)
        self.snapshots.append((version_, dict(self.objects)))
        if self.forget_on_delete and version_.key not in self.stubborn_names:
            del self.objects[version_]
        if self.on_delete is not None:
            self.on_delete()


class Asker:
    """Answers by the bytes asked about. Unknown bytes are NONE."""

    def __init__(self, answers: Mapping[bytes, Answer], log: list[str]) -> None:
        self.answers = answers
        self.log = log
        self.asked: list[bytes] = []
        self.error: Exception | None = None
        self.calls = 0
        self.on_call: tuple[int, Callable[[], None]] | None = None

    def __call__(self, data: bytes) -> Answer:
        self.log.append("ask")
        self.asked.append(data)
        self.calls += 1
        if self.on_call is not None and self.calls == self.on_call[0]:
            self.on_call[1]()
        if self.error is not None:
            raise self.error
        return self.answers.get(data, Answer.NONE)


class Limit:
    def __init__(self, log: list[str]) -> None:
        self.log = log
        self.allowed = True
        self.error: Exception | None = None
        self.calls: list[tuple[str, str]] = []

    def take(self, folder: str, object_key: str) -> bool:
        self.log.append("limit")
        self.calls.append((folder, object_key))
        if self.error is not None:
            raise self.error
        return self.allowed


class World:
    """One picture sealed with its family, then covered by a blank newest
    version of each full-size and resized name."""

    def __init__(self, directory: str) -> None:
        self.directory = directory
        self.log: list[str] = []
        self.answers: dict[bytes, Answer] = {}
        self.store = Store({}, self.log)
        self.ask = Asker(self.answers, self.log)
        self.limit = Limit(self.log)
        self.seed = 0
        self.proof: sm.SealedProof | None = None

    def fresh(self, answer: Answer) -> bytes:
        self.seed += 1
        data = tsm.pattern(self.seed, 100 + self.seed)
        self.answers[data] = answer
        return data

    def put(self, name: str, vid: str, data: bytes, *, latest: bool = False, kind: str = "version") -> None:
        self.store.objects[em.ObjectVersion(name, vid, kind, latest)] = data

    def find(self, name: str, vid: str) -> em.ObjectVersion:
        return next(v for v in self.store.objects if v.key == name and v.version_id == vid)

    def newest(self, name: str) -> em.ObjectVersion:
        return next(v for v in self.store.objects if v.key == name and v.is_latest)

    def replace_newest(self, name: str, data: bytes, version_id: str | None = None) -> None:
        old = self.newest(name)
        del self.store.objects[old]
        self.store.objects[em.ObjectVersion(name, version_id or old.version_id, "version", True)] = data

    def set_answer(self, name: str, vid: str, answer: Answer) -> None:
        self.answers[self.store.objects[self.find(name, vid)]] = answer

    def sealed(self) -> sm.SealedProof:
        assert self.proof is not None
        return self.proof

    def deleted_keys(self) -> set[tuple[str, str]]:
        return {(v.key, v.version_id) for v in self.store.deleted}


def build(directory: str) -> World:
    w = World(directory)
    w.put(OBJECT, "v1", w.fresh(Answer.EXACT))
    w.put(OBJECT, "v2", w.fresh(Answer.EXACT))
    w.put(OBJECT, "v3", w.fresh(Answer.EXACT), latest=True)
    w.put(OBJECT, "m1", b"", kind="delete_marker")
    w.put(ORIG, "o1", w.fresh(Answer.EXACT))
    w.put(ORIG, "ob", BLANK)
    w.put(ORIG, "o2", w.fresh(Answer.EXACT), latest=True)
    w.put(RESIZED, "r1", w.fresh(Answer.NEAR))
    w.put(RESIZED, "r2", w.fresh(Answer.NEAR), latest=True)
    w.put(FORMAT, "f1", w.fresh(Answer.NEAR), latest=True)
    w.put(OTHER, "x1", w.fresh(Answer.NONE), latest=True)
    w.proof = seal_world(w, directory)
    for name in (OBJECT, ORIG, RESIZED, FORMAT):
        old = w.newest(name)
        w.store.objects[em.ObjectVersion(old.key, old.version_id, "version", False)] = w.store.objects.pop(old)
        w.put(name, "blank", BLANK, latest=True)
    return w


def run(w: World, *, object_key: str = OBJECT, proof: sm.SealedProof | None = None) -> Outcome:
    return dsp.remove_sealed(
        store=w.store,
        proof=proof or w.sealed(),
        folder=FOLDER,
        object_key=object_key,
        ask=w.ask,
        limit=w.limit,
    )


FULL_NAMES = frozenset({OBJECT, ORIG})
FAMILY_NAMES = (OBJECT, ORIG, RESIZED, FORMAT)
RESIZED_NAMES = (RESIZED, FORMAT)
ANSWERS = (Answer.EXACT, Answer.NEAR, Answer.NONE)


def seal_world(w: World, directory: str) -> sm.SealedProof:
    return sm.seal(
        store=w.store,
        register=tsm.REGISTER,
        folder=FOLDER,
        bucket=tsm.BUCKET,
        object_key=OBJECT,
        context=tsm.CONTEXT,
        evidence_recipient=tsm.FAKE_RECIPIENT,
        directory=directory,
        clock=tsm.clock,
        run=tsm.StandInTools(),
    )


def cover(w: World, name: str, tag: str) -> None:
    """Makes a blank version the newest of `name`; the old newest stays as an older version."""
    for old in [v for v in w.store.objects if v.key == name and v.is_latest]:
        w.store.objects[em.ObjectVersion(old.key, old.version_id, old.kind, False)] = w.store.objects.pop(old)
    w.put(name, tag, BLANK, latest=True)


def disturb(w: World, rng: random.Random, *, write_during_ask: bool, failures: bool) -> None:
    """Changes some answers, adds older versions the record does not hold, and
    replaces some newest versions with pictures. Every random draw is made whether
    or not it is used, so one seed gives the same world with or without failures."""
    for data in list(w.store.objects.values()):
        if data not in (BLANK, b"") and rng.random() < 0.25:
            w.answers[data] = rng.choice(ANSWERS)
    for name in FAMILY_NAMES:
        roll = rng.random()
        if roll < 0.1:
            w.put(name, f"extra{len(w.store.objects)}", w.fresh(rng.choice(ANSWERS)))
        elif roll < 0.2:
            w.replace_newest(name, w.fresh(rng.choice(ANSWERS)), "nonblank")
    fail_roll, fail_at = rng.random(), rng.randint(1, 8)
    if failures and fail_roll < 0.2:
        w.store.fail_delete_at = fail_at
    write_roll, write_at, write_name = rng.random(), rng.randint(1, 8), rng.choice(FAMILY_NAMES)
    write_answer = rng.choice(ANSWERS)
    if write_during_ask and write_roll < 0.3:

        def write() -> None:
            w.replace_newest(write_name, w.fresh(write_answer), "late")

        w.ask.on_call = (write_at, write)


def blank_newest(objects: Mapping[em.ObjectVersion, bytes], name: str) -> bool:
    newest = [v for v in objects if v.key == name and v.is_latest]
    return (
        len(newest) == 1
        and newest[0].kind == "version"
        and newest[0].version_id not in ("", "null")
        and objects[newest[0]] == BLANK
    )


def non_blank_left(objects: Mapping[em.ObjectVersion, bytes]) -> set[bytes]:
    return {data for v, data in objects.items() if v.key in FAMILY_NAMES and v.kind == "version" and data != BLANK}


class AnswerOfTests(unittest.TestCase):
    def test_test_classification_is_exact(self) -> None:
        self.assertIs(dsp.answer_of("test", None), Answer.EXACT)
        self.assertIs(dsp.answer_of("test", "near"), Answer.EXACT)

    def test_csam_with_exact_match_is_exact(self) -> None:
        self.assertIs(dsp.answer_of("csam", "exact"), Answer.EXACT)

    def test_csam_with_another_match_is_near(self) -> None:
        self.assertIs(dsp.answer_of("csam", "near"), Answer.NEAR)

    def test_no_known_match_is_none(self) -> None:
        self.assertIs(dsp.answer_of("no-known-match", None), Answer.NONE)

    def test_unavailable_is_unavailable(self) -> None:
        self.assertIs(dsp.answer_of("unavailable", None), Answer.UNAVAILABLE)

    def test_non_string_classification_is_unavailable(self) -> None:
        for bad in (None, 3, b"test"):
            self.assertIs(dsp.answer_of(bad, None), Answer.UNAVAILABLE)

    def test_empty_classification_is_unavailable(self) -> None:
        self.assertIs(dsp.answer_of("", "exact"), Answer.UNAVAILABLE)

    def test_other_string_is_near(self) -> None:
        self.assertIs(dsp.answer_of("something-else", None), Answer.NEAR)

    def test_csam_without_an_exact_match_type_is_near(self) -> None:
        for match_type in (None, 3, "", "unavailable", "near"):
            with self.subTest(match_type=match_type):
                self.assertIs(dsp.answer_of("csam", match_type), Answer.NEAR)


class NextLookTests(unittest.TestCase):
    FINISHED = datetime.datetime(2026, 12, 23, 1, 2, 3, tzinfo=datetime.UTC)

    def test_first_look_is_one_hour_after(self) -> None:
        self.assertEqual(dsp.next_look(self.FINISHED, 0), self.FINISHED + datetime.timedelta(hours=1))

    def test_second_look_is_one_day_after(self) -> None:
        self.assertEqual(dsp.next_look(self.FINISHED, 1), self.FINISHED + datetime.timedelta(days=1))

    def test_no_look_after_two_looks(self) -> None:
        self.assertIsNone(dsp.next_look(self.FINISHED, 2))

    def test_finish_time_without_zone_is_refused(self) -> None:
        with self.assertRaises(em.Refusal):
            dsp.next_look(datetime.datetime(2026, 1, 1), 0)

    def test_negative_looks_are_refused(self) -> None:
        with self.assertRaises(em.Refusal):
            dsp.next_look(self.FINISHED, -1)


class RemoveSealedTests(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.directory, True)
        self.w = build(self.directory)

    def test_default_world_deletes_every_older_copy_and_nothing_else(self) -> None:
        outcome = run(self.w)
        self.assertEqual(outcome, Outcome(8, 0, False, frozenset()))
        self.assertIn(self.w.find(OBJECT, "m1"), self.w.store.objects)
        self.assertIn(self.w.find(OTHER, "x1"), self.w.store.objects)

    def test_the_object_name_is_checked_before_the_store_is_asked(self) -> None:
        self.w.log.clear()
        for bad in (IMAGES + "2026/12/ph*to.png", RESIZED, FORMAT):
            with self.subTest(name=bad):
                with self.assertRaises(em.Refusal):
                    run(self.w, object_key=bad)
                self.assertEqual(self.w.log, [])

    def test_rule1_empty_family_is_refused(self) -> None:
        with self.assertRaises(em.Refusal):
            run(self.w, object_key=IMAGES + "2026/12/nothing.png")
        self.assertEqual(self.w.store.deleted, [])

    def test_rule2_newest_must_be_the_blank_picture(self) -> None:
        self.w.replace_newest(OBJECT, self.w.fresh(Answer.EXACT))
        outcome = run(self.w)
        self.assertIn(Reason.NOT_COVERED, outcome.reasons)
        self.assertFalse({(OBJECT, v) for v in ("v1", "v2", "v3")} & self.w.deleted_keys())
        self.assertEqual(outcome.deleted, 5)

    def test_rule2_newest_must_be_a_version_not_a_marker(self) -> None:
        del self.w.store.objects[self.w.newest(OBJECT)]
        self.w.put(OBJECT, "bm", b"", latest=True, kind="delete_marker")
        outcome = run(self.w)
        self.assertIn(Reason.NOT_COVERED, outcome.reasons)
        self.assertFalse({(OBJECT, v) for v in ("v1", "v2", "v3")} & self.w.deleted_keys())

    def test_rule2_null_newest_version_id_is_not_covered(self) -> None:
        self.w.replace_newest(OBJECT, BLANK, em.NULL_VERSION_ID)
        outcome = run(self.w)
        self.assertIn(Reason.NOT_COVERED, outcome.reasons)
        self.assertFalse({(OBJECT, v) for v in ("v1", "v2", "v3")} & self.w.deleted_keys())

    def test_rule2_two_newest_versions_are_not_covered(self) -> None:
        self.w.put(OBJECT, "dup", BLANK, latest=True)
        outcome = run(self.w)
        self.assertIn(Reason.NOT_COVERED, outcome.reasons)
        self.assertFalse({(OBJECT, v) for v in ("v1", "v2", "v3")} & self.w.deleted_keys())

    def test_rule3_older_delete_markers_are_left_alone_and_not_counted(self) -> None:
        outcome = run(self.w)
        self.assertIn(self.w.find(OBJECT, "m1"), self.w.store.objects)
        self.assertEqual(outcome.kept, 0)

    def test_rule4_uncovered_older_version_is_not_deleted_and_retries(self) -> None:
        self.w.put(OBJECT, "v0", self.w.fresh(Answer.EXACT))
        outcome = run(self.w)
        self.assertNotIn((OBJECT, "v0"), self.w.deleted_keys())
        self.assertIn(Reason.NOT_SEALED, outcome.reasons)
        self.assertTrue(outcome.retry)
        self.assertTrue(outcome.ring)
        self.assertEqual((outcome.deleted, outcome.kept), (8, 1))

    def test_rule4_is_the_only_gate_on_an_uncovered_candidate(self) -> None:
        proof = self.w.sealed()
        v1 = self.w.find(OBJECT, "v1")
        left_out = dataclasses.replace(
            proof, covered=proof.covered - {(v1.key, v1.version_id, v1.kind)}, token=sm._PROOF_TOKEN
        )
        outcome = run(self.w, proof=left_out)
        self.assertNotIn(v1, self.w.store.deleted)
        self.assertIn(Reason.NOT_SEALED, outcome.reasons)
        self.assertEqual(outcome.deleted, 7)

    def test_rule5_digest_mismatch_refuses_and_deletes_nothing(self) -> None:
        self.w.store.objects[self.w.find(OBJECT, "v2")] = b"changed"
        with self.assertRaises(em.Refusal):
            run(self.w)
        self.assertEqual(self.w.store.deleted, [])

    def test_rule5_blank_older_version_is_not_asked_deleted_or_kept(self) -> None:
        outcome = run(self.w)
        self.assertNotIn(BLANK, self.w.ask.asked)
        self.assertNotIn((ORIG, "ob"), self.w.deleted_keys())
        self.assertEqual(outcome.kept, 0)

    def test_rule6_unavailable_answer_deletes_nothing_and_retries(self) -> None:
        self.w.set_answer(RESIZED, "r1", Answer.UNAVAILABLE)
        outcome = run(self.w)
        self.assertEqual(outcome.deleted, 0)
        self.assertTrue(outcome.retry)
        self.assertEqual(outcome.reasons, frozenset())
        self.assertEqual(self.w.store.deleted, [])

    def test_rule6_ask_exception_deletes_nothing_and_retries(self) -> None:
        self.w.ask.error = RuntimeError("the safety service is down")
        outcome = run(self.w)
        self.assertEqual(outcome.deleted, 0)
        self.assertTrue(outcome.retry)
        self.assertEqual(outcome.reasons, frozenset())
        self.assertNotIn("delete", self.w.log)

    def test_rule6_every_candidate_is_asked_before_any_deletion(self) -> None:
        run(self.w)
        self.assertEqual(len(self.w.ask.asked), 8)
        last_ask = max(i for i, entry in enumerate(self.w.log) if entry == "ask")
        self.assertLess(last_ask, self.w.log.index("delete"))

    def test_rule7_not_confirmed_when_no_full_size_candidate_is_exact(self) -> None:
        for vid in ("v1", "v2", "v3"):
            self.w.set_answer(OBJECT, vid, Answer.NEAR)
        for vid in ("o1", "o2"):
            self.w.set_answer(ORIG, vid, Answer.NEAR)
        outcome = run(self.w)
        self.assertEqual(outcome, Outcome(0, 8, False, frozenset({Reason.NOT_CONFIRMED})))
        self.assertEqual(self.w.limit.calls, [])

    def test_rule7_resized_exact_alone_does_not_confirm(self) -> None:
        for vid in ("v1", "v2", "v3"):
            self.w.set_answer(OBJECT, vid, Answer.NONE)
        for vid in ("o1", "o2"):
            self.w.set_answer(ORIG, vid, Answer.NONE)
        self.w.set_answer(RESIZED, "r1", Answer.EXACT)
        outcome = run(self.w)
        self.assertIn(Reason.NOT_CONFIRMED, outcome.reasons)
        self.assertEqual(outcome.deleted, 0)

    def test_rule7_one_exact_full_size_candidate_confirms(self) -> None:
        for vid in ("v2", "v3"):
            self.w.set_answer(OBJECT, vid, Answer.NONE)
        for vid in ("o1", "o2"):
            self.w.set_answer(ORIG, vid, Answer.NONE)
        only_exact = self.w.find(OBJECT, "v1")
        outcome = run(self.w)
        self.assertEqual(self.w.store.deleted, [only_exact])
        self.assertIn(Reason.KEPT, outcome.reasons)
        self.assertNotIn(Reason.NOT_CONFIRMED, outcome.reasons)

    def test_rule8_resized_exact_is_deleted_even_with_a_near_full_size_version(self) -> None:
        self.w.set_answer(RESIZED, "r1", Answer.EXACT)
        self.w.set_answer(ORIG, "o1", Answer.NEAR)
        outcome = run(self.w)
        self.assertIn((RESIZED, "r1"), self.w.deleted_keys())
        self.assertNotIn((RESIZED, "r2"), self.w.deleted_keys())
        self.assertNotIn((ORIG, "o1"), self.w.deleted_keys())
        self.assertIn(Reason.KEPT, outcome.reasons)

    def test_rule8_resized_none_is_kept(self) -> None:
        self.w.set_answer(RESIZED, "r1", Answer.NONE)
        outcome = run(self.w)
        self.assertNotIn((RESIZED, "r1"), self.w.deleted_keys())
        self.assertIn(Reason.KEPT, outcome.reasons)

    def test_rule8_near_full_size_version_keeps_every_resized_copy(self) -> None:
        self.w.set_answer(ORIG, "o1", Answer.NEAR)
        outcome = run(self.w)
        self.assertNotIn((ORIG, "o1"), self.w.deleted_keys())
        self.assertEqual(self.w.deleted_keys(), {(OBJECT, "v1"), (OBJECT, "v2"), (OBJECT, "v3"), (ORIG, "o2")})
        self.assertEqual(outcome.deleted, 4)
        self.assertIn(Reason.KEPT, outcome.reasons)

    def test_rule8_newest_full_size_version_must_be_exact(self) -> None:
        self.w.replace_newest(OBJECT, self.w.fresh(Answer.NONE))
        outcome = run(self.w)
        self.assertEqual({(RESIZED, "r1"), (RESIZED, "r2"), (FORMAT, "f1")} & self.w.deleted_keys(), set())
        self.assertEqual({(ORIG, "o1"), (ORIG, "o2")}, self.w.deleted_keys())
        self.assertEqual(outcome.deleted, 2)

    def test_rule8_uncovered_full_size_version_must_be_exact(self) -> None:
        self.w.put(OBJECT, "v0", self.w.fresh(Answer.NONE))
        outcome = run(self.w)
        self.assertEqual({(RESIZED, "r1"), (RESIZED, "r2"), (FORMAT, "f1")} & self.w.deleted_keys(), set())
        self.assertNotIn((OBJECT, "v0"), self.w.deleted_keys())
        self.assertIn(Reason.NOT_SEALED, outcome.reasons)

    def test_rule9_refused_limit_deletes_nothing_with_reason_limit(self) -> None:
        self.w.limit.allowed = False
        outcome = run(self.w)
        self.assertEqual(outcome, Outcome(0, 8, False, frozenset({Reason.LIMIT})))
        self.assertNotIn("delete", self.w.log)

    def test_rule9_limit_is_not_touched_when_nothing_may_go(self) -> None:
        self.w.set_answer(OBJECT, "v1", Answer.NEAR)
        self.w.set_answer(OBJECT, "v2", Answer.NEAR)
        self.w.set_answer(OBJECT, "v3", Answer.NEAR)
        self.w.set_answer(ORIG, "o1", Answer.NEAR)
        self.w.set_answer(ORIG, "o2", Answer.NEAR)
        run(self.w)
        self.assertEqual(self.w.limit.calls, [])

    def test_rule9_limit_refusal_passes_through_with_nothing_deleted(self) -> None:
        self.w.limit.error = em.Refusal("the day's count cannot be read; nothing changed")
        with self.assertRaises(em.Refusal):
            run(self.w)
        self.assertEqual(self.w.store.deleted, [])

    def test_limit_is_taken_once_and_before_the_first_deletion(self) -> None:
        run(self.w)
        self.assertEqual(len(self.w.limit.calls), 1)
        self.assertEqual(self.w.log.count("limit"), 1)
        self.assertLess(self.w.log.index("limit"), self.w.log.index("delete"))

    def test_rule10_left_behind_version_is_reported_and_retried(self) -> None:
        self.w.store.forget_on_delete = False
        outcome = run(self.w)
        self.assertIn(Reason.LEFT_BEHIND, outcome.reasons)
        self.assertTrue(outcome.retry)
        self.assertEqual((outcome.deleted, outcome.kept), (0, 8))

    def test_record_changed_before_deletion_deletes_nothing(self) -> None:
        with open(self.w.sealed().path, "ab") as handle:
            handle.write(b"x")
        outcome = run(self.w)
        self.assertEqual(outcome.deleted, 0)
        self.assertTrue(outcome.retry)
        self.assertIn(Reason.REFUSED, outcome.reasons)
        self.assertEqual(self.w.store.deleted, [])

    def test_store_read_failure_deletes_nothing(self) -> None:
        self.w.store.reads = 0
        self.w.store.fail_read_at = 3
        with self.assertRaises(em.Refusal):
            run(self.w)
        self.assertEqual(self.w.store.deleted, [])

    def test_store_listing_failure_deletes_nothing(self) -> None:
        self.w.store.fail_list = True
        with self.assertRaises(em.Refusal):
            run(self.w)
        self.assertEqual(self.w.store.deleted, [])

    def test_module_never_calls_delete_version(self) -> None:
        with open(dsp.__file__, encoding="utf-8") as handle:
            self.assertEqual(handle.read().count("delete_version("), 0)


class StoppedRunTests(unittest.TestCase):
    def new_world(self) -> World:
        directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, directory, True)
        return build(directory)

    def test_a_stopped_run_can_be_finished_at_every_deletion(self) -> None:
        for position in range(1, 9):
            with self.subTest(position=position):
                w = self.new_world()
                w.store.fail_delete_at = position
                first = run(w)
                self.assertTrue(first.retry)
                w.store.fail_delete_at = None
                run(w)
                self.assertEqual(dsp.versions_left(w.store, FOLDER, OBJECT), 0)

    def test_a_resized_version_still_listed_keeps_every_full_size_copy(self) -> None:
        w = self.new_world()
        w.store.stubborn_names = {RESIZED}
        outcome = run(w)
        self.assertIn(Reason.LEFT_BEHIND, outcome.reasons)
        self.assertTrue(outcome.retry)
        self.assertEqual(w.deleted_keys(), {(RESIZED, "r1"), (RESIZED, "r2"), (FORMAT, "f1")})
        self.assertIn((RESIZED, "r1"), {(v.key, v.version_id) for v in w.store.objects})


class NothingLeftTests(unittest.TestCase):
    def test_second_run_after_a_complete_run_is_success(self) -> None:
        directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, directory, True)
        w = build(directory)
        run(w)
        asked = len(w.ask.asked)
        second = run(w)
        self.assertEqual(second, Outcome(0, 0, False, frozenset()))
        self.assertEqual(len(w.ask.asked), asked)
        self.assertEqual(len(w.limit.calls), 1)

    def test_older_blank_version_outside_the_proof_gives_no_reason(self) -> None:
        directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, directory, True)
        w = build(directory)
        w.put(OBJECT, "bz", BLANK)
        outcome = run(w)
        self.assertEqual(outcome, Outcome(8, 0, False, frozenset()))


class VersionsLeftTests(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.directory, True)
        self.w = build(self.directory)

    def test_counts_non_blank_versions_only(self) -> None:
        self.assertEqual(dsp.versions_left(self.w.store, FOLDER, OBJECT), 8)
        run(self.w)
        self.assertEqual(dsp.versions_left(self.w.store, FOLDER, OBJECT), 0)

    def test_read_failure_raises(self) -> None:
        self.w.store.reads = 0
        self.w.store.fail_read_at = 1
        with self.assertRaises(em.Refusal):
            dsp.versions_left(self.w.store, FOLDER, OBJECT)

    def test_empty_family_is_refused(self) -> None:
        with self.assertRaises(em.Refusal):
            dsp.versions_left(self.w.store, FOLDER, IMAGES + "2026/12/nothing.png")


def scratch(case: unittest.TestCase) -> str:
    directory = tempfile.mkdtemp()
    case.addCleanup(shutil.rmtree, directory, True)
    return directory


class FamilyNameTests(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.directory, True)
        self.w = build(self.directory)

    def test_a_caller_naming_the_original_gets_the_same_family_and_one_limit_name(self) -> None:
        outcome = run(self.w, object_key=ORIG)
        self.assertEqual(outcome, Outcome(8, 0, False, frozenset()))
        self.assertEqual(self.w.limit.calls, [(FOLDER, OBJECT)])

    def test_versions_left_counts_a_resized_name_of_the_family(self) -> None:
        self.assertEqual(dsp.versions_left(self.w.store, FOLDER, RESIZED), 8)


class HoldBackTests(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.directory, True)
        self.w = build(self.directory)

    def test_a_resized_name_not_covered_holds_back_full_size_copies(self) -> None:
        self.w.replace_newest(RESIZED, self.w.fresh(Answer.EXACT))
        outcome = run(self.w)
        self.assertEqual(self.w.deleted_keys(), {(FORMAT, "f1")})
        self.assertEqual(outcome, Outcome(1, 8, True, frozenset({Reason.NOT_COVERED})))
        self.assertEqual(len(self.w.limit.calls), 1)

    def test_a_resized_name_not_sealed_holds_back_full_size_copies(self) -> None:
        self.w.put(RESIZED, "r0", self.w.fresh(Answer.EXACT))
        outcome = run(self.w)
        self.assertEqual(self.w.deleted_keys(), {(RESIZED, "r1"), (RESIZED, "r2"), (FORMAT, "f1")})
        self.assertEqual(outcome, Outcome(3, 6, True, frozenset({Reason.NOT_SEALED})))

    def test_an_uncovered_full_size_version_does_not_hold_back_other_full_size_copies(self) -> None:
        self.w.put(ORIG, "o0", self.w.fresh(Answer.EXACT))
        outcome = run(self.w)
        self.assertEqual(outcome, Outcome(8, 1, True, frozenset({Reason.NOT_SEALED})))

    def test_a_resized_copy_kept_by_its_answer_does_not_hold_back_full_size_copies(self) -> None:
        self.w.set_answer(RESIZED, "r1", Answer.NONE)
        outcome = run(self.w)
        self.assertNotIn((RESIZED, "r1"), self.w.deleted_keys())
        self.assertIn((OBJECT, "v1"), self.w.deleted_keys())
        self.assertEqual(outcome, Outcome(7, 1, False, frozenset({Reason.KEPT})))

    def test_held_back_run_with_nothing_to_delete_does_not_ask_the_limit(self) -> None:
        self.w.replace_newest(RESIZED, self.w.fresh(Answer.NONE))
        self.w.set_answer(FORMAT, "f1", Answer.NONE)
        outcome = run(self.w)
        self.assertEqual(outcome.deleted, 0)
        self.assertEqual(self.w.limit.calls, [])
        self.assertTrue(outcome.retry)


class RecheckTests(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.directory, True)
        self.w = build(self.directory)

    def test_a_newest_replaced_during_the_resized_group_stops_the_run(self) -> None:
        def replace_original_once() -> None:
            if self.w.store.on_delete is not None:
                self.w.store.on_delete = None
                self.w.replace_newest(ORIG, self.w.fresh(Answer.EXACT), "late")

        self.w.store.on_delete = replace_original_once
        outcome = run(self.w)
        self.assertEqual(self.w.deleted_keys(), {(RESIZED, "r1")})
        self.assertEqual(outcome, Outcome(1, 7, True, frozenset()))

    def test_a_failed_newest_check_stops_with_retry_and_no_reason(self) -> None:
        def fail_resized_listing_once() -> None:
            if self.w.store.on_delete is not None:
                self.w.store.on_delete = None
                self.w.store.fail_list_names = {RESIZED}

        self.w.store.on_delete = fail_resized_listing_once
        outcome = run(self.w)
        self.assertEqual(self.w.deleted_keys(), {(RESIZED, "r1")})
        self.assertEqual(outcome, Outcome(1, 7, True, frozenset()))

    def test_a_failed_second_listing_counts_as_still_listed_and_no_full_size_copy_goes(self) -> None:
        self.w.store.fail_folder_list_after_delete = True
        outcome = run(self.w)
        self.assertEqual(self.w.deleted_keys(), {(RESIZED, "r1")})
        self.assertEqual(outcome, Outcome(0, 8, True, frozenset({Reason.LEFT_BEHIND})))


class FailureTests(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.directory, True)
        self.w = build(self.directory)

    def test_a_refused_deletion_stops_the_run_with_the_refused_reason(self) -> None:
        path = self.w.sealed().path

        def change_record_once() -> None:
            if self.w.store.on_delete is not None:
                self.w.store.on_delete = None
                with open(path, "ab") as handle:
                    handle.write(b"x")

        self.w.store.on_delete = change_record_once
        outcome = run(self.w)
        self.assertEqual(len(self.w.store.deleted), 1)
        self.assertEqual(outcome, Outcome(1, 7, True, frozenset({Reason.REFUSED})))

    def test_a_store_error_on_delete_stops_with_retry_and_no_reason(self) -> None:
        self.w.store.fail_delete_at = 2
        outcome = run(self.w)
        self.assertEqual(outcome, Outcome(1, 7, True, frozenset()))

    def test_an_ask_result_that_is_not_an_answer_deletes_nothing(self) -> None:
        outcome = dsp.remove_sealed(
            store=self.w.store,
            proof=self.w.sealed(),
            folder=FOLDER,
            object_key=OBJECT,
            ask=cast(dsp.Ask, lambda data: "exact"),
            limit=self.w.limit,
        )
        self.assertEqual(outcome, Outcome(0, 8, True, frozenset()))
        self.assertEqual(self.w.store.deleted, [])
        self.assertEqual(self.w.limit.calls, [])


class RandomWorldTests(unittest.TestCase):
    def world(self) -> World:
        return build(scratch(self))

    def check_run(self, w: World, start: dict[em.ObjectVersion, bytes], outcome: Outcome) -> None:
        covered = w.sealed().covered
        digests = w.sealed().digests
        resized_held = any(
            not blank_newest(start, name)
            or any(
                v.key == name and not v.is_latest and v.kind == "version" and start[v] != BLANK
                and (v.key, v.version_id, v.kind) not in covered
                for v in start
            )
            for name in RESIZED_NAMES
        )
        for version, before in w.store.snapshots:
            key = (version.key, version.version_id, version.kind)
            data = before[version]
            self.assertIn(key, covered)
            self.assertEqual(hashlib.sha256(data).hexdigest(), digests[key])
            self.assertTrue(blank_newest(before, version.key))
            answer = w.answers.get(data, Answer.NONE)
            if version.key in FULL_NAMES:
                self.assertFalse(resized_held)
                self.assertIs(answer, Answer.EXACT)
            else:
                full_bytes = [b for v, b in before.items() if v.key in FULL_NAMES and v.kind == "version" and b != BLANK]
                full_exact = all(w.answers.get(b, Answer.NONE) is Answer.EXACT for b in full_bytes)
                self.assertTrue(answer is Answer.EXACT or (answer is Answer.NEAR and full_exact))
        if non_blank_left(w.store.objects):
            self.assertTrue(outcome.retry or outcome.ring)

    def test_seeded_worlds_delete_only_what_the_rules_allow(self) -> None:
        rng = random.Random(5)
        ran = 0
        for number in range(200):
            with self.subTest(world=number):
                w = self.world()
                disturb(w, rng, write_during_ask=True, failures=True)
                start = dict(w.store.objects)
                try:
                    outcome = run(w)
                except em.Refusal:
                    self.assertEqual(w.store.deleted, [])
                    continue
                ran += 1
                self.check_run(w, start, outcome)
        self.assertGreater(ran, 150)

    def test_the_end_does_not_depend_on_the_trouble(self) -> None:
        for number in range(200):
            with self.subTest(world=number):
                troubled = self.world()
                disturb(troubled, random.Random(number), write_during_ask=False, failures=True)
                clean = self.world()
                disturb(clean, random.Random(number), write_during_ask=False, failures=False)
                for name in FAMILY_NAMES:
                    cover(clean, name, "covered")
                clean.proof = seal_world(clean, scratch(self))
                reference = run(clean)
                self.assertFalse(reference.retry)
                outcome = run(troubled)
                for attempt in range(5):
                    if not outcome.retry:
                        break
                    troubled.store.fail_delete_at = None
                    for name in FAMILY_NAMES:
                        cover(troubled, name, f"covered{attempt}")
                    troubled.proof = seal_world(troubled, scratch(self))
                    outcome = run(troubled)
                self.assertFalse(outcome.retry)
                self.assertEqual(non_blank_left(troubled.store.objects), non_blank_left(clean.store.objects))



def run_with_hook(case: unittest.TestCase, hook: Callable[[World], None]) -> tuple[World, Outcome]:
    """Runs the picture once; `hook` fires after the first deletion only."""
    w = build(scratch(case))
    fired: list[bool] = []

    def once() -> None:
        if not fired:
            fired.append(True)
            hook(w)

    w.store.on_delete = once
    return w, run(w)


class LateWriteTests(unittest.TestCase):
    """Writes made during the last ask are seen by the listing before a group."""

    def setUp(self) -> None:
        self.directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.directory, True)
        self.w = build(self.directory)

    def test_a_new_resized_name_written_during_the_last_ask_stops_before_any_deletion(self) -> None:
        newcomer = IMAGES + "size/w300/2026/12/photo.png"
        self.w.ask.on_call = (8, lambda: self.w.put(newcomer, "n1", self.w.fresh(Answer.NEAR), latest=True))
        outcome = run(self.w)
        self.assertEqual(self.w.store.deleted, [])
        self.assertEqual(self.w.limit.calls, [])
        self.assertEqual(outcome, Outcome(0, 8, True, frozenset()))
        cover(self.w, newcomer, "blank")
        self.w.proof = seal_world(self.w, scratch(self))
        run(self.w)
        self.assertEqual(dsp.versions_left(self.w.store, FOLDER, OBJECT), 0)

    def test_a_blank_only_resized_name_rewritten_during_the_last_ask_stops_before_any_deletion(self) -> None:
        del self.w.store.objects[self.w.find(RESIZED, "r1")]
        del self.w.store.objects[self.w.find(RESIZED, "r2")]
        self.w.ask.on_call = (6, lambda: self.w.replace_newest(RESIZED, self.w.fresh(Answer.EXACT), "rewritten"))
        outcome = run(self.w)
        self.assertEqual(self.w.store.deleted, [])
        self.assertEqual(outcome, Outcome(0, 6, True, frozenset()))
        cover(self.w, RESIZED, "blank-again")
        self.w.proof = seal_world(self.w, scratch(self))
        run(self.w)
        self.assertEqual(dsp.versions_left(self.w.store, FOLDER, OBJECT), 0)

    def test_a_non_exact_full_size_write_during_the_last_ask_deletes_no_resized_near_match(self) -> None:
        self.w.ask.on_call = (8, lambda: self.w.put(ORIG, "late", self.w.fresh(Answer.NONE)))
        outcome = run(self.w)
        self.assertEqual(self.w.deleted_keys(), set())
        self.assertEqual(outcome, Outcome(0, 8, True, frozenset()))

    def test_a_failed_listing_before_the_first_group_stops_with_retry_and_no_reason(self) -> None:
        self.w.ask.on_call = (8, lambda: setattr(self.w.store, "fail_list", True))
        outcome = run(self.w)
        self.assertEqual(self.w.store.deleted, [])
        self.assertEqual(self.w.limit.calls, [])
        self.assertEqual(outcome, Outcome(0, 8, True, frozenset()))

    def test_a_version_written_between_the_groups_stops_the_full_size_group(self) -> None:
        w = build(scratch(self))

        def after_the_resized_group(world: World) -> None:
            if len(world.store.deleted) == 3:
                world.put(OBJECT, "later", world.fresh(Answer.EXACT))

        w.store.on_delete = lambda: after_the_resized_group(w)
        outcome = run(w)
        self.assertEqual(w.deleted_keys(), {(RESIZED, "r1"), (RESIZED, "r2"), (FORMAT, "f1")})
        self.assertEqual(outcome, Outcome(3, 5, True, frozenset()))


class RecheckBeforeEachDeletionTests(unittest.TestCase):
    """Each deletion looks at its own name's newest version again."""

    def test_the_recheck_refuses_two_newest_versions(self) -> None:
        def flag_the_next_one_newest(world: World) -> None:
            data = world.store.objects.pop(world.find(RESIZED, "r2"))
            world.store.objects[em.ObjectVersion(RESIZED, "r2", "version", True)] = data

        w, outcome = run_with_hook(self, flag_the_next_one_newest)
        self.assertEqual(w.deleted_keys(), {(RESIZED, "r1")})
        self.assertEqual(outcome, Outcome(1, 7, True, frozenset({Reason.NOT_COVERED})))

    def test_the_recheck_refuses_a_delete_marker_or_null_newest(self) -> None:
        def marker(world: World) -> None:
            del world.store.objects[world.newest(RESIZED)]
            world.put(RESIZED, "mk", b"", latest=True, kind="delete_marker")

        def null_id(world: World) -> None:
            world.replace_newest(RESIZED, BLANK, em.NULL_VERSION_ID)

        for name, hook in (("delete marker", marker), ("null id", null_id)):
            with self.subTest(newest=name):
                w, outcome = run_with_hook(self, hook)
                self.assertEqual(w.deleted_keys(), {(RESIZED, "r1")})
                self.assertEqual(outcome, Outcome(1, 7, True, frozenset({Reason.NOT_COVERED})))


if __name__ == "__main__":
    unittest.main()

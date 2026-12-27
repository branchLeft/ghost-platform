"""Tests for the older-copies mode of erase_tenant_media.py: one object's
versions other than the newest are deleted, and only when the newest is the
blank picture and every other version was sealed. Runs against an in-memory
versioned store, and against the real parser of S3MediaStore with the HTTP
layer (the repository's SigV4 call) faked. No credential, bucket, gateway or
network is used. See test_erase_tenant_media_older.md.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import pathlib
import struct
import tempfile
import unittest
import zlib
from collections.abc import Callable
from typing import Any

import erase_tenant_media as em

HERE = pathlib.Path(__file__).resolve().parent
BUCKET = "shard-one"
FOLDER_A = "folderaaaaaaaaaa1"
FOLDER_B = "folderbbbbbbbbbb2"
OBJECT = f"{FOLDER_A}/cover.png"
ACCESS = em.ShardAccess(BUCKET, "endpoint.example", "region-1", "KEYID", "TEST-VALUE")

REGISTER = [
    em.RegisteredTenant("tenant-a", FOLDER_A, BUCKET),
    em.RegisteredTenant("tenant-b", FOLDER_B, BUCKET),
]


def blank_picture() -> bytes:
    """The blank picture, built from its chunks: the eight-byte PNG signature,
    IHDR (width 1, height 1, 8 bits, colour type 2 for RGB, no compression,
    filter or interlace), IDAT (one scanline: filter byte 0 and three 255 bytes,
    deflated at level 9), IEND. Each chunk is its length, its type, its data and
    the CRC-32 of its type and data. The result is 69 bytes."""

    def chunk(kind: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    header = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", header)
        + chunk(b"IDAT", zlib.compress(b"\x00\xff\xff\xff", 9))
        + chunk(b"IEND", b"")
    )


BLANK = blank_picture()


def sealed_of(objects: dict[str, list[dict[str, Any]]], key: str = OBJECT) -> frozenset[em.SealedVersion]:
    """The versions of `key` as a sealing made now would list them."""
    return frozenset((entry["vid"], entry["kind"]) for entry in objects.get(key, []))


RECORD = b"a sealed record"


def sealed_list(
    versions: frozenset[em.SealedVersion], directory: str, *, digest: str | None = None, write: bool = True
) -> em.SealedList:
    """A list of `versions` with its sealed record in `directory`."""
    path = os.path.join(directory, "record.age")
    if write:
        pathlib.Path(path).write_bytes(RECORD)
    return em.SealedList(versions, path, digest or hashlib.sha256(RECORD).hexdigest())


class FakeVersioned:
    """A versioned store. Each key holds entries, oldest first. `put` makes its
    entry the newest and clears the flag on the others."""

    def __init__(self) -> None:
        self.objects: dict[str, list[dict[str, Any]]] = {}
        self.deleted: list[str] = []
        self.listings = 0
        self.deletes = 0
        self.fail_delete_on: int | None = None
        self.ignore_deletes = False
        self.read_error: em.StoreError | None = None
        self.on_listing: Callable[[FakeVersioned, int], None] | None = None
        self._counter = 0

    def put(self, key: str, data: bytes, kind: str = "version") -> str:
        self._counter += 1
        vid = f"v{self._counter}"
        entries = self.objects.setdefault(key, [])
        for entry in entries:
            entry["latest"] = False
        entries.append({"vid": vid, "kind": kind, "data": data, "latest": True})
        return vid

    def vids(self, key: str) -> list[str]:
        return [entry["vid"] for entry in self.objects.get(key, [])]

    def list_versions(self, prefix: str) -> list[em.ObjectVersion]:
        self.listings += 1
        if self.on_listing is not None:
            self.on_listing(self, self.listings)
        return [
            em.ObjectVersion(key, entry["vid"], entry["kind"], bool(entry["latest"]))
            for key in sorted(self.objects)
            if key.startswith(prefix)
            for entry in self.objects[key]
        ]

    def read_version(self, version: em.ObjectVersion) -> bytes:
        if self.read_error is not None:
            raise self.read_error
        for entry in self.objects.get(version.key, []):
            if entry["vid"] == version.version_id:
                return bytes(entry["data"])
        raise em.StoreError("no such version", 404)

    def delete_version(self, version: em.ObjectVersion) -> None:
        self.deletes += 1
        if self.fail_delete_on == self.deletes:
            raise em.StoreError("the store failed the delete", 500)
        if self.ignore_deletes:
            self.deleted.append(version.version_id)
            return
        entries = self.objects.get(version.key, [])
        kept = [entry for entry in entries if entry["vid"] != version.version_id]
        if len(kept) != len(entries):
            self.deleted.append(version.version_id)
        if kept:
            self.objects[version.key] = kept
        else:
            self.objects.pop(version.key, None)


class OlderCopiesTests(unittest.TestCase):
    def setUp(self) -> None:
        self.shard = FakeVersioned()
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.directory = scratch.name

    def object_with_copies(self, older: int = 2, marker: bool = False) -> None:
        for n in range(older):
            self.shard.put(OBJECT, f"customer picture {n}".encode())
        if marker:
            self.shard.put(OBJECT, b"", kind="delete_marker")
        self.shard.put(OBJECT, BLANK)

    def run_older(
        self,
        *,
        execute: bool = True,
        sealed: bool = True,
        versions: frozenset[em.SealedVersion] | None = None,
        listed: em.SealedList | None = None,
        folder: str = FOLDER_A,
        key: str = OBJECT,
    ) -> em.OlderCopiesReport:
        if versions is None and sealed:
            versions = sealed_of(self.shard.objects, key)
        if listed is None and versions is not None:
            listed = sealed_list(versions, self.directory)
        return em.erase_older_copies(
            folder=folder,
            bucket=BUCKET,
            object_key=key,
            register=REGISTER,
            store=self.shard,
            execute=execute,
            sealed=listed,
            clock=lambda: 0.0,
            sleep=lambda seconds: None,
        )

    def assert_nothing_deleted(self) -> None:
        self.assertEqual(self.shard.deleted, [])

    # --- the sealed versions -----------------------------------------------

    def test_an_executing_run_without_the_list_of_sealed_versions_refuses_and_deletes_nothing(self) -> None:
        self.object_with_copies(older=2)
        with self.assertRaises(em.Refusal) as caught:
            self.run_older(sealed=False)
        self.assertIn("list of sealed versions is not given", str(caught.exception))
        self.assertEqual(self.shard.listings, 0)
        self.assert_nothing_deleted()

    def test_a_dry_run_needs_no_list_of_sealed_versions(self) -> None:
        self.object_with_copies(older=2)
        report = self.run_older(execute=False, sealed=False)
        self.assertEqual(report.versions, 2)
        self.assert_nothing_deleted()

    def test_a_version_written_after_the_sealing_and_before_the_blank_stops_the_run(self) -> None:
        for kind in ("version", "delete_marker"):
            for execute in (True, False):
                with self.subTest(kind=kind, execute=execute):
                    self.shard = FakeVersioned()
                    self.shard.put(OBJECT, b"the matched picture")
                    sealed = sealed_of(self.shard.objects)
                    late = self.shard.put(OBJECT, b"written after the sealing", kind=kind)
                    self.shard.put(OBJECT, BLANK)
                    with self.assertRaises(em.Refusal) as caught:
                        self.run_older(versions=sealed, execute=execute)
                    self.assertIn("1 older version(s) of the object are not on the list", str(caught.exception))
                    self.assertNotIn(late, str(caught.exception))
                    self.assert_nothing_deleted()

    def test_an_unsealed_version_that_appears_mid_run_stops_before_the_next_delete(self) -> None:
        self.object_with_copies(older=3)
        sealed = sealed_of(self.shard.objects)

        def appear(shard: FakeVersioned, listing: int) -> None:
            if listing == 3:
                shard.objects[OBJECT].insert(0, {"vid": "late", "kind": "version", "data": b"late", "latest": False})

        self.shard.on_listing = appear
        with self.assertRaises(em.RedCheck) as caught:
            self.run_older(versions=sealed)
        self.assertIn("1 of 3 older copies deleted", str(caught.exception))
        self.assertIn("late", self.shard.vids(OBJECT))
        self.assertEqual(len(self.shard.deleted), 1)

    def test_a_sealed_version_that_is_already_gone_does_not_stop_a_second_run(self) -> None:
        self.object_with_copies(older=2)
        sealed = sealed_of(self.shard.objects) | {("gone", "version")}
        self.assertEqual(self.run_older(versions=sealed).deleted, 2)

    def refused_for_its_record(self, listed: em.SealedList, words: str) -> None:
        for execute in (True, False):
            with self.subTest(execute=execute), self.assertRaises(em.Refusal) as caught:
                self.run_older(listed=listed, execute=execute)
            self.assertIn(words, str(caught.exception))
            self.assertNotIn(self.directory, str(caught.exception))
        self.assert_nothing_deleted()

    def test_a_missing_sealed_record_refuses_and_deletes_nothing(self) -> None:
        self.object_with_copies(older=2)
        listed = sealed_list(sealed_of(self.shard.objects), self.directory, write=False)
        self.refused_for_its_record(listed, "missing or cannot be read")

    def test_an_unreadable_sealed_record_refuses_and_deletes_nothing(self) -> None:
        self.object_with_copies(older=2)
        listed = sealed_list(sealed_of(self.shard.objects), self.directory)
        real = f"{listed.record_path}.real"
        os.rename(listed.record_path, real)
        os.symlink(real, listed.record_path)
        self.refused_for_its_record(listed, "missing or cannot be read")
        os.unlink(listed.record_path)
        os.mkdir(listed.record_path)
        self.refused_for_its_record(listed, "sealed record")

    def test_a_sealed_record_with_another_digest_refuses_and_deletes_nothing(self) -> None:
        self.object_with_copies(older=2)
        listed = sealed_list(sealed_of(self.shard.objects), self.directory)
        pathlib.Path(listed.record_path).write_bytes(RECORD[:-1])
        self.refused_for_its_record(listed, "not the one the list names")

    def test_a_sealed_record_lost_after_the_first_check_refuses_before_the_first_delete(self) -> None:
        self.object_with_copies(older=2)
        listed = sealed_list(sealed_of(self.shard.objects), self.directory)

        def lose(shard: FakeVersioned, listing: int) -> None:
            if listing == 2:
                os.unlink(listed.record_path)

        self.shard.on_listing = lose
        with self.assertRaises(em.Refusal) as caught:
            self.run_older(listed=listed)
        self.assertIn("nothing deleted", str(caught.exception))
        self.assert_nothing_deleted()

    def test_a_sealed_record_lost_mid_run_stops_before_the_next_delete(self) -> None:
        self.object_with_copies(older=3)
        listed = sealed_list(sealed_of(self.shard.objects), self.directory)

        def lose(shard: FakeVersioned, listing: int) -> None:
            if listing == 3:
                os.unlink(listed.record_path)

        self.shard.on_listing = lose
        with self.assertRaises(em.RedCheck) as caught:
            self.run_older(listed=listed)
        self.assertIn("1 of 3 older copies deleted", str(caught.exception))
        self.assertEqual(len(self.shard.deleted), 1)

    def test_the_list_is_read_whole_and_only_for_its_own_object(self) -> None:
        digest = hashlib.sha256(RECORD).hexdigest()
        good: dict[str, object] = {
            "object": OBJECT,
            "versions": [{"version_id": "v1", "kind": "version"}],
            "record": "/kept/record.age",
            "record_sha256": digest,
        }
        bad: list[object] = [
            [],
            {**good, "object": f"{OBJECT}.bak"},
            {**good, "versions": []},
            {**good, "versions": ["v1"]},
            {**good, "versions": [{"version_id": "", "kind": "version"}]},
            {**good, "versions": [{"version_id": "v1", "kind": "other"}]},
            {**good, "record": None},
            {**good, "record": "record.age"},
            {**good, "record_sha256": None},
            {**good, "record_sha256": digest[:-1]},
        ]
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "list.json")
            with self.assertRaises(em.Refusal):
                em.read_sealed_versions(path, OBJECT)
            for document in bad:
                with self.subTest(document=document):
                    pathlib.Path(path).write_text(json.dumps(document))
                    with self.assertRaises(em.Refusal):
                        em.read_sealed_versions(path, OBJECT)
            pathlib.Path(path).write_text(json.dumps(good))
            self.assertEqual(
                em.read_sealed_versions(path, OBJECT),
                em.SealedList(frozenset({("v1", "version")}), "/kept/record.age", digest),
            )

    # --- dry run and the happy path ---------------------------------------

    def test_dry_run_counts_and_deletes_nothing(self) -> None:
        self.object_with_copies(older=2, marker=True)
        before = self.shard.vids(OBJECT)
        report = self.run_older(execute=False)
        self.assertFalse(report.executed)
        self.assertEqual((report.versions, report.markers), (2, 1))
        self.assertEqual(self.shard.vids(OBJECT), before)
        self.assert_nothing_deleted()

    def test_execute_deletes_every_older_copy_and_keeps_only_the_newest(self) -> None:
        self.object_with_copies(older=2, marker=True)
        newest = self.shard.vids(OBJECT)[-1]
        report = self.run_older()
        self.assertTrue(report.executed)
        self.assertEqual(report.deleted, 3)
        self.assertEqual(self.shard.vids(OBJECT), [newest])

    def test_longer_names_that_start_with_the_object_are_never_touched(self) -> None:
        self.object_with_copies(older=1)
        longer = [f"{OBJECT}.bak", f"{OBJECT}/inner.png", f"{OBJECT}x"]
        for key in longer:
            self.shard.put(key, b"other object, older")
            self.shard.put(key, BLANK)
        snapshot = {key: self.shard.vids(key) for key in longer}
        self.run_older()
        for key in longer:
            self.assertEqual(self.shard.vids(key), snapshot[key])
        self.assertEqual(len(self.shard.vids(OBJECT)), 1)

    def test_an_object_with_only_its_newest_version_deletes_nothing(self) -> None:
        self.shard.put(OBJECT, BLANK)
        report = self.run_older()
        self.assertEqual(report.deleted, 0)
        self.assertTrue(report.executed)
        self.assert_nothing_deleted()

    # --- null version ids -------------------------------------------------

    def test_a_null_newest_version_id_refuses_before_any_delete(self) -> None:
        self.object_with_copies(older=2)
        self.shard.objects[OBJECT][-1]["vid"] = em.NULL_VERSION_ID
        with self.assertRaises(em.Refusal) as caught:
            self.run_older()
        self.assertIn("null version id", str(caught.exception))
        self.assert_nothing_deleted()

    def test_a_null_id_on_any_listed_version_of_the_object_refuses(self) -> None:
        self.object_with_copies(older=2)
        self.shard.objects[OBJECT][0]["vid"] = em.NULL_VERSION_ID
        with self.assertRaises(em.Refusal) as caught:
            self.run_older()
        self.assertIn("null version id", str(caught.exception))
        self.assert_nothing_deleted()

    def test_a_null_id_on_a_version_of_another_key_does_not_refuse(self) -> None:
        self.object_with_copies(older=1)
        self.shard.put(f"{OBJECT}.bak", b"x")
        self.shard.objects[f"{OBJECT}.bak"][0]["vid"] = em.NULL_VERSION_ID
        report = self.run_older()
        self.assertEqual(report.deleted, 1)

    # --- refusals before any delete ---------------------------------------

    def test_a_newest_that_is_not_the_blank_picture_refuses(self) -> None:
        self.shard.put(OBJECT, b"a customer picture")
        self.shard.put(OBJECT, b"another customer picture")
        with self.assertRaises(em.Refusal) as caught:
            self.run_older()
        self.assertIn("not the blank picture", str(caught.exception))
        self.assert_nothing_deleted()

    def test_a_newest_delete_marker_refuses(self) -> None:
        self.shard.put(OBJECT, b"older")
        self.shard.put(OBJECT, b"", kind="delete_marker")
        with self.assertRaises(em.Refusal) as caught:
            self.run_older()
        self.assertIn("delete marker", str(caught.exception))
        self.assert_nothing_deleted()

    def test_two_versions_claiming_to_be_newest_refuses(self) -> None:
        self.object_with_copies(older=2)
        self.shard.objects[OBJECT][0]["latest"] = True
        with self.assertRaises(em.Refusal) as caught:
            self.run_older()
        self.assertIn("claim to be the newest", str(caught.exception))
        self.assert_nothing_deleted()

    def test_no_version_claiming_to_be_newest_refuses(self) -> None:
        self.object_with_copies(older=2)
        self.shard.objects[OBJECT][-1]["latest"] = False
        with self.assertRaises(em.Refusal) as caught:
            self.run_older()
        self.assertIn("claim to be the newest", str(caught.exception))
        self.assert_nothing_deleted()

    def test_an_object_with_no_versions_refuses(self) -> None:
        with self.assertRaises(em.Refusal) as caught:
            self.run_older()
        self.assertIn("no versions", str(caught.exception))
        self.assert_nothing_deleted()

    def test_an_unregistered_folder_refuses_before_any_listing(self) -> None:
        self.object_with_copies()
        with self.assertRaises(em.Refusal):
            self.run_older(folder="unregistered-folder-9", key="unregistered-folder-9/cover.png")
        self.assertEqual(self.shard.listings, 0)
        self.assert_nothing_deleted()

    def test_an_object_outside_the_folder_refuses_before_any_listing(self) -> None:
        self.object_with_copies()
        with self.assertRaises(em.Refusal) as caught:
            self.run_older(key=f"{FOLDER_B}/cover.png")
        self.assertIn("not inside the folder", str(caught.exception))
        self.assertEqual(self.shard.listings, 0)

    def test_the_folder_itself_is_not_an_object(self) -> None:
        self.object_with_copies()
        with self.assertRaises(em.Refusal):
            self.run_older(key=f"{FOLDER_A}/")
        self.assertEqual(self.shard.listings, 0)

    def test_a_pattern_is_refused_before_any_listing(self) -> None:
        self.object_with_copies()
        for pattern in ("*.png", "cover.?ng", "cover[0].png", "cover].png"):
            with self.subTest(pattern=pattern):
                with self.assertRaises(em.Refusal) as caught:
                    self.run_older(key=f"{FOLDER_A}/{pattern}")
                self.assertIn("pattern", str(caught.exception))
        self.assertEqual(self.shard.listings, 0)

    def test_a_dot_path_segment_is_refused_before_any_listing(self) -> None:
        self.object_with_copies()
        with self.assertRaises(em.Refusal) as caught:
            self.run_older(key=f"{FOLDER_A}/a/../cover.png")
        self.assertIn("dot path segment", str(caught.exception))
        self.assertEqual(self.shard.listings, 0)

    def test_a_store_error_on_the_read_refuses_and_deletes_nothing(self) -> None:
        self.object_with_copies()
        self.shard.read_error = em.StoreError("unavailable", 503)
        with self.assertRaises(em.Refusal) as caught:
            self.run_older()
        self.assertIn("could not be read", str(caught.exception))
        self.assert_nothing_deleted()

    def test_an_older_copy_without_a_version_id_refuses_before_any_delete(self) -> None:
        self.object_with_copies(older=2)
        self.shard.objects[OBJECT][0]["vid"] = ""
        with self.assertRaises(em.Refusal) as caught:
            self.run_older()
        self.assertIn("no version id", str(caught.exception))
        self.assert_nothing_deleted()

    # --- the newest checked again before each delete ----------------------

    def test_a_newer_version_written_after_the_check_stops_before_the_first_delete(self) -> None:
        self.object_with_copies(older=2)

        def write_a_newer_copy(shard: FakeVersioned, number: int) -> None:
            if number == 2:
                shard.put(OBJECT, BLANK)

        self.shard.on_listing = write_a_newer_copy
        with self.assertRaises(em.Refusal) as caught:
            self.run_older()
        self.assertIn("changed after the check; nothing deleted", str(caught.exception))
        self.assert_nothing_deleted()

    def test_a_newer_version_written_mid_run_stops_and_says_how_many_remain(self) -> None:
        self.object_with_copies(older=3)

        def write_a_newer_copy(shard: FakeVersioned, number: int) -> None:
            if number == 3:
                shard.put(OBJECT, BLANK)

        self.shard.on_listing = write_a_newer_copy
        with self.assertRaises(em.RedCheck) as caught:
            self.run_older()
        self.assertIn("1 of 3 older copies deleted, 2 remain", str(caught.exception))
        self.assertEqual(len(self.shard.deleted), 1)

    def test_the_newest_bytes_are_read_again_before_each_delete(self) -> None:
        # The id stays the same, the bytes change after the first delete: the
        # run stops at the next delete and says how many remain.
        self.object_with_copies(older=3)

        def swap_the_newest_bytes(shard: FakeVersioned, number: int) -> None:
            if number == 3:
                shard.objects[OBJECT][-1]["data"] = b"a customer picture, swapped in"

        self.shard.on_listing = swap_the_newest_bytes
        with self.assertRaises(em.RedCheck) as caught:
            self.run_older()
        self.assertIn("1 of 3 older copies deleted, 2 remain", str(caught.exception))
        self.assertEqual(len(self.shard.deleted), 1)

    # --- failures half way --------------------------------------------------

    def test_a_failed_delete_says_how_many_remain_and_a_second_run_finishes(self) -> None:
        self.object_with_copies(older=3)
        newest = self.shard.vids(OBJECT)[-1]
        self.shard.fail_delete_on = 2
        with self.assertRaises(em.RedCheck) as caught:
            self.run_older()
        self.assertIn("1 of 3 older copies deleted, 2 remain", str(caught.exception))
        self.assertEqual(len(self.shard.deleted), 1)

        self.shard.fail_delete_on = None
        report = self.run_older()
        self.assertEqual(report.deleted, 2)
        self.assertEqual(self.shard.vids(OBJECT), [newest])

    def test_a_store_that_keeps_old_copies_fails_the_final_listing(self) -> None:
        self.object_with_copies(older=3)
        self.shard.ignore_deletes = True
        with self.assertRaises(em.RedCheck) as caught:
            self.run_older()
        self.assertIn("3 older copies remain", str(caught.exception))

    def test_the_summary_gives_counts_and_no_name_or_hash(self) -> None:
        self.object_with_copies(older=2)
        dry = em.older_summary(self.run_older(execute=False))
        self.assertIn("2 older version(s)", dry)
        self.assertIn("nothing deleted", dry)
        done = em.older_summary(self.run_older())
        self.assertIn("deleted 2 older", done)
        for text in (dry, done):
            self.assertNotIn(OBJECT, text)
            self.assertNotIn(FOLDER_A, text)
            self.assertNotIn(em.blank_picture_sha256(), text)
            self.assertNotIn("v1", text)


class FakeHttpShard:
    """The HTTP layer under the repository's SigV4 call, answering the way the
    store does: a versions listing in its XML, two entries a page, with the
    IsLatest flag; a GET and a DELETE by version id."""

    PAGE = 2
    XML_NS = 'xmlns="http://s3.amazonaws.com/doc/2006-03-01/"'

    def __init__(self) -> None:
        self.objects: dict[str, list[dict[str, Any]]] = {}
        self.requests: list[dict[str, Any]] = []
        self._counter = 0

    def put(self, key: str, data: bytes, kind: str = "version", vid: str | None = None) -> str:
        self._counter += 1
        vid = vid if vid is not None else f"h{self._counter}"
        entries = self.objects.setdefault(key, [])
        for entry in entries:
            entry["latest"] = False
        entries.append({"vid": vid, "kind": kind, "data": data, "latest": True})
        return vid

    def flat(self, prefix: str) -> list[tuple[str, dict[str, Any]]]:
        return [(key, entry) for key in sorted(self.objects) if key.startswith(prefix) for entry in self.objects[key]]

    def signed_request(self, **kwargs: Any) -> tuple[int, bytes]:
        self.requests.append(kwargs)
        method = kwargs["method"]
        query: dict[str, str] = kwargs.get("query") or {}
        key = kwargs.get("key") or ""
        if method == "GET" and "versions" in query:
            return 200, self._page(query)
        if method == "GET" and "versionId" in query:
            for entry in self.objects.get(key, []):
                if entry["vid"] == query["versionId"]:
                    return 200, bytes(entry["data"])
            return 404, b""
        if method == "DELETE":
            kept = [entry for entry in self.objects.get(key, []) if entry["vid"] != query.get("versionId")]
            if kept:
                self.objects[key] = kept
            else:
                self.objects.pop(key, None)
            return 204, b""
        return 400, b""

    def _page(self, query: dict[str, str]) -> bytes:
        rows = self.flat(query["prefix"])
        start = 0
        if "key-marker" in query:
            marker = (query["key-marker"], query["version-id-marker"])
            start = next(i for i, (key, entry) in enumerate(rows) if (key, entry["vid"]) == marker) + 1
        window = rows[start : start + self.PAGE]
        truncated = start + self.PAGE < len(rows)
        body = []
        for key, entry in window:
            tag = "DeleteMarker" if entry["kind"] == "delete_marker" else "Version"
            latest = "true" if entry["latest"] else "false"
            body.append(
                f"<{tag}><Key>{key}</Key><VersionId>{entry['vid']}</VersionId>"
                f"<IsLatest>{latest}</IsLatest></{tag}>"
            )
        more = ""
        if truncated:
            last_key, last = window[-1]
            more = f"<NextKeyMarker>{last_key}</NextKeyMarker><NextVersionIdMarker>{last['vid']}</NextVersionIdMarker>"
        flag = "true" if truncated else "false"
        xml = f"<ListVersionsResult {self.XML_NS}><IsTruncated>{flag}</IsTruncated>{more}{''.join(body)}</ListVersionsResult>"
        return xml.encode()


class ParserTests(unittest.TestCase):
    def setUp(self) -> None:
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.directory = scratch.name

    def store(self, shard: FakeHttpShard) -> em.S3MediaStore:
        return em.S3MediaStore(ACCESS, shard)

    def test_the_listing_is_parsed_across_pages_with_the_newest_flag(self) -> None:
        shard = FakeHttpShard()
        shard.put(OBJECT, b"a", vid="a1")
        shard.put(OBJECT, b"b", kind="delete_marker", vid="a2")
        shard.put(f"{OBJECT}.bak", b"c", vid="b1")
        shard.put(OBJECT, BLANK, vid="a3")
        found = self.store(shard).list_versions(f"{FOLDER_A}/")
        self.assertEqual(
            [(v.key, v.version_id, v.kind, v.is_latest) for v in found],
            [
                (OBJECT, "a1", "version", False),
                (OBJECT, "a2", "delete_marker", False),
                (OBJECT, "a3", "version", True),
                (f"{OBJECT}.bak", "b1", "version", True),
            ],
        )
        self.assertGreater(len([r for r in shard.requests if "versions" in r["query"]]), 1)

    def test_read_version_gets_the_bytes_by_version_id(self) -> None:
        shard = FakeHttpShard()
        shard.put(OBJECT, BLANK, vid="a3")
        got = self.store(shard).read_version(em.ObjectVersion(OBJECT, "a3", "version", True))
        self.assertEqual(got, BLANK)
        request = shard.requests[-1]
        self.assertEqual((request["method"], request["key"], request["query"]), ("GET", OBJECT, {"versionId": "a3"}))

    def test_read_version_of_a_missing_version_carries_the_status(self) -> None:
        with self.assertRaises(em.StoreError) as caught:
            self.store(FakeHttpShard()).read_version(em.ObjectVersion(OBJECT, "zz", "version", True))
        self.assertEqual(caught.exception.status, 404)

    def test_a_null_version_id_read_back_from_the_parser_refuses_the_run(self) -> None:
        shard = FakeHttpShard()
        shard.put(OBJECT, b"older", vid="a1")
        shard.put(OBJECT, BLANK, vid=em.NULL_VERSION_ID)
        with self.assertRaises(em.Refusal) as caught:
            em.erase_older_copies(
                folder=FOLDER_A,
                bucket=BUCKET,
                object_key=OBJECT,
                register=REGISTER,
                store=self.store(shard),
                execute=True,
                sealed=sealed_list(sealed_of(shard.objects), self.directory),
                clock=lambda: 0.0,
                sleep=lambda seconds: None,
            )
        self.assertIn("null version id", str(caught.exception))
        self.assertEqual(shard.objects[OBJECT][0]["vid"], "a1")

    def test_the_run_through_the_parser_deletes_only_the_exact_key_older_copies(self) -> None:
        shard = FakeHttpShard()
        shard.put(OBJECT, b"older one", vid="a1")
        shard.put(OBJECT, b"older two", kind="delete_marker", vid="a2")
        shard.put(f"{OBJECT}.bak", b"other, older", vid="b1")
        shard.put(f"{OBJECT}.bak", BLANK, vid="b2")
        shard.put(OBJECT, BLANK, vid="a3")
        report = em.erase_older_copies(
            folder=FOLDER_A,
            bucket=BUCKET,
            object_key=OBJECT,
            register=REGISTER,
            store=self.store(shard),
            execute=True,
            sealed=sealed_list(sealed_of(shard.objects), self.directory),
            clock=lambda: 0.0,
            sleep=lambda seconds: None,
        )
        self.assertEqual(report.deleted, 2)
        self.assertEqual([entry["vid"] for entry in shard.objects[OBJECT]], ["a3"])
        self.assertEqual([entry["vid"] for entry in shard.objects[f"{OBJECT}.bak"]], ["b1", "b2"])
        deletes = [r for r in shard.requests if r["method"] == "DELETE"]
        self.assertEqual({r["key"] for r in deletes}, {OBJECT})
        self.assertNotIn("a3", [r["query"]["versionId"] for r in deletes])


class BlankPictureTests(unittest.TestCase):
    def test_the_file_beside_the_script_is_the_generated_picture(self) -> None:
        text = (HERE / em.BLANK_PICTURE_FILE).read_text()
        self.assertEqual(base64.b64decode(text.strip(), validate=True), BLANK)

    def test_the_hash_is_worked_out_from_the_file(self) -> None:
        self.assertEqual(em.blank_picture_sha256(), hashlib.sha256(BLANK).hexdigest())
        self.assertEqual(em.blank_picture_sha256(), "9853e99cb7e9817f7ee8b6fb9ade7c8e023d2520647034a098f7f85ed81e9cb0")

    def test_the_generated_picture_is_a_one_by_one_png(self) -> None:
        self.assertEqual(BLANK[:8], b"\x89PNG\r\n\x1a\n")
        self.assertEqual(BLANK[12:16], b"IHDR")
        self.assertEqual(struct.unpack(">II", BLANK[16:24]), (1, 1))
        self.assertEqual(len(BLANK), 69)


class ObjectMarkerTests(unittest.TestCase):
    def test_the_newest_flag_is_read_from_the_listing(self) -> None:
        self.assertTrue(em.ObjectVersion("f/a", "2", "version", True).is_latest)
        self.assertFalse(em.ObjectVersion("f/a", "1", "version").is_latest)


if __name__ == "__main__":
    unittest.main()

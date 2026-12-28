"""Tests for the older-copies mode of erase_tenant_media.py: one object's
versions other than the newest are deleted, and only when the newest is the
blank picture. Runs against an in-memory versioned store and a scripted SigV4
module. No credential, bucket or gateway is used. See
test_erase_tenant_media_older.md.
"""

from __future__ import annotations

import hashlib
import struct
import unittest
import zlib
from collections.abc import Callable
from typing import Any

import erase_tenant_media as em

BUCKET = "shard-one"
FOLDER_A = "folderaaaaaaaaaa1"
FOLDER_B = "folderbbbbbbbbbb2"
OBJECT = f"{FOLDER_A}/cover.png"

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
        return (
            struct.pack(">I", len(data))
            + kind
            + data
            + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
        )

    header = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    scanline = b"\x00\xff\xff\xff"
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", header)
        + chunk(b"IDAT", zlib.compress(scanline, 9))
        + chunk(b"IEND", b"")
    )


BLANK = blank_picture()


class FakeVersioned:
    """A versioned store for one bucket. Each key holds entries, oldest first.
    `put` makes its entry the newest and clears the flag on the others."""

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

    def object_with_copies(self, older: int = 2, marker: bool = False) -> None:
        for n in range(older):
            self.shard.put(OBJECT, f"customer picture {n}".encode())
        if marker:
            self.shard.put(OBJECT, b"", kind="delete_marker")
        self.shard.put(OBJECT, BLANK)

    def run_older(
        self, *, execute: bool = True, folder: str = FOLDER_A, key: str = OBJECT
    ) -> em.OlderCopiesReport:
        return em.erase_older_copies(
            folder=folder,
            bucket=BUCKET,
            object_key=key,
            register=REGISTER,
            store=self.shard,
            execute=execute,
            clock=lambda: 0.0,
            sleep=lambda seconds: None,
        )

    def assert_nothing_deleted(self) -> None:
        self.assertEqual(self.shard.deleted, [])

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
            self.run_older(
                folder="unregistered-folder-9", key="unregistered-folder-9/cover.png"
            )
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

    def test_a_newer_version_written_after_the_check_stops_before_the_first_delete(
        self,
    ) -> None:
        self.object_with_copies(older=2)

        def write_a_newer_copy(shard: FakeVersioned, number: int) -> None:
            if number == 2:
                shard.put(OBJECT, BLANK)

        self.shard.on_listing = write_a_newer_copy
        with self.assertRaises(em.Refusal) as caught:
            self.run_older()
        self.assertIn("changed after the check; nothing deleted", str(caught.exception))
        self.assert_nothing_deleted()

    def test_a_newer_version_written_mid_run_stops_and_says_how_many_remain(
        self,
    ) -> None:
        self.object_with_copies(older=3)

        def write_a_newer_copy(shard: FakeVersioned, number: int) -> None:
            if number == 3:
                shard.put(OBJECT, BLANK)

        self.shard.on_listing = write_a_newer_copy
        with self.assertRaises(em.RedCheck) as caught:
            self.run_older()
        self.assertIn("1 of 3 older copies deleted, 2 remain", str(caught.exception))
        self.assertEqual(len(self.shard.deleted), 1)

    # --- failures half way --------------------------------------------------

    def test_a_failed_delete_says_how_many_remain_and_a_second_run_finishes(
        self,
    ) -> None:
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
            self.assertNotIn(em.BLANK_PICTURE_SHA256, text)
            self.assertNotIn("v1", text)


class BlankPictureTests(unittest.TestCase):
    def test_the_generated_picture_has_the_pinned_hash(self) -> None:
        self.assertEqual(hashlib.sha256(BLANK).hexdigest(), em.BLANK_PICTURE_SHA256)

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

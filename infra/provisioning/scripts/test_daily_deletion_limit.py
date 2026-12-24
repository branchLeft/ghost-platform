"""Tests for daily_deletion_limit.py. Files live in a temporary folder; the clock
is a fake that the tests move. See daily_deletion_limit.md.
"""

from __future__ import annotations

import datetime
import fcntl
import hashlib
import json
import os
import shutil
import stat
import tempfile
import unittest
from collections.abc import Callable
from typing import Any, Self
from unittest import mock

import daily_deletion_limit as ddl
from erase_tenant_media import Refusal

UTC = datetime.UTC
DAY = datetime.datetime(2026, 12, 23, 12, 0, tzinfo=UTC)


class FakeClock:
    def __init__(self, now: datetime.datetime) -> None:
        self.now = now

    def __call__(self) -> datetime.datetime:
        return self.now


def digest(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def site_hash(folder: str) -> str:
    return digest(folder)


def picture_hash(folder: str, key: str) -> str:
    return digest(folder + "\0" + key)


class LimitCase(unittest.TestCase):
    def setUp(self) -> None:
        self.folder_root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.folder_root)
        self.path = os.path.join(self.folder_root, "count.json")
        self.clock = FakeClock(DAY)
        ddl.create(self.path, self.clock)

    def limit(self) -> ddl.DailyDeletionLimit:
        return ddl.DailyDeletionLimit(self.path, self.clock)

    def read_raw(self) -> bytes:
        with open(self.path, "rb") as handle:
            return handle.read()

    def write_raw(self, data: bytes) -> None:
        with open(self.path, "wb") as handle:
            handle.write(data)

    def write_doc(self, doc: object) -> None:
        self.write_raw(json.dumps(doc).encode("utf-8"))

    def assert_refuses(self, action: Callable[[], object]) -> None:
        with self.assertRaises(Refusal):
            action()


class SiteAndTotalLimits(LimitCase):
    def test_twentieth_for_a_site_is_true_and_twenty_first_is_false(self) -> None:
        limit = self.limit()
        for number in range(20):
            self.assertTrue(limit.take("site-a", f"key-{number}"))
        self.assertFalse(limit.take("site-a", "key-extra"))
        self.assertEqual(limit.used(), 20)

    def test_fiftieth_in_all_is_true_and_fifty_first_is_false_across_sites(self) -> None:
        limit = self.limit()
        for folder, count in (("site-a", 20), ("site-b", 20), ("site-c", 10)):
            for number in range(count):
                self.assertTrue(limit.take(folder, f"key-{number}"))
        self.assertEqual(limit.used(), 50)
        self.assertFalse(limit.take("site-d", "key-0"))
        self.assertFalse(limit.take("site-c", "key-new"))
        self.assertEqual(limit.used(), 50)

    def test_repeat_costs_nothing_and_is_true_at_the_limit(self) -> None:
        limit = self.limit()
        for number in range(ddl.SITE_LIMIT):
            limit.take("site-a", f"key-{number}")
        self.assertTrue(limit.take("site-a", "key-0"))
        self.assertEqual(limit.used(), ddl.SITE_LIMIT)
        for number in range(20):
            limit.take("site-b", f"key-{number}")
        for number in range(10):
            limit.take("site-c", f"key-{number}")
        self.assertEqual(limit.used(), ddl.TOTAL_LIMIT)
        self.assertTrue(limit.take("site-b", "key-0"))
        self.assertTrue(limit.take("site-a", "key-19"))
        self.assertEqual(limit.used(), ddl.TOTAL_LIMIT)

    def test_same_key_in_another_folder_is_a_different_picture(self) -> None:
        limit = self.limit()
        self.assertTrue(limit.take("site-a", "key"))
        self.assertTrue(limit.take("site-b", "key"))
        self.assertEqual(limit.used(), 2)


class Days(LimitCase):
    def test_new_utc_day_starts_at_zero(self) -> None:
        limit = self.limit()
        for number in range(ddl.TOTAL_LIMIT):
            limit.take(f"site-{number // 20}", f"key-{number}")
        self.assertFalse(limit.take("site-9", "key"))
        self.clock.now = DAY + datetime.timedelta(days=1)
        self.assertEqual(limit.used(), 0)
        self.assertTrue(limit.take("site-9", "key"))
        self.assertEqual(limit.used(), 1)

    def test_midnight_in_another_zone_lands_on_the_right_utc_day(self) -> None:
        limit = self.limit()
        minus_five = datetime.timezone(datetime.timedelta(hours=-5))
        plus_one = datetime.timezone(datetime.timedelta(hours=1))
        # 00:30 on 24 Dec at +01:00 is 23:30 UTC on 23 Dec.
        self.clock.now = datetime.datetime(2026, 12, 24, 0, 30, tzinfo=plus_one)
        self.assertTrue(limit.take("site-a", "before"))
        self.assertEqual(limit.used(), 1)
        # 23:30 on 23 Dec at -05:00 is 04:30 UTC on 24 Dec.
        self.clock.now = datetime.datetime(2026, 12, 23, 23, 30, tzinfo=minus_five)
        self.assertEqual(limit.used(), 0)
        self.assertTrue(limit.take("site-a", "after"))
        self.assertEqual(limit.used(), 1)

    def test_future_dated_file_refuses(self) -> None:
        self.write_doc({"date": "2026-12-24", "sites": {}})
        self.assert_refuses(lambda: self.limit().take("site-a", "key"))
        self.assert_refuses(self.limit().used)


class Creation(LimitCase):
    def test_create_refuses_when_the_file_exists(self) -> None:
        self.assert_refuses(lambda: ddl.create(self.path, self.clock))

    def test_create_makes_a_private_file(self) -> None:
        other = os.path.join(self.folder_root, "other.json")
        ddl.create(other, self.clock)
        self.assertEqual(stat.S_IMODE(os.stat(other).st_mode), 0o600)
        self.assertEqual(ddl.DailyDeletionLimit(other, self.clock).used(), 0)

    def test_missing_file_refuses_and_is_not_made(self) -> None:
        gone = os.path.join(self.folder_root, "gone.json")
        self.assert_refuses(lambda: ddl.DailyDeletionLimit(gone, self.clock).take("site-a", "key"))
        self.assertFalse(os.path.exists(gone))


class FailClosed(LimitCase):
    def test_unreadable_count_refuses(self) -> None:
        if os.geteuid() == 0:
            self.skipTest("root reads any file")
        os.chmod(self.path, 0)
        self.addCleanup(os.chmod, self.path, 0o600)
        self.assert_refuses(lambda: self.limit().take("site-a", "key"))

    def test_not_json_refuses(self) -> None:
        self.write_raw(b"{not json")
        self.assert_refuses(lambda: self.limit().take("site-a", "key"))

    def test_wrong_shapes_refuse(self) -> None:
        good = picture_hash("site-a", "k")
        site = site_hash("site-a")
        bad_docs: list[object] = [
            [],
            {"date": "2026-12-23"},
            {"date": "2026-12-23", "sites": {}, "extra": 1},
            {"date": 20261223, "sites": {}},
            {"date": "20261223", "sites": {}},
            {"date": "2026-12-23", "sites": []},
            {"date": "2026-12-23", "sites": {"not-a-digest": [good]}},
            {"date": "2026-12-23", "sites": {site: good}},
            {"date": "2026-12-23", "sites": {site: [123]}},
            {"date": "2026-12-23", "sites": {site: ["XYZ"]}},
        ]
        for doc in bad_docs:
            with self.subTest(doc=doc):
                self.write_doc(doc)
                self.assert_refuses(lambda: self.limit().take("site-a", "key"))

    def test_repeated_picture_refuses(self) -> None:
        picture = picture_hash("site-a", "k")
        self.write_doc({"date": "2026-12-23", "sites": {site_hash("site-a"): [picture, picture]}})
        self.assert_refuses(lambda: self.limit().take("site-a", "key"))

    def test_more_than_the_site_limit_refuses(self) -> None:
        pictures = [picture_hash("site-a", str(n)) for n in range(ddl.SITE_LIMIT + 1)]
        self.write_doc({"date": "2026-12-23", "sites": {site_hash("site-a"): pictures}})
        self.assert_refuses(lambda: self.limit().take("site-b", "key"))

    def test_more_than_the_total_limit_refuses(self) -> None:
        sites: dict[str, list[str]] = {}
        for index in range(3):
            folder = f"site-{index}"
            sites[site_hash(folder)] = [picture_hash(folder, str(n)) for n in range(ddl.SITE_LIMIT)]
        extra = picture_hash("site-3", "x")
        sites[site_hash("site-3")] = [extra, picture_hash("site-3", "y")]
        self.write_doc({"date": "2026-12-23", "sites": sites})
        self.assert_refuses(lambda: self.limit().take("site-4", "key"))

    def test_a_directory_refuses(self) -> None:
        os.remove(self.path)
        os.mkdir(self.path)
        self.assert_refuses(lambda: self.limit().take("site-a", "key"))

    def test_a_symbolic_link_refuses(self) -> None:
        target = os.path.join(self.folder_root, "target.json")
        shutil.copyfile(self.path, target)
        os.remove(self.path)
        os.symlink(target, self.path)
        self.assert_refuses(lambda: self.limit().take("site-a", "key"))

    def test_open_to_group_or_others_refuses(self) -> None:
        os.chmod(self.path, 0o640)
        self.assert_refuses(lambda: self.limit().take("site-a", "key"))

    def test_clock_without_zone_refuses(self) -> None:
        self.clock.now = datetime.datetime(2026, 12, 23, 12, 0)
        self.assert_refuses(lambda: self.limit().take("site-a", "key"))

    def test_repeated_key_in_sites_refuses(self) -> None:
        key = site_hash("site-a")
        self.write_raw(f'{{"date": "2026-12-23", "sites": {{"{key}": [], "{key}": []}}}}'.encode())
        self.assert_refuses(lambda: self.limit().take("site-a", "key"))

    def test_repeated_date_key_refuses(self) -> None:
        self.write_raw(b'{"date": "2026-12-23", "date": "2026-12-23", "sites": {}}')
        self.assert_refuses(lambda: self.limit().take("site-a", "key"))

    def test_named_pipe_at_the_count_path_refuses_without_hanging(self) -> None:
        os.remove(self.path)
        os.mkfifo(self.path)
        self.assert_refuses(lambda: self.limit().take("site-a", "key"))
        self.assert_refuses(self.limit().used)

    def test_named_pipe_at_the_lock_path_refuses(self) -> None:
        os.mkfifo(self.path + ddl.LOCK_SUFFIX)
        # flock refuses a pipe on its own; patching it shows the type check is what refuses.
        with mock.patch.object(fcntl, "flock"):
            self.assert_refuses(lambda: self.limit().take("site-a", "key"))

    def test_directory_at_the_lock_path_refuses(self) -> None:
        os.mkdir(self.path + ddl.LOCK_SUFFIX)
        self.assert_refuses(lambda: self.limit().take("site-a", "key"))

    def test_failed_directory_sync_refuses_but_the_picture_counts(self) -> None:
        with mock.patch.object(ddl, "_sync_directory", side_effect=Refusal("sync")):
            self.assert_refuses(lambda: self.limit().take("site-a", "key"))
        self.assertEqual(self.limit().used(), 1)

    def test_held_lock_refuses(self) -> None:
        import fcntl

        lock_fd = os.open(self.path + ddl.LOCK_SUFFIX, os.O_RDWR | os.O_CREAT, 0o600)
        self.addCleanup(os.close, lock_fd)
        fcntl.flock(lock_fd, fcntl.LOCK_EX)
        self.assert_refuses(lambda: self.limit().take("site-a", "key"))

    def test_failed_write_refuses_and_keeps_the_old_count(self) -> None:
        self.assertTrue(self.limit().take("site-a", "first"))
        before = self.read_raw()
        with mock.patch.object(os, "fsync", side_effect=OSError("disk")):
            self.assert_refuses(lambda: self.limit().take("site-a", "second"))
        self.assertEqual(self.read_raw(), before)
        self.assertEqual(self.limit().used(), 1)
        leftovers = [name for name in os.listdir(self.folder_root) if name.endswith(".tmp")]
        self.assertEqual(leftovers, [])

    def test_failed_flush_refuses_and_keeps_the_old_count(self) -> None:
        self.assertTrue(self.limit().take("site-a", "first"))
        before = self.read_raw()
        real_fdopen = os.fdopen

        class BrokenFlush:
            def __init__(self, handle: Any) -> None:
                self._handle = handle

            def __enter__(self) -> Self:
                return self

            def __exit__(self, *exc: object) -> None:
                self._handle.close()

            def write(self, data: bytes) -> int:
                written: int = self._handle.write(data)
                return written

            def flush(self) -> None:
                raise OSError("flush")

            def fileno(self) -> int:
                number: int = self._handle.fileno()
                return number

        def fake_fdopen(fd: int, mode: str) -> Any:
            handle = real_fdopen(fd, mode)
            return BrokenFlush(handle) if "w" in mode else handle

        with mock.patch.object(os, "fdopen", side_effect=fake_fdopen):
            self.assert_refuses(lambda: self.limit().take("site-a", "second"))
        self.assertEqual(self.read_raw(), before)


class Storage(LimitCase):
    def test_the_count_is_on_disk_before_take_returns(self) -> None:
        self.assertTrue(self.limit().take("site-a", "key"))
        self.assertEqual(ddl.DailyDeletionLimit(self.path, self.clock).used(), 1)
        with open(self.path, "rb") as handle:
            doc = json.loads(handle.read())
        self.assertEqual(doc["date"], "2026-12-23")
        self.assertEqual(doc["sites"], {site_hash("site-a"): [picture_hash("site-a", "key")]})

    def test_a_false_answer_writes_nothing(self) -> None:
        limit = self.limit()
        for number in range(ddl.SITE_LIMIT):
            limit.take("site-a", str(number))
        before = self.read_raw()
        self.assertFalse(limit.take("site-a", "more"))
        self.assertEqual(self.read_raw(), before)

    def test_no_folder_or_picture_name_is_in_clear(self) -> None:
        folder = "clear-folder-name"
        key = "clear-picture-key.jpg"
        self.assertTrue(self.limit().take(folder, key))
        with open(self.path, "rb") as handle:
            raw = handle.read()
        self.assertNotIn(folder.encode(), raw)
        self.assertNotIn(key.encode(), raw)
        self.assertNotIn(b"clear", raw)


class CreateFailures(LimitCase):
    def test_a_failed_write_removes_the_new_file_and_create_runs_again(self) -> None:
        other = os.path.join(self.folder_root, "failed.json")
        with mock.patch.object(os, "fsync", side_effect=OSError("disk full")):
            self.assert_refuses(lambda: ddl.create(other, self.clock))
        self.assertFalse(os.path.exists(other))
        ddl.create(other, self.clock)
        self.assertEqual(ddl.DailyDeletionLimit(other, self.clock).used(), 0)

    def test_a_failed_directory_sync_removes_the_new_file_too(self) -> None:
        other = os.path.join(self.folder_root, "dir.json")
        with mock.patch.object(ddl, "_sync_directory", side_effect=Refusal("not written")):
            self.assert_refuses(lambda: ddl.create(other, self.clock))
        self.assertFalse(os.path.exists(other))

    def test_a_path_that_existed_is_never_touched(self) -> None:
        before = self.read_raw()
        with mock.patch.object(os, "fsync", side_effect=OSError("disk full")):
            self.assert_refuses(lambda: ddl.create(self.path, self.clock))
        self.assertEqual(self.read_raw(), before)


class DeepNesting(LimitCase):
    def test_deeply_nested_json_is_the_same_refusal_as_other_unreadable_files(self) -> None:
        # Small enough to pass the size cap, deep enough to exceed the parser's recursion limit.
        self.write_raw(b"[" * 20_000 + b"]" * 20_000)
        for action in (lambda: self.limit().take("site-a", "key"), self.limit().used):
            try:
                action()
            except RecursionError:
                self.fail("deep nesting escaped as a recursion error")
            except Refusal:
                continue
            self.fail("deep nesting was accepted")


if __name__ == "__main__":
    unittest.main()

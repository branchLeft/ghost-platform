#!/usr/bin/env python3
"""Unit tests for seed_replica.py. The snapshot is injected; the replica is
an in-memory double, so no server is touched."""

from __future__ import annotations

import io
import subprocess
import sys
import unittest

import bounded_snapshot as bs
import seed_replica as sr

DUMP_BYTES = b"CREATE TABLE posts (id int);\nINSERT INTO posts VALUES (1);\n"


class _Stderr:
    def text(self) -> str:
        return ""


def _dump(exit_code: int = 0, payload: bytes = DUMP_BYTES) -> bs.StartedDump:
    code = (
        f"import sys; sys.stdout.buffer.write({payload!r}); sys.exit({exit_code})"
    )
    process = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    return bs.StartedDump(process=process, stderr=_Stderr())  # type: ignore[arg-type]


def _report() -> bs.SnapshotReport:
    return bs.SnapshotReport(
        log_file="mysql-bin.000007",
        log_position=4321,
        lock_wait_seconds=0.0,
        hold_seconds=0.0,
        tables_locked=2,
        attempts=1,
        aborted_attempts=0,
    )


class FakeReplica:
    def __init__(self, *, exists: bool = False, status: list[dict[str, str]] | None = None) -> None:
        self.exists = exists
        self.calls: list[str] = []
        self.loaded = b""
        self.started: tuple[str, str, int] | None = None
        self._status = status if status is not None else [CAUGHT_UP]

    def schema_exists(self, schema: str) -> bool:
        self.calls.append("exists")
        return self.exists

    def reset(self, schema: str) -> None:
        self.calls.append("reset")
        self.exists = False

    def load(self, dump) -> None:  # type: ignore[no-untyped-def]
        self.calls.append("load")
        self.loaded = dump.read()

    def start_from(self, schema: str, source_log_file: str, source_log_pos: int) -> None:
        self.calls.append("start")
        self.started = (source_log_file, source_log_pos, 0)  # type: ignore[assignment]

    def replica_status(self) -> dict[str, str]:
        self.calls.append("status")
        return self._status.pop(0) if len(self._status) > 1 else self._status[0]


CAUGHT_UP = {
    "Replica_IO_Running": "Yes",
    "Replica_SQL_Running": "Yes",
    "Seconds_Behind_Source": "0",
    "Last_IO_Error": "",
    "Last_SQL_Error": "",
}


def _reap(process: subprocess.Popen) -> None:  # type: ignore[type-arg]
    if process.poll() is None:
        process.kill()
    process.communicate()


class _Clock:
    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.now += seconds


def _snapshot_fake(dump: bs.StartedDump, report: bs.SnapshotReport, seen: list[dict[str, object]]):  # type: ignore[no-untyped-def]
    def take(**kwargs):  # type: ignore[no-untyped-def]
        seen.append(kwargs)
        return dump, report

    return take


class SeedTests(unittest.TestCase):
    def run_seed(self, replica: FakeReplica, *, reset: bool = False, dump=None, report=None):  # type: ignore[no-untyped-def]
        clock = _Clock()
        seen: list[dict[str, object]] = []
        dump = dump or _dump()
        self.addCleanup(_reap, dump.process)
        result = sr.seed(
            schema="ghost_blog",
            source_factory=None,  # type: ignore[arg-type]
            replica=replica,
            reset=reset,
            clock=clock,
            sleep=clock.sleep,
            snapshot=_snapshot_fake(dump, report or _report(), seen),
            catch_up_deadline_seconds=30.0,
        )
        return result, seen

    def test_refuses_existing_schema_without_reset(self) -> None:
        replica = FakeReplica(exists=True)
        with self.assertRaisesRegex(sr.SeedError, "--reset"):
            self.run_seed(replica)
        self.assertNotIn("load", replica.calls)
        self.assertNotIn("reset", replica.calls)

    def test_reset_replaces_existing_schema_before_snapshot(self) -> None:
        replica = FakeReplica(exists=True)
        self.run_seed(replica, reset=True)
        self.assertEqual(replica.calls[:3], ["exists", "reset", "load"])

    def test_loads_dump_then_starts_from_locked_coordinates(self) -> None:
        replica = FakeReplica()
        result, seen = self.run_seed(replica)
        self.assertEqual(replica.loaded, DUMP_BYTES)
        self.assertEqual(replica.started, ("mysql-bin.000007", 4321, 0))
        self.assertEqual(replica.calls, ["exists", "load", "start", "status"])
        self.assertEqual(result.log_position, 4321)
        self.assertEqual(seen[0]["schemas"], ["ghost_blog"])
        self.assertEqual(seen[0]["coordinates"], bs.COORDINATES_MASTER_STATUS)
        self.assertIn("--databases", seen[0]["dump_args"])  # type: ignore[operator]

    def test_bad_schema_name_is_refused_before_any_io(self) -> None:
        replica = FakeReplica()
        with self.assertRaises(sr.SeedError):
            sr.seed(
                schema="ghost_blog; DROP DATABASE mysql",
                source_factory=None,  # type: ignore[arg-type]
                replica=replica,
                reset=False,
            )
        self.assertEqual(replica.calls, [])

    def test_dump_failure_stops_before_replication_starts(self) -> None:
        replica = FakeReplica()
        with self.assertRaisesRegex(sr.SeedError, "mysqldump exited 3"):
            self.run_seed(replica, dump=_dump(exit_code=3))
        self.assertNotIn("start", replica.calls)

    def test_replica_that_never_catches_up_fails_at_deadline(self) -> None:
        lagging = dict(CAUGHT_UP, Seconds_Behind_Source="NULL")
        replica = FakeReplica(status=[lagging])
        with self.assertRaisesRegex(sr.SeedError, "not caught up"):
            self.run_seed(replica)

    def test_replication_error_fails_at_once(self) -> None:
        broken = dict(CAUGHT_UP, Last_SQL_Error="Duplicate entry")
        replica = FakeReplica(status=[broken])
        with self.assertRaisesRegex(sr.SeedError, "replication error"):
            self.run_seed(replica)

    def test_extra_positional_argument_is_refused(self) -> None:
        with self.assertRaises(SystemExit) as ctx:
            sr.main(["ghost_blog", "db-t1.internal"], environ={})
        self.assertEqual(ctx.exception.code, 2)

    def test_missing_environment_fails_before_connecting(self) -> None:
        self.assertEqual(sr.main(["ghost_blog"], environ={}), 1)


class SqlQuotingTests(unittest.TestCase):
    def test_string_quoting_escapes_quote_and_backslash(self) -> None:
        self.assertEqual(sr._sql_string("a'b\\c"), "'a''b\\\\c'")

    def test_schema_pattern(self) -> None:
        self.assertEqual(sr.check_schema("ghost_blog_1"), "ghost_blog_1")
        with self.assertRaises(sr.SeedError):
            sr.check_schema("a-b")


if __name__ == "__main__":
    unittest.main()

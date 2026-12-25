#!/usr/bin/env python3
"""Seeds one tenant schema on a replica from a table-scoped snapshot of the
source, then replicates it from the position the snapshot recorded.

Order: refuse a schema that already exists on the replica unless `--reset`;
take the snapshot, which locks only that schema's tables and reads the
coordinates (SHOW MASTER STATUS) while locked; load the dump into the replica;
set the replication filter and source position; START REPLICA; then wait,
with a deadline, until both threads run and lag is zero. Any failure exits
non-zero and the replica is left as it stands for inspection.

Usage: seed_replica.py SCHEMA [--reset]

No host is taken from argv: the endpoints come from the environment (see
`env_config`). Extra positional arguments and unknown options are refused by
argparse.
"""

from __future__ import annotations

import argparse
import dataclasses
import os
import re
import subprocess
import sys
import time
from collections.abc import Callable, Mapping, Sequence
from typing import IO, Protocol

import bounded_snapshot
import dump_nightly

SCHEMA_PATTERN = re.compile(r"[A-Za-z0-9_]{1,64}")
CATCH_UP_DEADLINE_SECONDS = 600.0
POLL_SECONDS = 1.0
LOAD_TIMEOUT_SECONDS = 3600.0


class SeedError(Exception):
    """The seed did not finish. The replica is not rolled back."""


class Replica(Protocol):
    def schema_exists(self, schema: str) -> bool: ...

    def reset(self, schema: str) -> None: ...

    def load(self, dump: IO[bytes]) -> None: ...

    def start_from(self, schema: str, source_log_file: str, source_log_pos: int) -> None: ...

    def replica_status(self) -> dict[str, str]: ...

    def server_uuid(self) -> str: ...

    def read_only(self) -> bool: ...

    def replication_source_uuid(self) -> str: ...


@dataclasses.dataclass(frozen=True)
class SeedReport:
    schema: str
    log_file: str
    log_position: int
    lag_seconds: int


def check_schema(schema: str) -> str:
    """Schema names reach SQL text, so only plain identifiers are accepted."""
    if not SCHEMA_PATTERN.fullmatch(schema):
        raise SeedError(f"refusing schema name {schema!r}: letters, digits and underscore only, 64 at most")
    return schema


def _sql_string(value: str) -> str:
    return "'" + value.replace("\\", "\\\\").replace("'", "''") + "'"


def _like_literal(schema: str) -> str:
    """A schema name as a literal in a replication filter pattern: `_` matches any
    single character there, so it is escaped. `check_schema` admits no other wildcard."""
    return schema.replace("_", "\\_")


def _run_mysql(factory: bounded_snapshot.ClientFactory, sql: str, args: Sequence[str] = ("--batch",)) -> str:
    process = factory.spawn(
        "mysql",
        list(args),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    out: bytes
    err: bytes
    out, err = process.communicate(sql.encode(), timeout=LOAD_TIMEOUT_SECONDS)
    if process.returncode != 0:
        raise SeedError(f"mysql exited {process.returncode}: {err.decode(errors='replace')[-400:]!r}")
    return str(out.decode(errors="replace"))


class MysqlReplica:
    """The replica side, driven through the `mysql` client with SQL on stdin.
    Passwords travel in SQL on stdin or in the factory's option file, never
    in argv."""

    def __init__(
        self,
        factory: bounded_snapshot.ClientFactory,
        *,
        source_host: str,
        replication_user: str,
        replication_password: str,
    ) -> None:
        self._factory = factory
        self._source_host = source_host
        self._replication_user = replication_user
        self._replication_password = replication_password

    def _run(self, sql: str, args: Sequence[str] = ("--batch",)) -> str:
        return _run_mysql(self._factory, sql, args)

    def schema_exists(self, schema: str) -> bool:
        out = self._run(
            f"SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = {_sql_string(schema)};",
            ("--batch", "--skip-column-names"),
        )
        return bool(out.strip())

    def reset(self, schema: str) -> None:
        self._run(f"STOP REPLICA; RESET REPLICA ALL; DROP DATABASE `{schema}`;")

    def load(self, dump: IO[bytes]) -> None:
        process = self._factory.spawn("mysql", [], stdin=dump, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        _, err = process.communicate(timeout=LOAD_TIMEOUT_SECONDS)
        if process.returncode != 0:
            raise SeedError(f"loading the dump failed, mysql exited {process.returncode}: {err.decode(errors='replace')[-400:]!r}")

    def start_from(self, schema: str, source_log_file: str, source_log_pos: int) -> None:
        if not isinstance(source_log_pos, int) or source_log_pos < 0:
            raise SeedError(f"refusing binary-log position {source_log_pos!r}")
        self._run(
            f"CHANGE REPLICATION FILTER REPLICATE_WILD_DO_TABLE = ({_sql_string(_like_literal(schema) + '.%')});"
            f" CHANGE REPLICATION SOURCE TO SOURCE_HOST = {_sql_string(self._source_host)},"
            f" SOURCE_USER = {_sql_string(self._replication_user)},"
            f" SOURCE_PASSWORD = {_sql_string(self._replication_password)},"
            f" SOURCE_LOG_FILE = {_sql_string(source_log_file)}, SOURCE_LOG_POS = {source_log_pos},"
            " SOURCE_SSL = 1;"
            " START REPLICA;"
        )

    def replica_status(self) -> dict[str, str]:
        lines = self._run("SHOW REPLICA STATUS;").splitlines()
        if len(lines) < 2:
            return {}
        return dict(zip(lines[0].split("\t"), lines[1].split("\t"), strict=False))

    def server_uuid(self) -> str:
        return read_server_uuid(self._factory)

    def read_only(self) -> bool:
        out = self._run("SELECT @@global.read_only;", ("--batch", "--skip-column-names")).strip()
        if out not in ("0", "1"):
            raise SeedError(f"cannot read the replica's read_only flag: {out!r}")
        return out == "1"

    def replication_source_uuid(self) -> str:
        # Empty when no replication is configured (a promoted or never-started server).
        return self.replica_status().get("Source_UUID", "")


def read_server_uuid(factory: bounded_snapshot.ClientFactory) -> str:
    """Fails closed: any error, or an empty answer, raises."""
    out = _run_mysql(factory, "SELECT @@server_uuid;", ("--batch", "--skip-column-names")).strip()
    if not out:
        raise SeedError("the server's @@server_uuid could not be read")
    return out


def prove_replica_of(replica: Replica, source_uuid: str) -> None:
    """Refuses unless the target is a read-only replica still configured to follow
    the source. Run before any destructive statement on the replica."""
    if replica.read_only() is not True:
        raise SeedError("refusing reset: the target is not read-only, so it is not a replica")
    followed = replica.replication_source_uuid()
    if not followed:
        raise SeedError("refusing reset: the target has no replication configured (not a replica of the source)")
    if followed != source_uuid:
        raise SeedError("refusing reset: the target is not a replica of the source (it follows another server)")


def wait_for_catch_up(
    replica: Replica,
    *,
    deadline_seconds: float,
    clock: Callable[[], float],
    sleep: Callable[[float], None],
) -> dict[str, str]:
    """Polls until both threads run, no error is recorded and lag is zero."""
    deadline = clock() + deadline_seconds
    while True:
        status = replica.replica_status()
        if status.get("Last_IO_Error") or status.get("Last_SQL_Error"):
            raise SeedError(
                f"replication error: IO={status.get('Last_IO_Error')!r} SQL={status.get('Last_SQL_Error')!r}"
            )
        if (
            status.get("Replica_IO_Running") == "Yes"
            and status.get("Replica_SQL_Running") == "Yes"
            and status.get("Seconds_Behind_Source") == "0"
        ):
            return status
        if clock() >= deadline:
            raise SeedError(
                f"replica not caught up within {deadline_seconds}s: IO={status.get('Replica_IO_Running')!r} "
                f"SQL={status.get('Replica_SQL_Running')!r} lag={status.get('Seconds_Behind_Source')!r}"
            )
        sleep(POLL_SECONDS)


def seed(
    *,
    schema: str,
    source_factory: bounded_snapshot.ClientFactory,
    replica: Replica,
    reset: bool,
    limits: bounded_snapshot.Limits = bounded_snapshot.Limits(),
    clock: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] = time.sleep,
    log: Callable[[str], None] = lambda message: None,
    snapshot: Callable[..., tuple[bounded_snapshot.StartedDump, bounded_snapshot.SnapshotReport]] = (
        bounded_snapshot.take_bounded_snapshot
    ),
    catch_up_deadline_seconds: float = CATCH_UP_DEADLINE_SECONDS,
    read_source_uuid: Callable[[], str] | None = None,
) -> SeedReport:
    check_schema(schema)
    # Identity first, on every path: fails closed if either server cannot be read.
    source_uuid = (read_source_uuid or (lambda: read_server_uuid(source_factory)))()
    if not source_uuid:
        raise SeedError("refusing: the source's @@server_uuid is empty")
    if replica.server_uuid() == source_uuid:
        raise SeedError("refusing: the target has the same @@server_uuid as the source")
    if replica.schema_exists(schema):
        if not reset:
            raise SeedError(f"schema {schema} already exists on the replica; pass --reset to replace it")
        prove_replica_of(replica, source_uuid)
        replica.reset(schema)

    dump, report = snapshot(
        factory=source_factory,
        schemas=[schema],
        dump_args=(*dump_nightly.DUMP_ARGS, "--databases", schema),
        limits=limits,
        clock=clock,
        sleep=sleep,
        log=log,
        coordinates=bounded_snapshot.COORDINATES_MASTER_STATUS,
    )
    if dump.process.stdout is None:
        raise SeedError("mysqldump was started without a stdout pipe")
    try:
        replica.load(dump.process.stdout)
    except BaseException:
        bounded_snapshot.kill_process(dump.process)
        raise
    code = dump.process.wait()
    if code != 0:
        raise SeedError(f"mysqldump exited {code}: {dump.stderr.text()!r}")

    replica.start_from(schema, report.log_file, report.log_position)
    status = wait_for_catch_up(
        replica, deadline_seconds=catch_up_deadline_seconds, clock=clock, sleep=sleep
    )
    return SeedReport(
        schema=schema,
        log_file=report.log_file,
        log_position=report.log_position,
        lag_seconds=int(status.get("Seconds_Behind_Source", "0")),
    )


def _read_secret(path: str) -> str:
    with open(path, encoding="utf-8") as handle:
        return handle.read().rstrip("\n")


def env_config(environ: Mapping[str, str]) -> dict[str, str]:
    """Names the variables the CLI needs. Each is required; a missing one
    stops the run before any connection is made."""
    names = (
        "SEED_REPLICA_SOURCE_HOST",
        "SEED_REPLICA_SOURCE_USER",
        "SEED_REPLICA_SOURCE_PASSWORD_FILE",
        "SEED_REPLICA_REPLICA_HOST",
        "SEED_REPLICA_REPLICA_USER",
        "SEED_REPLICA_REPLICA_PASSWORD_FILE",
        "SEED_REPLICA_REPLICATION_USER",
        "SEED_REPLICA_REPLICATION_PASSWORD_FILE",
    )
    missing = [name for name in names if not environ.get(name)]
    if missing:
        raise SeedError(f"missing environment: {', '.join(missing)}")
    return {name: environ[name] for name in names}


def main(argv: Sequence[str] | None = None, environ: Mapping[str, str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Seed one tenant schema on a replica from a bounded snapshot.")
    parser.add_argument("schema", help="the one schema to seed; no host argument exists")
    parser.add_argument("--reset", action="store_true", help="replace the schema if the replica already has it")
    args = parser.parse_args(argv)
    try:
        cfg = env_config(os.environ if environ is None else environ)
        source = bounded_snapshot.ClientFactory(
            connection_args=["--host", cfg["SEED_REPLICA_SOURCE_HOST"], "--user", cfg["SEED_REPLICA_SOURCE_USER"],
                             "--ssl-mode=REQUIRED"],
            password=_read_secret(cfg["SEED_REPLICA_SOURCE_PASSWORD_FILE"]),
            env={"PATH": os.environ.get("PATH", "")},
        )
        target = bounded_snapshot.ClientFactory(
            connection_args=["--host", cfg["SEED_REPLICA_REPLICA_HOST"], "--user", cfg["SEED_REPLICA_REPLICA_USER"],
                             "--ssl-mode=REQUIRED"],
            password=_read_secret(cfg["SEED_REPLICA_REPLICA_PASSWORD_FILE"]),
            env={"PATH": os.environ.get("PATH", "")},
        )
        replica = MysqlReplica(
            target,
            source_host=cfg["SEED_REPLICA_SOURCE_HOST"],
            replication_user=cfg["SEED_REPLICA_REPLICATION_USER"],
            replication_password=_read_secret(cfg["SEED_REPLICA_REPLICATION_PASSWORD_FILE"]),
        )
        report = seed(
            schema=args.schema,
            source_factory=source,
            replica=replica,
            reset=args.reset,
            log=lambda message: print(message, file=sys.stderr),
        )
    except (SeedError, bounded_snapshot.SnapshotError, OSError) as exc:
        print(f"seed_replica: FAILED: {exc}", file=sys.stderr)
        return 1
    print(
        f"seed_replica: schema {report.schema} seeded from {report.log_file}:{report.log_position}; "
        f"replica lag {report.lag_seconds}s"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

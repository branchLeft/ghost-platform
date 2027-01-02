#!/usr/bin/env python3
"""Proof: a per-tenant point-in-time restore against a real MySQL server.

The unit tests in test_extract_tenant_binlog.py drive extract_tenant_binlog
with FakeMysqlbinlog. This proof runs the same pipeline against a real
mysqld (the digest db/RUNBOOK-db.md pins, with the db1 config mounted) and the
real mysqlbinlog and mysql client inside that same image:

1. Tenant A and tenant B are written interleaved, with cross-session writes
   both ways: a session that has `USE`d tenant_b inserts into tenant_a, and
   the mirror image. Tenant A's dump is taken between two of its writes.
2. The binlog is rotated mid-window, so the replay crosses a file boundary.
3. A restore of tenant A to a chosen instant is run through
   extract_tenant_binlog.restore_point_in_time against a scratch target that
   loaded A's dump and has an empty tenant B.

Green: tenant A on the target holds exactly its writes before the instant (the
cross-session write into A included), its later post is absent, and tenant B
has no rows at all. Red (`--sabotage drop-filter`): the `--database=` argument
is removed from the mysqlbinlog call, B's events arrive on the target, and the
run prints `RED tenant isolation` and exits 1.

Exit codes: 0 green, 1 red or a setup failure. A red verdict always carries the
`RED tenant isolation` line, so the CI step can tell it from a setup failure.
Nothing here reaches a host other than the local Docker daemon.
"""

from __future__ import annotations

import argparse
import os
import pathlib
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable, Sequence

import extract_tenant_binlog as etb

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
CNF = REPO_ROOT / "db" / "stack" / "conf.d" / "branchleft.cnf"
RUNBOOK = REPO_ROOT / "db" / "RUNBOOK-db.md"
PLATFORM = os.environ.get("PROOF_PLATFORM", "linux/amd64")
SABOTAGES = ("drop-filter",)

# The recovery toolbox image, built locally from db/recovery/Dockerfile (the
# command db/recovery/README.md gives). Its mysqlbinlog is the one the drill uses.
TOOLBOX = os.environ.get("PROOF_TOOLBOX", "branchleft-recovery:ci")
# The toolbox runs as its image's non-root user (10001), which cannot read the
# runner's 0700 work directory; the mysqlbinlog container runs as this runner's uid.
RUNNER_USER = f"{os.getuid()}:{os.getgid()}" if hasattr(os, "getuid") else "10001:10001"
SOURCE = f"tenant-pitr-source-{os.getpid()}"
TARGET = f"tenant-pitr-target-{os.getpid()}"

TABLE_DDL = (
    "CREATE TABLE {db}.t (id INT PRIMARY KEY AUTO_INCREMENT, note VARCHAR(64) NOT NULL)"
)

# Tenant A's writes before its dump, then the interleaved window. Each
# statement runs in its own mysql session; `USE` names the session's database,
# which is not the table a row event targets.
BEFORE_DUMP = ["INSERT INTO tenant_a.t (note) VALUES ('a0')"]
WINDOW = [
    "INSERT INTO tenant_a.t (note) VALUES ('a1')",
    "INSERT INTO tenant_b.t (note) VALUES ('b1')",
    "USE tenant_b; INSERT INTO tenant_a.t (note) VALUES ('AX')",
    "INSERT INTO tenant_b.t (note) VALUES ('b2')",
    "FLUSH BINARY LOGS",
    "INSERT INTO tenant_a.t (note) VALUES ('a2')",
    "USE tenant_a; INSERT INTO tenant_b.t (note) VALUES ('BX')",
]
AFTER_INSTANT = [
    "INSERT INTO tenant_a.t (note) VALUES ('a3-late')",
    "INSERT INTO tenant_b.t (note) VALUES ('b3')",
    "FLUSH BINARY LOGS",
]
EXPECTED_A = sorted(["a0", "a1", "AX", "a2"])
EXPECTED_B_ROWS = 0


class ProofError(Exception):
    """Setup or infrastructure failed; not a verdict on tenant isolation."""


def pinned_image() -> str:
    pins = sorted(
        set(
            re.findall(
                r"mysql:8\.0@sha256:[0-9a-f]{64}", RUNBOOK.read_text(encoding="utf-8")
            )
        )
    )
    if len(pins) != 1:
        raise ProofError(
            f"db/RUNBOOK-db.md must pin exactly one mysql:8.0 digest, found: {pins}"
        )
    return pins[0]


def _docker(
    args: Sequence[str], *, data: bytes | None = None, env: dict[str, str] | None = None
) -> subprocess.CompletedProcess[bytes]:
    merged = {**os.environ, **(env or {})}
    return subprocess.run(
        ["docker", *args], input=data, capture_output=True, check=False, env=merged
    )


def _docker_ok(
    args: Sequence[str], *, data: bytes | None = None, env: dict[str, str] | None = None
) -> bytes:
    result = _docker(args, data=data, env=env)
    if result.returncode != 0:
        raise ProofError(
            f"docker {' '.join(args[:2])} exited {result.returncode}: {result.stderr.decode(errors='replace')}"
        )
    return result.stdout


def mysql_query(container: str, sql: str, password: str) -> str:
    out = _docker_ok(
        ["exec", "-i", "-e", "MYSQL_PWD", container, "mysql", "-uroot", "-N", "-B"],
        data=sql.encode(),
        env={"MYSQL_PWD": password},
    )
    return out.decode()


def start_server(name: str, image: str, password: str) -> None:
    # Same shape as prove-snapshot-locking.sh: the db1 config mounted read-only,
    # the bind address overridden (db1's private address is not in a container),
    # and the root password passed by name so it stays out of argv.
    _docker_ok(
        [
            "run",
            "-d",
            "--platform",
            PLATFORM,
            "--name",
            name,
            "--network",
            "none",
            "-e",
            "MYSQL_ROOT_PASSWORD",
            "-v",
            f"{CNF}:/etc/mysql/conf.d/branchleft.cnf:ro",
            image,
            "--bind-address=0.0.0.0",
        ],
        env={"MYSQL_ROOT_PASSWORD": password},
    )


def wait_ready(name: str, password: str) -> None:
    for _ in range(240):
        probe = _docker(
            [
                "exec",
                "-e",
                "MYSQL_PWD",
                name,
                "mysql",
                "-uroot",
                "-N",
                "-B",
                "-e",
                "SELECT @@port",
            ],
            env={"MYSQL_PWD": password},
        )
        if probe.returncode == 0 and probe.stdout.strip() == b"3306":
            return
        time.sleep(1)
    raise ProofError(f"{name} never answered a real query")


def _binlog_names(container: str) -> list[str]:
    listing = (
        _docker_ok(["exec", container, "sh", "-c", "ls /var/lib/mysql"])
        .decode()
        .split()
    )
    return sorted(n for n in listing if re.fullmatch(r"mysql-bin\.\d{6}", n))


def run_proof(sabotage: str | None) -> int:
    image = pinned_image()
    password = secrets.token_hex(16)
    work = pathlib.Path(tempfile.mkdtemp(prefix="tenant-pitr-"))
    os.chmod(work, 0o700)
    binlog_dir = work / "binlogs"
    binlog_dir.mkdir()
    try:
        print(f"== setup: {image} on {PLATFORM}")
        start_server(SOURCE, image, password)
        start_server(TARGET, image, password)
        wait_ready(SOURCE, password)
        wait_ready(TARGET, password)

        def sql_source(sql: str) -> str:
            return mysql_query(SOURCE, sql, password)

        sql_source(
            "CREATE DATABASE tenant_a; CREATE DATABASE tenant_b; "
            + TABLE_DDL.format(db="tenant_a")
            + "; "
            + TABLE_DDL.format(db="tenant_b")
            + ";"
        )
        for stmt in BEFORE_DUMP:
            sql_source(stmt)

        dump = _docker_ok(
            [
                "exec",
                "-e",
                "MYSQL_PWD",
                SOURCE,
                "mysqldump",
                "-uroot",
                "--source-data=2",
                "--single-transaction",
                "--databases",
                "tenant_a",
            ],
            env={"MYSQL_PWD": password},
        )
        dump_path = work / "tenant_a.sql"
        dump_path.write_bytes(dump)

        for stmt in WINDOW:
            sql_source(stmt)
        time.sleep(2)
        # Whole seconds: mysqlbinlog's --stop-datetime is second-granular, and
        # the two-second gaps either side keep every event off the boundary.
        instant = sql_source(
            "SELECT DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%d %H:%i:%s')"
        ).strip()
        time.sleep(2)
        for stmt in AFTER_INSTANT:
            sql_source(stmt)

        for name in _binlog_names(SOURCE):
            _docker_ok(
                ["cp", f"{SOURCE}:/var/lib/mysql/{name}", str(binlog_dir / name)]
            )
        binlogs = sorted(str(p) for p in binlog_dir.iterdir())
        print(
            f"== source: {len(binlogs)} binlog files; dump taken before the window; restore instant {instant} UTC"
        )

        def target_sql(sql: str) -> str:
            return mysql_query(TARGET, sql, password)

        _docker_ok(
            ["exec", "-i", "-e", "MYSQL_PWD", TARGET, "mysql", "-uroot"],
            data=dump,
            env={"MYSQL_PWD": password},
        )
        target_sql("CREATE DATABASE tenant_b; " + TABLE_DDL.format(db="tenant_b") + ";")

        runner = make_runner(image, work, sabotage)
        result = etb.restore_point_in_time(
            dump_text=dump.decode(errors="replace"),
            binlog_paths=binlogs,
            tenant_database="tenant_a",
            stop_datetime=instant,
            apply_host=TARGET,
            apply_user="root",
            apply_password=password,
            run=runner,
        )
        print(
            f"== restore: {result.row_events} row events and {result.statements} statements applied for tenant_a"
        )

        notes_a = sorted(
            line
            for line in target_sql(
                "SELECT note FROM tenant_a.t ORDER BY id"
            ).splitlines()
            if line
        )
        b_rows = int(target_sql("SELECT COUNT(*) FROM tenant_b.t").strip())
        print(f"== target tenant_a notes: {notes_a}")
        print(f"== target tenant_b rows: {b_rows}")

        failures: list[str] = []
        if notes_a != EXPECTED_A:
            failures.append(f"tenant A restored to {notes_a}, expected {EXPECTED_A}")
        if b_rows != EXPECTED_B_ROWS:
            failures.append(
                f"{b_rows} tenant B row(s) reached the restore, expected {EXPECTED_B_ROWS}"
            )
        if failures:
            print("RED tenant isolation: " + "; ".join(failures))
            return 1
        print(
            "GREEN tenant isolation: A restored to the instant, no tenant B row reached the restore"
        )
        return 0
    finally:
        _docker(["rm", "-f", SOURCE, TARGET])
        shutil.rmtree(work, ignore_errors=True)


def make_runner(
    image: str, work: pathlib.Path, sabotage: str | None
) -> Callable[..., subprocess.CompletedProcess[bytes]]:
    """Routes the pipeline's own mysqlbinlog and mysql argv to the pinned image.
    mysqlbinlog runs in a throwaway container with the binlog directory mounted
    at the same path; mysql runs inside the target container. The sabotage
    drops the `--database=` argument, the one place the tenant filter lives."""

    def run(
        argv: list[str],
        *,
        input: bytes | None = None,
        env: dict[str, str] | None = None,
        **_: object,
    ) -> subprocess.CompletedProcess[bytes]:
        child_env = env
        if argv[0] == "mysqlbinlog":
            args = [
                a
                for a in argv[1:]
                if not (sabotage == "drop-filter" and a.startswith("--database="))
            ]
            # The pinned server image ships no mysqlbinlog; the recovery toolbox
            # (db/recovery/Dockerfile) carries the one matched to the same MySQL line.
            cmd = [
                "run",
                "--rm",
                "--platform",
                PLATFORM,
                "--network",
                "none",
                "--user",
                RUNNER_USER,
                "--entrypoint",
                "mysqlbinlog",
                "-e",
                "TZ=UTC",
                "-v",
                f"{work}:{work}:ro",
                TOOLBOX,
                *args,
            ]
            return _docker(cmd, env=child_env)
        if argv[0] == "mysql":
            return _docker(
                ["exec", "-i", "-e", "MYSQL_PWD", TARGET, "mysql", "-uroot"],
                data=input,
                env=child_env,
            )
        raise ProofError(f"unexpected command {argv[0]!r}")

    return run


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument(
        "--sabotage",
        choices=SABOTAGES,
        default=None,
        help="Make the run red on purpose (the guard's own test)",
    )
    args = parser.parse_args(argv)

    if os.environ.get("DOCKER_HOST"):
        print(
            "REFUSED: DOCKER_HOST is set; this proof runs only in the local Docker context",
            file=sys.stderr,
        )
        return 1
    try:
        return run_proof(args.sabotage)
    except ProofError as exc:
        print(f"FAILED: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())

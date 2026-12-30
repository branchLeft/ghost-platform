#!/usr/bin/env python3
"""Checks that the demo gate listens only on its loopback address.

Usage: demo_gate_bind.py    (on the demo host, as root)

Reads the listeners on the gate's port with `ss`. Exits 1 unless the only
listener is the gate's own container process, on the address demo_gate.py
binds (`LISTEN_HOST:PORT`). Exit 0 means the gate is not reached past the
edge. Reads only; it changes nothing on the host. See demo_gate.md.
"""

from __future__ import annotations

import subprocess
import sys
from typing import Callable, Sequence

import demo_gate as dg

SS = "/usr/bin/ss"
DOCKER = dg.DOCKER

Runner = Callable[[Sequence[str]], str]


def run_output(argv: Sequence[str]) -> str:
    completed = subprocess.run(list(argv), capture_output=True, text=True, check=True)
    return completed.stdout


def listener_problems(ss_output: str, expected: str, owner_pid: int) -> list[str]:
    """Return one problem per listener that is not `expected` owned by `owner_pid`.

    `ss_output` is `ss -Hltnp 'sport = :PORT'`. An empty result means one
    listener, on `expected`, owned by the gate's process.
    """
    problems: list[str] = []
    listeners = [line for line in ss_output.splitlines() if line.strip()]
    if not listeners:
        return ["no listener on the gate port"]
    for line in listeners:
        fields = line.split()
        local = fields[3] if len(fields) > 3 else "?"
        pid_marker = f"pid={owner_pid}," if owner_pid else ""
        if local != expected or pid_marker not in line:
            problems.append(f"listener {local} is not {expected} owned by pid {owner_pid}: {line.strip()}")
    return problems


def gate_pid(runner: Runner = run_output) -> int:
    return int(runner([DOCKER, "inspect", "-f", "{{.State.Pid}}", dg.CONTAINER_NAME]).strip())


def main(runner: Runner = run_output) -> int:
    expected = f"{dg.LISTEN_HOST}:{dg.PORT}"
    listeners = runner([SS, "-Hltnp", f"sport = :{dg.PORT}"])
    problems = listener_problems(listeners, expected, gate_pid(runner))
    for problem in problems:
        print(f"FAIL: {problem}", file=sys.stderr)
    if problems:
        return 1
    print(f"OK: the only listener on port {dg.PORT} is {expected}, owned by the gate")
    return 0


if __name__ == "__main__":
    sys.exit(main())

"""Shared runner for the sabotage proofs in this directory.

Each case of a proof runs on its own scratch copy. `run_in_parallel` runs the
cases at most `worker_count()` at a time and yields them back in the order they
were written, so the output reads the same as a one-at-a-time run. A worker that
raises re-raises in the caller, so a crash ends the proof with a non-zero exit
and is never counted as a red result.
"""

from __future__ import annotations

import os
from collections.abc import Callable, Iterator, Sequence
from concurrent.futures import Future, ThreadPoolExecutor
from typing import TypeVar

MAX_WORKERS = 4

Case = TypeVar("Case")
Result = TypeVar("Result")


def worker_count() -> int:
    """At most the CPUs this machine has, and never more than MAX_WORKERS."""
    return max(1, min(os.cpu_count() or 1, MAX_WORKERS))


def run_in_parallel(cases: Sequence[Case], work: Callable[[Case], Result]) -> Iterator[tuple[Case, Result]]:
    """Yield (case, work(case)) in the written order of `cases`.

    The work runs on threads: each case is a subprocess run, so the threads
    spend their time waiting on child processes.
    """
    pool = ThreadPoolExecutor(max_workers=worker_count())
    try:
        futures: list[tuple[Case, Future[Result]]] = [(case, pool.submit(work, case)) for case in cases]
        for case, future in futures:
            yield case, future.result()
    finally:
        pool.shutdown(wait=True, cancel_futures=True)


def suite_passed(returncode: int, suite: str) -> bool:
    """True for exit 0. A negative code means the suite was killed by a signal:
    that is a crash, not a red result, so it raises."""
    if returncode < 0:
        raise RuntimeError(f"{suite} was killed by signal {-returncode}")
    return returncode == 0

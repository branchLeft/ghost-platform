"""Measure the stop-then-start gap of a tenant Ghost colour swap from the public site.

Run `probe` while a swap is dispatched by hand. It polls one public URL every
interval and prints the gap from the first failing probe to the first healthy
probe after it. Each probe is at most one `interval` late, so the gap is
accurate to one interval. Run `summarise` on the gaps from several swaps for the
median and the maximum. It sends no credentials and runs no swap itself.
"""

from __future__ import annotations

import argparse
import http.client
import statistics
import sys
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Sequence
from dataclasses import dataclass

PROBE_TIMEOUT_S = 1.0


@dataclass(frozen=True)
class Sample:
    """One probe: the monotonic time it started and whether the site answered healthy."""

    at: float
    healthy: bool


@dataclass(frozen=True)
class Gap:
    """The first failing probe, the first healthy probe after it, and the seconds between."""

    first_failing: float
    first_healthy_after: float
    seconds: float


def gap_from_samples(samples: Sequence[Sample]) -> Gap | None:
    """Return the gap, or None when no failure is seen or the site never recovers in the window."""
    first_failing = next((s for s in samples if not s.healthy), None)
    if first_failing is None:
        return None
    recovered = next((s for s in samples if s.healthy and s.at > first_failing.at), None)
    if recovered is None:
        return None
    return Gap(first_failing.at, recovered.at, recovered.at - first_failing.at)


def fetch_healthy(url: str) -> bool:
    """A probe is healthy when the URL answers 2xx or 3xx within the timeout. Errors and 4xx/5xx are not."""
    try:
        with urllib.request.urlopen(url, timeout=PROBE_TIMEOUT_S) as response:  # noqa: S310
            status: int = response.status
            return 200 <= status < 400
    except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError):
        return False


def run_window(
    fetch: Callable[[], bool],
    window_s: float,
    interval_s: float,
    clock: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] = time.sleep,
) -> list[Sample]:
    """Probe every interval_s seconds for window_s seconds and return every sample."""
    samples: list[Sample] = []
    start = clock()
    next_at = start
    while clock() - start < window_s:
        now = clock()
        if now < next_at:
            sleep(next_at - now)
            continue
        samples.append(Sample(now, fetch()))
        next_at = max(next_at + interval_s, clock())
    return samples


def median_and_max(gaps: Sequence[float]) -> tuple[float, float]:
    """Median and maximum of the measured gaps, in seconds."""
    if not gaps:
        raise ValueError("no gaps to summarise")
    return statistics.median(gaps), max(gaps)


def _probe(args: argparse.Namespace) -> int:
    interval_s = args.interval_ms / 1000
    samples = run_window(lambda: fetch_healthy(args.url), args.window_s, interval_s)
    gap = gap_from_samples(samples)
    failing = sum(1 for s in samples if not s.healthy)
    if gap is None:
        print(f"no gap: {len(samples)} probes, {failing} failing, no failure followed by recovery")
        return 1
    print(f"gap_seconds={gap.seconds:.3f} probes={len(samples)} failing={failing}")
    return 0


def _summarise(args: argparse.Namespace) -> int:
    median, worst = median_and_max(args.gaps)
    print(f"runs={len(args.gaps)} median_seconds={median:.3f} max_seconds={worst:.3f}")
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)

    probe = sub.add_parser("probe", help="poll one URL for a window and print the gap")
    probe.add_argument("--url", required=True, help="the public URL of the demo site")
    probe.add_argument("--window-s", type=float, default=300.0)
    probe.add_argument("--interval-ms", type=int, default=250)
    probe.set_defaults(run=_probe)

    summary = sub.add_parser("summarise", help="median and maximum of gaps in seconds")
    summary.add_argument("gaps", nargs="+", type=float)
    summary.set_defaults(run=_summarise)

    args = parser.parse_args(argv)
    run: Callable[[argparse.Namespace], int] = args.run
    return run(args)


if __name__ == "__main__":
    sys.exit(main())

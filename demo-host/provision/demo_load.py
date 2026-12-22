#!/usr/bin/env python3
"""Drives the demo load plan against one demo slot's public landing page, and
refuses to send unless every slot reports production mode.

Usage: demo_load.py --host HOST [--rate N] [--duration S]
                    [--send --modes-json FILE]

Without `--send` this is a dry run: it prints the plan and sends nothing.
With `--send` it first checks every slot's NODE_ENV from FILE (a JSON object
of slot to value, `"production"` only passes), then sends. The plan, its
reasons and what the run reads are in demo_load_plan.md.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Callable, Mapping, Sequence

from render_demo_site import LANDING_PATH
from render_slot_sudoers import SLOT_NAMES

# The hosts this tool may target: exactly the demo hostnames the repository
# already names (scripts/test-demo-gate.sh). A host outside this list is refused
# before anything is sent. No live host is named here: the change that plans
# a run adds the live slots' names from the estate's demo DNS zone file, so
# the list stays closed and reviewed.
ALLOWED_HOSTS: tuple[str, ...] = ("slot0.demo.test", "slot1.demo.test")

# Hard caps. No argument can raise them.
MAX_RATE_PER_SECOND = 4
MAX_DURATION_SECONDS = 300
# Planned figures, each at or under its cap.
PLANNED_RATE_PER_SECOND = 2
PLANNED_DURATION_SECONDS = 120

# Pass mark, read from the client side of every request.
P95_PASS_MS = 1000.0
ERROR_RATE_PASS = 0.005
# The run stops early after this many failures in a row.
MAX_CONSECUTIVE_ERRORS = 10
REQUEST_TIMEOUT_SECONDS = 10

PRODUCTION = "production"


class DemoLoadRefused(Exception):
    """The run must not start; the message says why, in one line."""


@dataclass(frozen=True)
class Plan:
    host: str
    rate: int
    duration: int

    @property
    def url(self) -> str:
        return f"https://{self.host}{LANDING_PATH}"

    @property
    def requests(self) -> int:
        return self.rate * self.duration


@dataclass(frozen=True)
class Result:
    sent: int
    errors: int
    p95_ms: float
    stopped_early: bool

    @property
    def error_rate(self) -> float:
        return self.errors / self.sent if self.sent else 1.0

    def passes(self) -> bool:
        return (
            self.sent > 0
            and not self.stopped_early
            and self.p95_ms <= P95_PASS_MS
            and self.error_rate <= ERROR_RATE_PASS
        )


def build_plan(
    host: str,
    rate: int = PLANNED_RATE_PER_SECOND,
    duration: int = PLANNED_DURATION_SECONDS,
) -> Plan:
    """The one plan this tool will run. Refuses a host off the list, and a rate
    or duration that is not a positive whole number within its hard cap."""
    if host not in ALLOWED_HOSTS:
        raise DemoLoadRefused(f"host {host!r} is not on the demo host list")
    if not 1 <= rate <= MAX_RATE_PER_SECOND:
        raise DemoLoadRefused(f"rate {rate} is outside 1 to {MAX_RATE_PER_SECOND} requests a second")
    if not 1 <= duration <= MAX_DURATION_SECONDS:
        raise DemoLoadRefused(f"duration {duration}s is outside 1 to {MAX_DURATION_SECONDS} seconds")
    return Plan(host=host, rate=rate, duration=duration)


def check_production_mode(modes: Mapping[str, str], slots: Sequence[str] = SLOT_NAMES) -> None:
    """Refuses unless every slot reports NODE_ENV exactly `production`. A slot
    not reported, or reporting anything else, is named in the one refusal."""
    if not slots:
        raise DemoLoadRefused("no slots to check, so nothing was verified")
    reasons: list[str] = []
    for slot in slots:
        if slot not in modes:
            reasons.append(f"slot {slot}: no NODE_ENV reported")
        elif modes[slot] != PRODUCTION:
            reasons.append(f"slot {slot}: NODE_ENV is {modes[slot]!r}, not {PRODUCTION!r}")
    if reasons:
        raise DemoLoadRefused("; ".join(reasons))


def p95(latencies_ms: Sequence[float]) -> float:
    """Nearest-rank 95th percentile; 0.0 for an empty run."""
    if not latencies_ms:
        return 0.0
    ordered = sorted(latencies_ms)
    return ordered[math.ceil(0.95 * len(ordered)) - 1]


def run_plan(
    plan: Plan,
    send: Callable[[str], int],
    clock: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] = time.sleep,
) -> Result:
    """Sends the plan's requests at the planned rate, one at a time. `send`
    returns the HTTP status, or 0 when no answer came. Stops early after
    MAX_CONSECUTIVE_ERRORS failures in a row."""
    latencies: list[float] = []
    errors = 0
    in_a_row = 0
    stopped = False
    interval = 1.0 / plan.rate
    for _ in range(plan.requests):
        started = clock()
        status = send(plan.url)
        latencies.append((clock() - started) * 1000.0)
        if not 200 <= status < 400:
            errors += 1
            in_a_row += 1
            if in_a_row >= MAX_CONSECUTIVE_ERRORS:
                stopped = True
                break
        else:
            in_a_row = 0
        sleep(interval)
    return Result(sent=len(latencies), errors=errors, p95_ms=p95(latencies), stopped_early=stopped)


def http_send(url: str) -> int:
    """One GET. Any HTTP status is returned as is; no answer at all is 0."""
    try:
        with urllib.request.urlopen(url, timeout=REQUEST_TIMEOUT_SECONDS) as response:  # noqa: S310
            return int(response.status)
    except urllib.error.HTTPError as error:
        return int(error.code)
    except OSError:
        return 0


def describe(plan: Plan) -> str:
    return (
        f"plan: {plan.requests} GET requests to {plan.url}, "
        f"{plan.rate} a second for {plan.duration}s, pass mark p95 <= {P95_PASS_MS:.0f} ms "
        f"and errors <= {ERROR_RATE_PASS:.1%}"
    )


def main(
    argv: list[str] | None = None,
    send: Callable[[str], int] = http_send,
    clock: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] = time.sleep,
) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", required=True)
    parser.add_argument("--rate", type=int, default=PLANNED_RATE_PER_SECOND)
    parser.add_argument("--duration", type=int, default=PLANNED_DURATION_SECONDS)
    parser.add_argument("--send", action="store_true", help="send for real; without it, a dry run")
    parser.add_argument("--modes-json", help="JSON object of slot to NODE_ENV; required with --send")
    args = parser.parse_args(argv)
    try:
        plan = build_plan(args.host, args.rate, args.duration)
        if not args.send:
            print(describe(plan))
            print("dry run: nothing was sent")
            return 0
        if not args.modes_json:
            raise DemoLoadRefused("--send needs --modes-json, so the production mode check can run")
        with open(args.modes_json, encoding="utf-8") as handle:
            modes = json.load(handle)
        if not isinstance(modes, dict) or not all(
            isinstance(k, str) and isinstance(v, str) for k, v in modes.items()
        ):
            raise DemoLoadRefused("--modes-json must be a JSON object of slot to string")
        check_production_mode(modes)
    except DemoLoadRefused as refusal:
        print(f"REFUSED: {refusal}", file=sys.stderr)
        return 2
    except (OSError, json.JSONDecodeError) as error:
        print(f"REFUSED: cannot read --modes-json ({type(error).__name__})", file=sys.stderr)
        return 2
    print(describe(plan))
    result = run_plan(plan, send, clock, sleep)
    print(
        f"sent {result.sent}, errors {result.errors}, p95 {result.p95_ms:.1f} ms, "
        f"stopped early: {result.stopped_early}, pass: {result.passes()}"
    )
    return 0 if result.passes() else 1


if __name__ == "__main__":
    raise SystemExit(main())

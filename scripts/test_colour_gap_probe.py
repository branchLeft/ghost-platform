"""Unit tests for colour_gap_probe: the gap rule, the window loop and the summary."""

from __future__ import annotations

import socketserver
import threading

import pytest

from colour_gap_probe import Sample, fetch_healthy, gap_from_samples, median_and_max, run_window


def test_gap_runs_from_first_failure_to_next_healthy() -> None:
    samples = [Sample(0.0, True), Sample(1.0, False), Sample(1.25, False), Sample(2.0, True)]
    gap = gap_from_samples(samples)
    assert gap is not None
    assert gap.first_failing == 1.0
    assert gap.first_healthy_after == 2.0
    assert gap.seconds == pytest.approx(1.0)


def test_no_failure_means_no_gap() -> None:
    assert gap_from_samples([Sample(0.0, True), Sample(0.25, True)]) is None


def test_failure_without_recovery_means_no_gap() -> None:
    assert gap_from_samples([Sample(0.0, True), Sample(0.25, False)]) is None


def test_run_window_samples_on_the_interval() -> None:
    now = [0.0]

    def clock() -> float:
        return now[0]

    def sleep(seconds: float) -> None:
        now[0] += seconds

    samples = run_window(lambda: True, window_s=1.0, interval_s=0.25, clock=clock, sleep=sleep)
    assert [round(s.at, 2) for s in samples] == [0.0, 0.25, 0.5, 0.75]


def test_median_and_max() -> None:
    median, worst = median_and_max([1.0, 3.0, 2.0, 5.0, 4.0])
    assert median == 3.0
    assert worst == 5.0


def test_median_and_max_refuses_empty() -> None:
    with pytest.raises(ValueError):
        median_and_max([])


class _DropMidResponse(socketserver.BaseRequestHandler):
    """Reads the request, sends a status line cut short, then closes the connection."""

    def handle(self) -> None:
        self.request.recv(4096)
        self.request.sendall(b"HTTP/1.1 20")
        self.request.close()


def test_connection_dropped_mid_response_is_one_unhealthy_sample() -> None:
    with socketserver.TCPServer(("127.0.0.1", 0), _DropMidResponse) as server:
        port = server.server_address[1]
        thread = threading.Thread(target=server.handle_request, daemon=True)
        thread.start()
        healthy = fetch_healthy(f"http://127.0.0.1:{port}/")
        thread.join(timeout=5)
    assert healthy is False


def test_run_continues_after_a_dropped_response() -> None:
    outcomes = iter([False, True, True])
    samples = run_window(lambda: next(outcomes), window_s=0.3, interval_s=0.1)
    assert [s.healthy for s in samples] == [False, True, True]
    assert gap_from_samples(samples) is not None

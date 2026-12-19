#!/usr/bin/env python3
"""Tests for health_router, over real unix sockets and real loopback HTTP.

A fake sidecar listens on a unix socket in a temporary tree with the real
directory modes; the router is started on an OS-chosen loopback port and
asked the way Caddy asks. Ownership is the test runner's own uid, and a
foreign owner is simulated by telling the router to expect another uid.
"""

from __future__ import annotations

import contextlib
import http.client
import http.server
import ipaddress
import os
import shutil
import socket
import socketserver
import stat
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

import health_router as hr
import render_demo_edge as rde
import render_router_unit as rru
import render_slot_sudoers as rss

ME = os.getuid()
SLOT = "3"


class _UnixHTTPServer(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


class FakeSidecar:
    """Answers GET /healthz on a unix socket with a settable status, and GET
    /metrics with a settable body (`raw` replaces the whole answer, bytes as sent)."""

    def __init__(self, path: str, status: int = 200, hang: bool = False, metrics: bytes = b"drain_sidecar_drained 0\n"):
        self.status = status
        self.hang = hang
        self.metrics = metrics
        # A drained colour answers /healthz 503 and /metrics 200, so the two are set apart.
        self.metrics_status = 200
        self.raw: bytes | None = None
        self.requests = 0
        self.paths: list[str] = []
        self.release = threading.Event()
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802
                outer.requests += 1
                outer.paths.append(self.path)
                if outer.hang:
                    outer.release.wait(10)
                if self.path == "/metrics":
                    try:
                        if outer.raw is not None:
                            self.wfile.write(outer.raw)
                            return
                        self.send_response(outer.metrics_status)
                        self.send_header("Content-Type", "text/plain; version=0.0.4")
                        self.send_header("Content-Length", str(len(outer.metrics)))
                        self.end_headers()
                        self.wfile.write(outer.metrics)
                    except OSError:
                        pass
                    return
                try:
                    self.send_response(outer.status)
                    self.send_header("Content-Length", "2")
                    self.end_headers()
                    self.wfile.write(b"{}")
                except OSError:
                    pass

            def log_message(self, *args):
                return

        self.server = _UnixHTTPServer(path, Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        self.thread.start()

    def close(self):
        self.release.set()
        self.server.shutdown()
        self.server.server_close()


def make_tree(root: str, slot: str = SLOT, colours=("a", "b")) -> None:
    for sub in (slot, *(f"{slot}/{c}" for c in colours)):
        path = os.path.join(root, sub)
        os.makedirs(path, exist_ok=True)
        os.chmod(path, 0o700)


class _Case(unittest.TestCase):
    def setUp(self):
        self.base = tempfile.mkdtemp(prefix="hr", dir="/tmp")
        os.chmod(self.base, 0o755)
        self.addCleanup(shutil.rmtree, self.base, True)
        self.root = os.path.join(self.base, "demo-router")
        os.mkdir(self.root, 0o755)
        self.sidecars: list[FakeSidecar] = []
        self.addCleanup(self._close_sidecars)

    def _close_sidecars(self):
        for sidecar in self.sidecars:
            sidecar.close()

    def sidecar(self, colour: str, **kwargs) -> FakeSidecar:
        make_tree(self.root)
        car = FakeSidecar(hr.socket_path(self.root, SLOT, colour), **kwargs)
        self.sidecars.append(car)
        return car

    def start_router(self, owner_uid: int = ME) -> int:
        server = hr.make_server(SLOT, root=self.root, owner_uid=owner_uid, port=0)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        thread.start()
        self.addCleanup(lambda: (server.shutdown(), server.server_close()))
        return server.server_address[1]

    def ask(self, port: int, colour: str | None = "a", *, headers=None, path="/healthz") -> int:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        sent = dict(headers or {})
        if colour is not None:
            sent[hr.COLOUR_HEADER] = f"127.0.0.1:{hr.slot_app_port(SLOT, colour)}"
        conn.request("GET", path, headers=sent)
        status = conn.getresponse().status
        conn.close()
        return status


class ColourSelectionTests(_Case):
    def test_each_colour_is_answered_from_its_own_sidecar(self):
        a, b = self.sidecar("a", status=200), self.sidecar("b", status=503)
        port = self.start_router()
        self.assertEqual(self.ask(port, "a"), 200)
        self.assertEqual(self.ask(port, "b"), 503)
        self.assertEqual((a.requests, b.requests), (1, 1))

    def test_both_directions_of_a_swap(self):
        a, b = self.sidecar("a", status=503), self.sidecar("b", status=200)
        port = self.start_router()
        self.assertEqual((self.ask(port, "a"), self.ask(port, "b")), (503, 200))
        a.status, b.status = 200, 503
        self.assertEqual((self.ask(port, "a"), self.ask(port, "b")), (200, 503))

    def test_colour_a_check_never_reaches_colour_bs_socket(self):
        self.sidecar("a", status=503)
        b = self.sidecar("b", status=200)
        port = self.start_router()
        for _ in range(3):
            self.assertEqual(self.ask(port, "a"), 503)
        self.assertEqual(b.requests, 0)

    def test_colour_b_check_never_reaches_colour_as_socket(self):
        a = self.sidecar("a", status=200)
        self.sidecar("b", status=503)
        port = self.start_router()
        self.assertEqual(self.ask(port, "b"), 503)
        self.assertEqual(a.requests, 0)

    def test_header_text_never_becomes_a_path(self):
        a = self.sidecar("a", status=200)
        b = self.sidecar("b", status=200)
        port = self.start_router()
        for value in (
            "127.0.0.1:9306/../b",
            "../b",
            "b",
            "a",
            "127.0.0.1:9306,127.0.0.1:9307",
            "127.0.0.1:9300",
            "localhost:9306",
        ):
            status = self.ask(port, None, headers={hr.COLOUR_HEADER: value})
            self.assertEqual(status, 503, value)
        self.assertEqual((a.requests, b.requests), (0, 0))

    def test_no_header_is_refused(self):
        self.sidecar("a")
        port = self.start_router()
        self.assertEqual(self.ask(port, None), 503)

    def test_two_headers_are_refused(self):
        a = self.sidecar("a")
        port = self.start_router()
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.putrequest("GET", "/healthz")
        conn.putheader(hr.COLOUR_HEADER, "127.0.0.1:9306")
        conn.putheader(hr.COLOUR_HEADER, "127.0.0.1:9307")
        conn.endheaders()
        self.assertEqual(conn.getresponse().status, 503)
        self.assertEqual(a.requests, 0)

    def test_other_paths_are_not_found(self):
        a = self.sidecar("a")
        port = self.start_router()
        for path in ("/", "/ready", "/healthz/", "/metrics/", "/Metrics", "/metrics?x=1", "/healthz?x=1", "/metrics/../healthz"):
            with self.subTest(path=path):
                self.assertEqual(self.ask(port, "a", path=path), 404)
        self.assertEqual(a.requests, 0)

    def test_only_get_is_served(self):
        self.sidecar("a")
        port = self.start_router()
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request("POST", "/healthz", headers={hr.COLOUR_HEADER: "127.0.0.1:9306"})
        self.assertEqual(conn.getresponse().status, 501)


class FailClosedTests(_Case):
    def test_missing_socket_is_503(self):
        make_tree(self.root)
        port = self.start_router()
        self.assertEqual(self.ask(port, "a"), 503)

    def test_missing_tree_is_503(self):
        port = self.start_router()
        self.assertEqual(self.ask(port, "a"), 503)

    def test_stopped_sidecar_leaves_a_stale_socket_that_is_503(self):
        car = self.sidecar("a", status=200)
        port = self.start_router()
        self.assertEqual(self.ask(port, "a"), 200)
        car.server.shutdown()
        car.server.socket.close()
        self.assertTrue(os.path.exists(hr.socket_path(self.root, SLOT, "a")))
        self.assertEqual(self.ask(port, "a"), 503)

    def test_socket_removed_after_start_is_503_on_the_next_check(self):
        self.sidecar("a", status=200)
        port = self.start_router()
        self.assertEqual(self.ask(port, "a"), 200)
        os.unlink(hr.socket_path(self.root, SLOT, "a"))
        self.assertEqual(self.ask(port, "a"), 503)

    def test_hung_sidecar_is_503_within_the_timeout(self):
        self.sidecar("a", hang=True)
        port = self.start_router()
        self.assertEqual(self.ask(port, "a"), 503)

    def test_sidecar_that_is_not_http_is_503(self):
        make_tree(self.root)
        path = hr.socket_path(self.root, SLOT, "a")
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        listener.bind(path)
        listener.listen(4)
        self.addCleanup(listener.close)

        def serve():
            while True:
                try:
                    conn, _ = listener.accept()
                except OSError:
                    return
                conn.sendall(b"nonsense\r\n")
                conn.close()

        threading.Thread(target=serve, daemon=True).start()
        port = self.start_router()
        self.assertEqual(self.ask(port, "a"), 503)

    def test_every_non_200_sidecar_answer_is_503(self):
        car = self.sidecar("a")
        port = self.start_router()
        for status in (204, 301, 404, 500, 503):
            with self.subTest(status=status):
                car.status = status
                self.assertEqual(self.ask(port, "a"), 503)


SCRAPE_A = b"drain_sidecar_drained 0\ndrain_sidecar_ghost_version_info{version=\"6.55.0\"} 1\ndrain_sidecar_version_match 1\n"
SCRAPE_B = b"drain_sidecar_drained 1\n"


def answer(head: str, body: bytes) -> bytes:
    """A raw sidecar answer: a status line, the given header lines, a blank line and the body."""
    return head.encode() + b"\r\n\r\n" + body


class MetricsRelayTests(_Case):
    """`GET /metrics` relays the named colour's own sidecar text, over the same
    verified socket and the same refusals as `/healthz`, and nothing else."""

    def get(self, port: int, colour: str | None = "a", *, path: str = "/metrics", headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        sent = dict(headers or {})
        if colour is not None:
            sent[hr.COLOUR_HEADER] = f"127.0.0.1:{hr.slot_app_port(SLOT, colour)}"
        conn.request("GET", path, headers=sent)
        response = conn.getresponse()
        result = (response.status, response.read(), response.getheader("Content-Type"))
        conn.close()
        return result

    def test_each_colours_own_text_is_relayed_whole(self):
        a, b = self.sidecar("a", metrics=SCRAPE_A), self.sidecar("b", metrics=SCRAPE_B)
        port = self.start_router()
        self.assertEqual(self.get(port, "a"), (200, SCRAPE_A, "text/plain; version=0.0.4"))
        self.assertEqual(self.get(port, "b"), (200, SCRAPE_B, "text/plain; version=0.0.4"))
        self.assertEqual((a.paths, b.paths), (["/metrics"], ["/metrics"]))

    def test_a_drained_colours_text_is_relayed_too(self):
        # The sidecar answers /healthz 503 when drained but /metrics 200: the router relays what it is given.
        self.sidecar("a", status=200, metrics=SCRAPE_A)
        b = self.sidecar("b", status=503, metrics=SCRAPE_B)
        port = self.start_router()
        self.assertEqual(self.get(port, "b")[1], SCRAPE_B)
        self.assertEqual(b.paths, ["/metrics"])

    def test_one_colours_request_never_reaches_the_others_socket(self):
        a, b = self.sidecar("a", metrics=SCRAPE_A), self.sidecar("b", metrics=SCRAPE_B)
        port = self.start_router()
        for _ in range(3):
            self.assertEqual(self.get(port, "a")[1], SCRAPE_A)
        self.assertEqual(b.requests, 0)
        self.assertEqual(a.requests, 3)

    def test_each_path_asks_the_sidecar_for_that_path_only(self):
        a = self.sidecar("a", metrics=SCRAPE_A)
        port = self.start_router()
        self.assertEqual(self.ask(port, "a"), 200)
        self.get(port, "a")
        self.assertEqual(a.paths, ["/healthz", "/metrics"])

    def test_an_unnamed_colour_is_refused_with_no_body_and_no_sidecar_call(self):
        a, b = self.sidecar("a", metrics=SCRAPE_A), self.sidecar("b", metrics=SCRAPE_B)
        port = self.start_router()
        self.assertEqual(self.get(port, None)[:2], (503, b"unhealthy"))
        for value in (
            "127.0.0.1:9306/../b",
            "../b",
            "a",
            "b",
            "127.0.0.1:9306,127.0.0.1:9307",
            "127.0.0.1:9300",
            "localhost:9306",
            "",
        ):
            with self.subTest(value=value):
                self.assertEqual(self.get(port, None, headers={hr.COLOUR_HEADER: value})[:2], (503, b"unhealthy"))
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.putrequest("GET", "/metrics")
        conn.putheader(hr.COLOUR_HEADER, "127.0.0.1:9306")
        conn.putheader(hr.COLOUR_HEADER, "127.0.0.1:9307")
        conn.endheaders()
        self.assertEqual(conn.getresponse().status, 503)
        self.assertEqual((a.requests, b.requests), (0, 0))

    def test_only_the_two_paths_are_served(self):
        a = self.sidecar("a", metrics=SCRAPE_A)
        port = self.start_router()
        for path in ("/", "/metrics/", "/metrics?uri=/ghost", "/METRICS","/metrics%2f", "/debug", "/ghost/api/admin/site/"):
            with self.subTest(path=path):
                self.assertEqual(self.get(port, "a", path=path)[0], 404)
        self.assertEqual(a.requests, 0)

    def test_only_get_is_served(self):
        a = self.sidecar("a", metrics=SCRAPE_A)
        port = self.start_router()
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        conn.request("POST", "/metrics", headers={hr.COLOUR_HEADER: "127.0.0.1:9306"})
        self.assertEqual(conn.getresponse().status, 501)
        self.assertEqual(a.requests, 0)

    def test_a_sidecar_status_other_than_200_is_503_with_no_body(self):
        car = self.sidecar("a", metrics=SCRAPE_A)
        port = self.start_router()
        for status in (204, 301, 404, 500, 503):
            with self.subTest(status=status):
                car.metrics_status = status
                self.assertEqual(self.get(port, "a")[:2], (503, b"unhealthy"))

    def test_a_missing_or_stale_socket_is_503(self):
        make_tree(self.root)
        port = self.start_router()
        self.assertEqual(self.get(port, "a")[0], 503)
        car = self.sidecar("a", metrics=SCRAPE_A)
        self.assertEqual(self.get(port, "a")[0], 200)
        car.server.shutdown()
        car.server.socket.close()
        self.assertEqual(self.get(port, "a")[0], 503)

    def test_the_socket_checks_apply_to_metrics_as_to_healthz(self):
        a = self.sidecar("a", metrics=SCRAPE_A)
        port = self.start_router(owner_uid=ME + 1)
        self.assertEqual(self.get(port, "a")[:2], (503, b"unhealthy"))
        self.assertEqual(a.requests, 0)

    def test_an_answer_that_is_not_one_plain_complete_text_is_503(self):
        car = self.sidecar("a")
        port = self.start_router()
        long_body = b"x" * (hr.MAX_METRICS_BODY_BYTES + 1)
        cases = {
            "chunked": answer("HTTP/1.0 200 OK\r\nTransfer-Encoding: chunked", b"5\r\nhello\r\n0\r\n\r\n"),
            "compressed": answer("HTTP/1.0 200 OK\r\nContent-Encoding: gzip", b"\x1f\x8b"),
            "length too long for the body": answer("HTTP/1.0 200 OK\r\nContent-Length: 50", b"short"),
            "length too short for the body": answer("HTTP/1.0 200 OK\r\nContent-Length: 2", b"longer"),
            "body past the limit": answer("HTTP/1.0 200 OK", long_body),
            "not UTF-8": answer("HTTP/1.0 200 OK", b"\xff\xfe"),
            "no blank line": b"HTTP/1.0 200 OK\r\nX: y",
            "not HTTP": b"nonsense\r\n\r\nbody",
            "head past the limit": answer("HTTP/1.0 200 OK\r\nX: " + "y" * (hr.MAX_METRICS_HEAD_BYTES + 10), b"ok"),
        }
        for name, raw in cases.items():
            with self.subTest(name):
                car.raw = raw
                self.assertEqual(self.get(port, "a")[:2], (503, b"unhealthy"))

    def test_a_body_exactly_at_the_limit_is_relayed(self):
        self.sidecar("a", metrics=b"x" * hr.MAX_METRICS_BODY_BYTES)
        port = self.start_router()
        status, body, _ = self.get(port, "a")
        self.assertEqual((status, len(body)), (200, hr.MAX_METRICS_BODY_BYTES))

    def test_a_hung_sidecar_is_503_within_the_metrics_timeout(self):
        self.sidecar("a", hang=True)
        port = self.start_router()
        with mock.patch.object(hr.sidecar_metrics, "__defaults__", (0.4,)):
            started = time.monotonic()
            self.assertEqual(self.get(port, "a")[0], 503)
        self.assertLess(time.monotonic() - started, 2.0)

    def test_the_metrics_wait_allows_the_sidecars_own_probe_of_ghost(self):
        # The sidecar's probe of Ghost waits up to 2 s before it answers; the router must outlast it.
        self.assertGreater(hr.METRICS_TIMEOUT_SECONDS, 2.0)
        self.assertLess(hr.METRICS_TIMEOUT_SECONDS, 5.0)  # the collector gives up at 5 s


class DeadlineTests(_Case):
    def _drip_listener(self, interval: float) -> str:
        """A peer that sends one byte per `interval` and never a line end."""
        make_tree(self.root)
        path = hr.socket_path(self.root, SLOT, "a")
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        listener.bind(path)
        listener.listen(4)
        self.addCleanup(listener.close)

        def drip(conn):
            with conn:
                try:
                    for _ in range(200):
                        conn.sendall(b"x")
                        time.sleep(interval)
                except OSError:
                    pass

        def serve():
            while True:
                try:
                    conn, _ = listener.accept()
                except OSError:
                    return
                threading.Thread(target=drip, args=(conn,), daemon=True).start()

        threading.Thread(target=serve, daemon=True).start()
        return path

    def test_a_slow_drip_is_cut_off_at_the_total_deadline(self):
        path = self._drip_listener(0.05)
        started = time.monotonic()
        with self.assertRaises(OSError):
            hr.sidecar_status(path, timeout=0.4)
        self.assertLess(time.monotonic() - started, 1.0)

    def test_a_slow_drip_on_metrics_is_cut_off_at_the_total_deadline(self):
        path = self._drip_listener(0.05)
        started = time.monotonic()
        with self.assertRaises(OSError):
            hr.sidecar_metrics(path, timeout=0.4)
        self.assertLess(time.monotonic() - started, 1.0)

    def test_the_deadline_covers_the_whole_exchange_through_the_router(self):
        self._drip_listener(0.05)
        port = self.start_router()
        with mock.patch.object(hr.sidecar_status, "__defaults__", (0.4,)):
            started = time.monotonic()
            self.assertEqual(self.ask(port, "a"), 503)
        self.assertLess(time.monotonic() - started, 1.5)


class ConnectionCapTests(_Case):
    def _router(self, cap: int):
        server = hr.make_server(SLOT, root=self.root, owner_uid=ME, port=0, max_connections=cap)
        threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
        self.addCleanup(lambda: (server.shutdown(), server.server_close()))
        return server, server.server_address[1]

    def _hold(self, port: int, count: int) -> list[socket.socket]:
        held = [socket.create_connection(("127.0.0.1", port), timeout=5) for _ in range(count)]
        for conn in held:
            self.addCleanup(conn.close)
        return held

    def _wait_for(self, server, count: int) -> None:
        deadline = time.monotonic() + 3
        while server.in_flight < count and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertEqual(server.in_flight, count)

    def test_a_connection_past_the_cap_is_refused_with_503(self):
        self.sidecar("a", status=200)
        server, port = self._router(2)
        self._hold(port, 2)
        self._wait_for(server, 2)
        self.assertEqual(self.ask(port, "a"), 503)

    def test_a_freed_slot_is_served_again(self):
        self.sidecar("a", status=200)
        server, port = self._router(2)
        held = self._hold(port, 2)
        self._wait_for(server, 2)
        self.assertEqual(self.ask(port, "a"), 503)
        held[0].close()
        deadline = time.monotonic() + 3
        while server.in_flight > 1 and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertEqual(self.ask(port, "a"), 200)

    def test_the_default_cap_is_bounded(self):
        server, _ = self._router(hr.MAX_CONNECTIONS)
        self.assertEqual(server.max_connections, hr.MAX_CONNECTIONS)
        self.assertLessEqual(hr.MAX_CONNECTIONS, 64)


class SocketDirectoryTests(_Case):
    def test_wrong_slot_directory_mode_is_refused(self):
        self.sidecar("a", status=200)
        port = self.start_router()
        self.assertEqual(self.ask(port, "a"), 200)
        os.chmod(os.path.join(self.root, SLOT), 0o755)
        self.assertEqual(self.ask(port, "a"), 503)

    def test_wrong_colour_directory_mode_is_refused(self):
        self.sidecar("a", status=200)
        port = self.start_router()
        os.chmod(os.path.join(self.root, SLOT, "a"), 0o750)
        self.assertEqual(self.ask(port, "a"), 503)

    def test_every_non_0700_mode_is_refused(self):
        self.sidecar("a")
        for mode in (0o755, 0o750, 0o770, 0o777, 0o701, 0o500, 0o600):
            with self.subTest(mode=oct(mode)):
                os.chmod(os.path.join(self.root, SLOT), mode)
                with self.assertRaises(hr.SocketRefused):
                    hr.verify_socket(self.root, SLOT, "a", ME)
        os.chmod(os.path.join(self.root, SLOT), 0o700)
        hr.verify_socket(self.root, SLOT, "a", ME)

    def test_wrong_owner_is_refused(self):
        self.sidecar("a", status=200)
        port = self.start_router(owner_uid=ME + 1)
        self.assertEqual(self.ask(port, "a"), 503)
        with self.assertRaises(hr.SocketRefused):
            hr.verify_socket(self.root, SLOT, "a", ME + 1)

    def test_correct_owner_is_accepted(self):
        self.sidecar("a", status=200)
        self.assertTrue(hr.verify_socket(self.root, SLOT, "a", ME).endswith("3/a/health.sock"))

    def test_a_symlinked_slot_directory_is_refused(self):
        make_tree(self.root, slot="4")
        real = os.path.join(self.root, "4")
        shutil.rmtree(os.path.join(self.root, SLOT), ignore_errors=True)
        os.symlink(real, os.path.join(self.root, SLOT))
        with self.assertRaises(hr.SocketRefused):
            hr.verify_socket(self.root, SLOT, "a", ME)

    def test_a_regular_file_in_place_of_the_socket_is_refused(self):
        make_tree(self.root)
        Path(hr.socket_path(self.root, SLOT, "a")).write_text("")
        with self.assertRaises(hr.SocketRefused):
            hr.verify_socket(self.root, SLOT, "a", ME)

    def test_a_symlink_in_place_of_the_socket_is_refused(self):
        car = self.sidecar("b", status=200)
        link = hr.socket_path(self.root, SLOT, "a")
        os.symlink(hr.socket_path(self.root, SLOT, "b"), link)
        with self.assertRaises(hr.SocketRefused):
            hr.verify_socket(self.root, SLOT, "a", ME)
        port = self.start_router()
        self.assertEqual(self.ask(port, "a"), 503)
        self.assertEqual(car.requests, 0)

    def test_a_root_others_can_write_is_refused(self):
        self.sidecar("a")
        os.chmod(self.root, 0o777)
        with self.assertRaises(hr.SocketRefused):
            hr.verify_socket(self.root, SLOT, "a", ME)

    def test_a_root_only_the_group_can_write_is_refused(self):
        self.sidecar("a")
        for mode in (0o770, 0o775):
            with self.subTest(mode=oct(mode)):
                os.chmod(self.root, mode)
                with self.assertRaises(hr.SocketRefused):
                    hr.verify_socket(self.root, SLOT, "a", ME)
                port = self.start_router()
                self.assertEqual(self.ask(port, "a"), 503)

    def test_a_root_owned_by_someone_else_is_refused(self):
        self.sidecar("a")
        with self.assertRaises(hr.SocketRefused):
            hr.verify_socket(self.root, SLOT, "a", ME + 1)

    def _owned_by_someone_else(self, victim: str):
        """Makes the router see `victim` (whatever way it reaches it) as owned
        by another uid, keyed on the directory entry's identity."""
        target = os.lstat(victim)
        real_fstat, real_stat = os.fstat, os.stat

        def other(st):
            return os.stat_result((st.st_mode, st.st_ino, st.st_dev, st.st_nlink, ME + 1, st.st_gid, st.st_size, st.st_atime, st.st_mtime, st.st_ctime))  # fmt: skip

        def same(st):
            return (st.st_dev, st.st_ino) == (target.st_dev, target.st_ino)

        def fstat(fd):
            st = real_fstat(fd)
            return other(st) if same(st) else st

        def stat_(path, *args, **kwargs):
            st = real_stat(path, *args, **kwargs)
            return other(st) if same(st) else st

        stack = contextlib.ExitStack()
        stack.enter_context(mock.patch.object(hr.os, "fstat", fstat))
        stack.enter_context(mock.patch.object(hr.os, "stat", stat_))
        return stack

    def test_a_slot_directory_owned_by_someone_else_is_refused(self):
        self.sidecar("a")
        with self._owned_by_someone_else(os.path.join(self.root, SLOT)):
            with self.assertRaises(hr.SocketRefused):
                hr.verify_socket(self.root, SLOT, "a", ME)

    def test_a_colour_directory_owned_by_someone_else_is_refused(self):
        self.sidecar("a")
        with self._owned_by_someone_else(os.path.join(self.root, SLOT, "a")):
            with self.assertRaises(hr.SocketRefused):
                hr.verify_socket(self.root, SLOT, "a", ME)

    def test_a_socket_owned_by_someone_else_is_refused(self):
        self.sidecar("a")
        with self._owned_by_someone_else(hr.socket_path(self.root, SLOT, "a")):
            with self.assertRaises(hr.SocketRefused):
                hr.verify_socket(self.root, SLOT, "a", ME)

    def test_a_root_directory_owned_by_someone_else_is_refused(self):
        self.sidecar("a")
        with self._owned_by_someone_else(self.root):
            with self.assertRaises(hr.SocketRefused):
                hr.verify_socket(self.root, SLOT, "a", ME)

    def test_a_parent_directory_owned_by_someone_else_is_refused(self):
        self.sidecar("a")
        with self._owned_by_someone_else(self.base):
            with self.assertRaises(hr.SocketRefused):
                hr.verify_socket(self.root, SLOT, "a", ME)

    def test_a_parent_directory_others_can_write_is_refused(self):
        self.sidecar("a")
        for mode in (0o775, 0o757, 0o777):
            with self.subTest(mode=oct(mode)):
                os.chmod(self.base, mode)
                with self.assertRaises(hr.SocketRefused):
                    hr.verify_socket(self.root, SLOT, "a", ME)
                port = self.start_router()
                self.assertEqual(self.ask(port, "a"), 503)

    def test_a_symlinked_parent_entry_for_the_root_is_refused(self):
        self.sidecar("a")
        moved = os.path.join(self.base, "moved")
        os.rename(self.root, moved)
        os.symlink(moved, self.root)
        with self.assertRaises(hr.SocketRefused):
            hr.verify_socket(self.root, SLOT, "a", ME)

    def test_the_descriptors_are_closed_after_every_check(self):
        self.sidecar("a")
        before = set(os.listdir("/dev/fd"))
        for _ in range(20):
            hr.verify_socket(self.root, SLOT, "a", ME)
            with self.assertRaises(hr.SocketRefused):
                hr.verify_socket(self.root, SLOT, "a", ME + 1)
        self.assertEqual(set(os.listdir("/dev/fd")), before)

    def test_socket_modes_are_not_assumed(self):
        self.sidecar("a")
        mode = stat.S_IMODE(os.lstat(os.path.join(self.root, SLOT)).st_mode)
        self.assertEqual(mode, 0o700)


@unittest.skipUnless(sys.platform == "linux", "the pinned connect resolves through /proc, which only the demo host's Linux has")
class RaceTests(_Case):
    """The check and the connect see one directory, however the tree is
    changed between them. The change is made from inside the router's own
    call to the sidecar, after every check has passed and before the connect,
    which is the window a path-based connect leaves open."""

    def _swap_during_the_window(self, swap):
        real = hr.sidecar_status

        def racing(path, *args, **kwargs):
            swap()
            return real(path, *args, **kwargs)

        return mock.patch.object(hr, "sidecar_status", racing)

    def test_a_renamed_colour_directory_cannot_redirect_the_connect(self):
        sick = self.sidecar("a", status=503)
        well = self.sidecar("b", status=200)
        a_dir = os.path.join(self.root, SLOT, "a")
        b_dir = os.path.join(self.root, SLOT, "b")

        def swap():
            os.rename(a_dir, a_dir + ".aside")
            os.rename(b_dir, a_dir)

        with self._swap_during_the_window(swap):
            status, reason = hr.decide(self.root, SLOT, ME, [f"127.0.0.1:{hr.slot_app_port(SLOT, 'a')}"])
        self.assertEqual(status, 503, reason)
        self.assertEqual((sick.requests, well.requests), (1, 0))

    def test_a_renamed_root_directory_cannot_redirect_the_connect(self):
        sick = self.sidecar("a", status=503)
        well = self.sidecar("b", status=200)
        elsewhere = self.root + ".aside"

        def swap():
            os.rename(self.root, elsewhere)
            os.makedirs(os.path.join(self.root, SLOT))
            os.rename(os.path.join(elsewhere, SLOT, "b"), os.path.join(self.root, SLOT, "a"))

        with self._swap_during_the_window(swap):
            status, reason = hr.decide(self.root, SLOT, ME, [f"127.0.0.1:{hr.slot_app_port(SLOT, 'a')}"])
        self.assertEqual(status, 503, reason)
        self.assertEqual((sick.requests, well.requests), (1, 0))

    def test_a_replaced_slot_directory_cannot_redirect_the_connect(self):
        sick = self.sidecar("a", status=503)
        well = self.sidecar("b", status=200)
        slot_dir = os.path.join(self.root, SLOT)

        def swap():
            os.rename(slot_dir, slot_dir + ".aside")
            os.mkdir(slot_dir, 0o700)
            os.rename(os.path.join(slot_dir + ".aside", "b"), os.path.join(slot_dir, "a"))

        with self._swap_during_the_window(swap):
            status, reason = hr.decide(self.root, SLOT, ME, [f"127.0.0.1:{hr.slot_app_port(SLOT, 'a')}"])
        self.assertEqual(status, 503, reason)
        self.assertEqual((sick.requests, well.requests), (1, 0))


class ContractTests(unittest.TestCase):
    def test_ports_match_the_edge_generator_for_every_slot(self):
        for slot in rss.SLOT_NAMES:
            self.assertEqual(hr.slot_health_port(slot), rde.slot_health_port(slot))
            for colour in hr.COLOURS:
                self.assertEqual(hr.slot_app_port(slot, colour), rde.slot_app_port(slot, colour))

    def test_header_name_address_and_uri_match_the_edge(self):
        self.assertEqual(hr.COLOUR_HEADER, rde.COLOUR_HEADER)
        self.assertEqual(hr.EDGE_ADDR, rde.DEMO_EDGE_ADDR)
        self.assertEqual(hr.HEALTH_URI, rde.HEALTH_URI)
        self.assertEqual((hr.APP_PORT_BASE, hr.HEALTH_PORT_BASE), (rde.APP_PORT_BASE, rde.HEALTH_PORT_BASE))

    def test_the_metrics_path_and_limit_are_the_collectors(self):
        # The collector asks `/healthz` and `/metrics` and refuses a text past its limit;
        # a router that served another path or a longer text would be asked for neither.
        source = (Path(__file__).resolve().parents[2] / "portal" / "host" / "branchleft-health-collect.py").read_text()
        for name, value in (("HEALTH_PATH", hr.HEALTH_URI), ("METRICS_PATH", hr.METRICS_URI)):
            self.assertIn(f"{name} = '{value}'", source)
        self.assertIn("MAX_SCRAPE_BYTES = 16 * 1024", source)
        self.assertEqual(hr.MAX_METRICS_BODY_BYTES, 16 * 1024)
        self.assertLess(hr.METRICS_TIMEOUT_SECONDS, 5.0)  # the collector's own limit per colour

    def test_slot_and_colour_tables_match_the_wrapper(self):
        self.assertEqual(hr.SLOT_NAMES, rss.SLOT_NAMES)
        self.assertEqual(hr.COLOURS, rss.COLOURS)

    def test_the_header_values_the_edge_sends_are_the_ones_accepted(self):
        for slot in rss.SLOT_NAMES:
            sent = {f"{rde.DEMO_EDGE_ADDR}:{rde.slot_app_port(slot, c)}" for c in ("a", "b")}
            self.assertEqual(set(hr.colour_by_upstream(slot)), sent)

    def test_every_slot_binds_the_edges_health_port_on_loopback(self):
        server = hr.make_server("2", port=0)
        self.addCleanup(server.server_close)
        self.assertEqual(server.server_address[0], "127.0.0.1")
        self.assertEqual(hr.slot_health_port("2"), 10102)

    def test_unknown_slot_is_refused(self):
        with self.assertRaises(ValueError):
            hr.make_server("7", port=0)
        self.assertEqual(hr.main(["--slot", "7"]), 2)

    def test_the_router_never_references_docker(self):
        source = Path(hr.__file__).read_text().lower()
        self.assertNotIn("docker", source)
        self.assertNotIn("subprocess", source)

    def test_the_router_opens_no_port_but_the_slots_health_port(self):
        source = Path(hr.__file__).read_text()
        # One listener per mode: the demo slot's health port, and the tenant's health port.
        self.assertEqual(source.count("RouterServer(("), 2)
        self.assertNotIn(".listen(", source)


class _FakeGhost(http.server.ThreadingHTTPServer):
    """A loopback HTTP server answering every GET with one fixed status."""

    def __init__(self, status: int):
        self.status = status

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(handler_self):  # noqa: N802
                handler_self.send_response(status)
                handler_self.send_header("Content-Length", "0")
                handler_self.end_headers()

            def log_message(handler_self, format, *args):  # noqa: A002
                return

        super().__init__(("127.0.0.1", 0), Handler)


class _RedirectingGhost(http.server.ThreadingHTTPServer):
    """A stand-in Ghost on one address: 200 when the request says it was served over
    HTTPS (X-Forwarded-Proto: https), else 301 to HTTPS, as a Ghost with forced HTTPS does."""

    def __init__(self, host: str, port: int = 0):
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(handler_self):  # noqa: N802
                if handler_self.headers.get("X-Forwarded-Proto") == "https":
                    handler_self.send_response(200)
                else:
                    handler_self.send_response(301)
                    handler_self.send_header("Location", "https://example.invalid/")
                handler_self.send_header("Content-Length", "0")
                handler_self.end_headers()

            def log_message(handler_self, format, *args):  # noqa: A002
                return

        super().__init__((host, port), Handler)


def _private_address(test: unittest.TestCase) -> str:
    """This machine's private IPv4 address, the one the kernel routes outbound traffic from.
    Fails the test, rather than skipping it, when there is none: the test needs a non-loopback address."""
    probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        probe.connect(("10.255.255.255", 1))  # UDP connect sends nothing; it only picks the source address
        address = probe.getsockname()[0]
    except OSError as exc:
        test.fail(f"no outbound IPv4 route, so no private address to test on: {exc}")
    finally:
        probe.close()
    if not ipaddress.IPv4Address(address).is_private:
        test.fail(f"outbound source address {address} is not RFC 1918 private")
    return address


def _ghost_on_free_port(test: unittest.TestCase, host: str) -> tuple[_RedirectingGhost, int]:
    """A redirecting stand-in Ghost on `host`, on a port that leaves room for the health port (+2)."""
    for _ in range(100):
        ghost = _RedirectingGhost(host)
        if ghost.server_address[1] <= hr.MAX_PORT - hr.TENANT_HEALTH_OFFSET:
            break
        ghost.server_close()
    else:
        test.fail("could not bind a stand-in Ghost below the port limit")
    test.addCleanup(ghost.server_close)
    thread = threading.Thread(target=ghost.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
    thread.start()
    test.addCleanup(ghost.shutdown)
    return ghost, ghost.server_address[1]


class TenantHealthTests(unittest.TestCase):
    APP = 40000

    def start(self, probe) -> int:
        server = hr.make_tenant_server(self.APP, self.APP + 2, "127.0.0.1", probe=probe, port=0)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        thread.start()
        self.addCleanup(lambda: (server.shutdown(), server.server_close()))
        return server.server_address[1]

    def ask(self, port: int, upstream: str | None, path: str = "/healthz") -> int:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        headers = {} if upstream is None else {hr.COLOUR_HEADER: upstream}
        conn.request("GET", path, headers=headers)
        status = conn.getresponse().status
        conn.close()
        return status

    def test_health_port_is_the_claims_port_health(self):
        self.assertEqual(hr.tenant_health_port(self.APP), self.APP + 2)
        with self.assertRaises(ValueError):
            hr.make_tenant_server(self.APP, self.APP + 3, "127.0.0.1", probe=lambda p: 200, port=0)
        with self.assertRaises(ValueError):
            hr.make_tenant_server(65534, 65536, "127.0.0.1", probe=lambda p: 200, port=0)

    def test_the_bind_address_must_be_private_and_never_unspecified_or_public(self):
        for refused in ("0.0.0.0", "8.8.8.8", "203.0.113.7", "localhost", "", "10.0.0.256"):
            with self.subTest(bind=refused), self.assertRaises(ValueError):
                hr.make_tenant_server(self.APP, self.APP + 2, refused, probe=lambda p: 200, port=0)
        self.assertEqual(hr.tenant_bind_address("10.20.30.40"), "10.20.30.40")
        self.assertEqual(
            hr.main(["--tenant-app-port", str(self.APP), "--tenant-health-port", str(self.APP + 2), "--tenant-bind", "0.0.0.0"]),
            2,
        )
        self.assertEqual(
            hr.main(["--tenant-app-port", str(self.APP), "--tenant-health-port", str(self.APP + 2), "--tenant-bind", "8.8.8.8"]),
            2,
        )

    def test_the_header_is_the_bind_address_and_the_colour_app_port_as_the_collector_sends_it(self):
        # Follows portal/host/branchleft-health-collect.py: its header is `<its address>:<colour's app port>`.
        asked: list[int] = []

        def probe(p: int) -> int:
            asked.append(p)
            return 200

        bind = "10.20.30.40"
        self.assertEqual(hr.decide_tenant(self.APP, bind, probe, [f"{bind}:{self.APP}"])[0], 200)
        self.assertEqual(hr.decide_tenant(self.APP, bind, probe, [f"{bind}:{self.APP + 1}"])[0], 200)
        self.assertEqual(asked, [self.APP, self.APP + 1])
        # Loopback and the health port are not this bind's header, and get no probe.
        self.assertEqual(hr.decide_tenant(self.APP, bind, probe, [f"127.0.0.1:{self.APP}"])[0], 503)
        self.assertEqual(hr.decide_tenant(self.APP, bind, probe, [f"{bind}:{self.APP + 2}"])[0], 503)
        self.assertEqual(asked, [self.APP, self.APP + 1])

    def test_main_requires_the_bind_address(self):
        with self.assertRaises(SystemExit) as missing_bind:
            hr.main(["--tenant-app-port", str(self.APP), "--tenant-health-port", str(self.APP + 2)])
        self.assertEqual(missing_bind.exception.code, 2)

    def test_each_colour_is_answered_from_its_own_app_port(self):
        asked: list[int] = []

        def probe(port: int) -> int:
            asked.append(port)
            return 200

        port = self.start(probe)
        self.assertEqual(self.ask(port, f"127.0.0.1:{self.APP}"), 200)
        self.assertEqual(self.ask(port, f"127.0.0.1:{self.APP + 1}"), 200)
        self.assertEqual(asked, [self.APP, self.APP + 1])

    def test_a_colour_that_does_not_answer_200_is_503(self):
        port = self.start(lambda p: 503)
        self.assertEqual(self.ask(port, f"127.0.0.1:{self.APP}"), 503)

    def test_an_unreachable_colour_is_503(self):
        def probe(p: int) -> int:
            raise ConnectionRefusedError("refused")

        port = self.start(probe)
        self.assertEqual(self.ask(port, f"127.0.0.1:{self.APP}"), 503)

    def test_a_missing_or_foreign_header_is_503_with_no_probe(self):
        asked: list[int] = []

        def probe(p: int) -> int:
            asked.append(p)
            return 200

        port = self.start(probe)
        self.assertEqual(self.ask(port, None), 503)
        self.assertEqual(self.ask(port, f"127.0.0.1:{self.APP + 2}"), 503)
        self.assertEqual(self.ask(port, f"10.0.0.5:{self.APP}"), 503)
        self.assertEqual(self.ask(port, f"127.0.0.1:{self.APP}, 127.0.0.1:{self.APP + 1}"), 503)
        self.assertEqual(asked, [])

    def test_only_healthz_is_served(self):
        port = self.start(lambda p: 200)
        self.assertEqual(self.ask(port, f"127.0.0.1:{self.APP}", path="/metrics"), 404)
        self.assertEqual(self.ask(port, f"127.0.0.1:{self.APP}", path="/healthz/"), 404)

    def test_probe_ghost_reads_the_status_on_the_given_address(self):
        for status in (200, 503):
            ghost = _FakeGhost(status)
            self.addCleanup(ghost.server_close)
            thread = threading.Thread(target=ghost.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
            thread.start()
            self.addCleanup(ghost.shutdown)
            self.assertEqual(hr.probe_ghost("127.0.0.1", ghost.server_address[1]), status)

    def test_probe_ghost_with_nothing_listening_raises(self):
        unused = socket.socket()
        unused.bind(("127.0.0.1", 0))
        port = unused.getsockname()[1]
        unused.close()
        with self.assertRaises(OSError):
            hr.probe_ghost("127.0.0.1", port)

    def test_probe_ghost_reaches_a_ghost_on_the_private_address_only(self):
        # tenant_entry publishes Ghost on the host's private address, not loopback. A probe of
        # loopback finds nothing there; the probe must ask the bind address and send the
        # X-Forwarded-Proto header that stops Ghost redirecting plain HTTP to HTTPS.
        private = _private_address(self)
        ghost = _RedirectingGhost(private)
        self.addCleanup(ghost.server_close)
        thread = threading.Thread(target=ghost.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        thread.start()
        self.addCleanup(ghost.shutdown)
        self.assertEqual(hr.probe_ghost(private, ghost.server_address[1]), 200)
        with self.assertRaises(OSError):
            hr.probe_ghost("127.0.0.1", ghost.server_address[1])

    def test_tenant_router_answers_200_for_a_healthy_tenant_on_the_private_address(self):
        # The router's own default probe, end to end: a tenant on its private address and a
        # router that answers for it. Reverting the probe to loopback or dropping the header turns this red.
        private = _private_address(self)
        ghost, app_port = _ghost_on_free_port(self, private)
        server = hr.make_tenant_server(app_port, app_port + 2, private, port=0)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        thread.start()
        self.addCleanup(lambda: (server.shutdown(), server.server_close()))
        conn = http.client.HTTPConnection(private, server.server_address[1], timeout=5)
        conn.request("GET", "/healthz", headers={hr.COLOUR_HEADER: f"{private}:{app_port}"})
        self.assertEqual(conn.getresponse().status, 200)
        conn.close()

    def test_main_refuses_mixed_or_partial_tenant_arguments(self):
        with self.assertRaises(SystemExit) as slot_and_tenant:
            hr.main(["--slot", "3", "--tenant-app-port", "40000", "--tenant-health-port", "40002"])
        self.assertEqual(slot_and_tenant.exception.code, 2)
        with self.assertRaises(SystemExit) as partial:
            hr.main(["--tenant-app-port", "40000"])
        self.assertEqual(partial.exception.code, 2)
        self.assertEqual(
            hr.main(["--tenant-app-port", "40000", "--tenant-health-port", "40003", "--tenant-bind", "10.0.0.5"]), 2
        )


class UnitTests(unittest.TestCase):
    def setUp(self):
        self.unit = rru.render()

    def test_it_is_a_template_over_the_slot(self):
        self.assertEqual(rru.UNIT_NAME, "branchleft-health-router@.service")
        self.assertIn("--slot %i", self.unit)

    def test_it_runs_as_the_router_account_with_no_extra_groups(self):
        self.assertIn(f"User={hr.ROUTER_USER}\n", self.unit)
        self.assertNotIn("SupplementaryGroups", self.unit)
        self.assertNotIn("User=root", self.unit)

    def test_it_is_not_tied_to_either_colours_lifecycle(self):
        for directive in ("Requires", "Wants", "BindsTo", "PartOf", "Requisite", "Upholds", "After", "Before", "Conflicts", "PropagatesStopTo"):
            self.assertNotRegex(self.unit, rf"(?m)^{directive}=")
        self.assertNotIn("branchleft-compose", self.unit)
        self.assertNotIn("docker.service", self.unit)

    def test_it_restarts_whatever_happens_and_is_enabled_at_boot(self):
        self.assertIn("Restart=always", self.unit)
        self.assertIn("WantedBy=multi-user.target", self.unit)

    def test_it_cannot_see_the_docker_socket_or_leave_loopback(self):
        self.assertIn("-/var/run/docker.sock", self.unit)
        self.assertIn("IPAddressAllow=localhost", self.unit)
        self.assertIn("IPAddressDeny=any", self.unit)
        self.assertIn("RestrictAddressFamilies=AF_INET AF_UNIX", self.unit)

    def test_it_is_hardened(self):
        for line in ("NoNewPrivileges=yes", "ProtectSystem=strict", "CapabilityBoundingSet=\n", "PrivateTmp=yes"):
            self.assertIn(line, self.unit)

    def test_the_script_path_is_the_one_documented(self):
        self.assertIn(f"ExecStart=/usr/bin/python3 {rru.ROUTER_SCRIPT} --slot %i", self.unit)

    def test_install_writes_one_file_with_the_unit_mode(self):
        with tempfile.TemporaryDirectory() as tmp:
            if os.geteuid() != 0:
                self.skipTest("install chowns to root")
            path = rru.install(tmp)
            self.assertEqual(Path(path).read_text(), self.unit)
            self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), rru.UNIT_MODE)


if __name__ == "__main__":
    unittest.main()

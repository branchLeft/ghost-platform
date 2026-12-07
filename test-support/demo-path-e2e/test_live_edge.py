"""LiveEdge walks the same stages as the container edge, against a local stub HTTP server.

The stub answers over real HTTP with the in-memory gate of test_support.FakeEdge,
so the stage code, the wire and the cookie all run as they do against a public
name. A wrong base URL is a server that is not the demo: the first stage goes red.
"""

from __future__ import annotations

import threading
import unittest
from collections.abc import Callable, Mapping
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qsl

from demo_path_e2e.edge import LiveEdge, LiveRecycleError, Reply
from demo_path_e2e.report import Outcome
from demo_path_e2e.runner import run_stages
from demo_path_e2e.stages import STAGES
from test_support import FakeEdge

Answer = Callable[[str, str, str, Mapping[str, str] | None], Reply]


def _handler_for(answer: Answer) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        def _serve(self) -> None:
            length = int(self.headers.get("Content-Length", "0") or 0)
            raw = self.rfile.read(length).decode() if length else ""
            form: Mapping[str, str] | None = dict(parse_qsl(raw)) if raw else None
            reply = answer(self.command, self.path, self.headers.get("Cookie", ""), form)
            self.send_response(reply.status)
            for name, values in reply.headers.items():
                for value in values:
                    self.send_header(name, value)
            body = reply.body.encode()
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        do_GET = _serve
        do_POST = _serve

        def log_message(self, format: str, *args: object) -> None:  # noqa: A002 - the base class's name
            return

    return Handler


class _Stub:
    def __init__(self, answer: Answer) -> None:
        self._server = ThreadingHTTPServer(("127.0.0.1", 0), _handler_for(answer))
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    def __enter__(self) -> str:
        self._thread.start()
        host, port = self._server.server_address[:2]
        return f"http://{str(host)}:{int(port)}"

    def __exit__(self, *_: object) -> None:
        self._server.shutdown()
        self._server.server_close()


def _gate_over(fake: FakeEdge) -> Answer:
    def answer(method: str, path: str, cookie: str, form: Mapping[str, str] | None) -> Reply:
        return fake.request(method, path, cookie=cookie, form=form)

    return answer


def _not_the_demo(method: str, path: str, cookie: str, form: Mapping[str, str] | None) -> Reply:
    return Reply(404, {"content-type": ("text/plain",)}, "not found")


BUILT = tuple(stage for stage in STAGES if stage.run is not None)
# A visitor drives these. Arrival needs the broker to mint and mail its link and
# to prove the mail path, and recycle needs the broker's slot; a live run has
# neither, so it stops at arrival (red there, by LiveRecycleError).
VISITOR = tuple(stage for stage in BUILT if stage.stage_id in ("landing", "gated-read"))


class LiveEdgeTests(unittest.TestCase):
    def test_the_right_base_url_walks_the_visitor_stages_green(self) -> None:
        fake = FakeEdge()
        with _Stub(_gate_over(fake)) as base:
            report = run_stages(VISITOR, LiveEdge(base, fake.passphrase, fake.lease))
        self.assertTrue(report.green, report.to_markdown())
        self.assertEqual([Outcome.PASSED, Outcome.PASSED], [r.outcome for r in report.results])

    def test_a_live_run_is_red_at_arrival_because_the_broker_owns_the_link(self) -> None:
        fake = FakeEdge()
        with _Stub(_gate_over(fake)) as base:
            report = run_stages(BUILT, LiveEdge(base, fake.passphrase, fake.lease))
        self.assertEqual(("arrival",), report.failed)
        self.assertIn("LiveRecycleError", report.results[1].detail)
        self.assertEqual(Outcome.NOT_RUN, report.results[-1].outcome)

    def test_a_wrong_base_url_is_red_at_the_first_stage_and_the_rest_do_not_run(self) -> None:
        fake = FakeEdge()
        with _Stub(_not_the_demo) as base:
            report = run_stages(BUILT, LiveEdge(base, fake.passphrase, fake.lease))
        self.assertEqual(("landing",), report.failed)
        self.assertEqual(Outcome.FAILED, report.results[0].outcome)
        self.assertEqual(Outcome.NOT_RUN, report.results[1].outcome)
        self.assertFalse(report.green)

    def test_a_wrong_passphrase_is_red_at_gated_read_not_at_the_landing(self) -> None:
        fake = FakeEdge()
        with _Stub(_gate_over(fake)) as base:
            report = run_stages(VISITOR, LiveEdge(base, "not-the-passphrase", fake.lease))
        self.assertEqual(("gated-read",), report.failed)
        self.assertEqual(Outcome.PASSED, report.results[0].outcome)

    def test_recycle_and_the_slot_are_not_driven_live(self) -> None:
        edge = LiveEdge("http://127.0.0.1:9", "p", "l")
        with self.assertRaises(LiveRecycleError):
            edge.recycle()
        with self.assertRaises(LiveRecycleError):
            edge.slot_residue()
        with self.assertRaises(LiveRecycleError):
            edge.queued_mail("l")

    def test_the_base_url_is_an_origin_only(self) -> None:
        for bad in ("ftp://host", "host-without-scheme", "https://", "https://h/path", "https://h?q=1"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                LiveEdge(bad)


if __name__ == "__main__":
    unittest.main()

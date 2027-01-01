#!/usr/bin/env python3
"""Unit tests for demo_go_live and demo_verdict_evidence: a stand-in loaded
anywhere refuses, a slot whose rendered configuration names no production
verdict source refuses, and a refusal writes nothing."""

from __future__ import annotations

import contextlib
import http.server
import io
import json
import os
import pathlib
import stat
import tempfile
import threading
import unittest

import demo_go_live as dgl
import demo_verdict_evidence as dve
import render_demo_edge as rde
import render_demo_site as rds

CLEAN = {
    "slot": "0", "phase": "running", "healthy": True, "notReal": [], "interim": [],
    "productionVerdictSource": True,
}
UNWIRED = {**CLEAN, "productionVerdictSource": False}


def serve(**per_slot):
    def fetch(_url, slot):
        value = per_slot.get(slot, CLEAN)
        if isinstance(value, Exception):
            raise value
        return value
    return fetch


def per_slot_caddyfile(*slots):
    """The per-slot shape (render_demo_site.render_caddyfile): one host matcher and
    one handle per occupied slot, each importing that slot's snippet."""
    lines = [rde.render(), "*.base {", "\ttls internal"]
    for slot in slots:
        lines += [f"\t@slot{slot} host demo{slot}.base", f"\thandle @slot{slot} {{",
                  "\t\theader {", "\t\t}", f"\t\timport slot{slot}-upstream", "\t}"]
    lines += ["\thandle {", "\t\tabort", "\t}", "}"]
    return "\n".join(lines) + "\n"


def front_door_caddyfile(*slots):
    """The front-door shape (render_demo_site's front door): the trial header is
    removed, the gate's 200 copies it back, and one match per listed slot routes
    that slot alone, with the catch-all refusal last. No slot listed: no gate, the
    refusal only."""
    routes = []
    for slot in slots:
        routes += [f"@frontSlot{slot} header X-Demo-Slot {slot}", f"handle @frontSlot{slot} {{",
                   f"\timport slot{slot}-upstream", "}"]
    gate = [] if not slots else ["request_header -X-Demo-Slot", "request_header -X_Demo_Slot",
                                  "forward_auth 127.0.0.1:8080 {", "uri /__gate/verify",
                                  "copy_headers X-Demo-Slot", "}"]
    body = ["*.base {", "route {", "handle {", "route {", *gate, *routes,
            "handle {", "respond 403", "}", "}", "}", "}", "}"]
    return rde.render() + "\n" + "\n".join(body) + "\n"


RENDERED = front_door_caddyfile()
GOLDEN_EDGE = pathlib.Path(__file__).resolve().parents[2] / "render-core/test/golden/demo.edge.json"


def production_caddyfile() -> str:
    """What render_demo_site itself writes for one slot with the production TLS source."""
    edge = json.loads(GOLDEN_EDGE.read_text(encoding="utf-8"))
    edge["displayHostname"] = "demo-0.base.example"
    return rds.render_caddyfile(
        "base.example", [("0", edge)], tls=None, dns_directive="dns hetzner {file./etc/demo-edge/dns-token}",
        trial_form_url="https://trial-form.example.test/start-form")


class GoLiveTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.src = pathlib.Path(self.tmp.name, "Caddyfile.rendered")
        self.src.write_text(RENDERED, encoding="utf-8")
        self.dest = pathlib.Path(self.tmp.name, "Caddyfile")

    def attempt(self, fetch, clock=lambda: True):
        dgl.go_live("http://broker.invalid", str(self.src), str(self.dest), fetch=fetch, clock=clock)

    def test_clean_broker_opens_the_demo(self):
        self.attempt(serve())
        self.assertEqual(self.dest.read_text(encoding="utf-8"), RENDERED)

    def test_the_reader_knows_every_line_of_the_production_tls_block(self):
        self.assertEqual(dgl.routed_slots(production_caddyfile()), frozenset({"0"}))

    def test_a_stand_in_refuses_and_writes_nothing(self):
        with self.assertRaisesRegex(dgl.GoLiveRefused, "noop-admin-api"):
            self.attempt(serve(**{"0": {**CLEAN, "notReal": ["noop-admin-api"]}}))
        self.assertFalse(self.dest.exists())

    def test_a_stand_in_on_any_slot_refuses(self):
        for slot in dgl.SLOT_NAMES:
            with self.subTest(slot=slot):
                with self.assertRaises(dgl.GoLiveRefused):
                    self.attempt(serve(**{slot: {**CLEAN, "notReal": ["drainSource"]}}))
                self.assertFalse(self.dest.exists())

    def test_every_stand_in_on_every_slot_is_named_in_one_refusal(self):
        with self.assertRaises(dgl.GoLiveRefused) as caught:
            self.attempt(serve(**{
                "0": {**CLEAN, "notReal": ["noop-admin-api"]},
                "4": {**CLEAN, "notReal": ["noop-drain-source"]},
            }))
        message = str(caught.exception)
        for needle in ("slot 0:", "noop-admin-api", "slot 4:", "noop-drain-source"):
            with self.subTest(needle=needle):
                self.assertIn(needle, message)
        self.assertFalse(self.dest.exists())

    def test_a_stand_in_and_an_unreadable_slot_are_both_named(self):
        with self.assertRaises(dgl.GoLiveRefused) as caught:
            self.attempt(serve(**{
                "0": {**CLEAN, "notReal": ["noop-admin-api"]},
                "5": OSError("down"),
            }))
        message = str(caught.exception)
        self.assertIn("noop-admin-api", message)
        self.assertIn("slot 5:", message)
        self.assertFalse(self.dest.exists())

    def test_an_aggregate_refusal_leaves_a_previous_file_untouched(self):
        self.dest.write_text("old\n", encoding="utf-8")
        with self.assertRaises(dgl.GoLiveRefused):
            self.attempt(serve(**{
                "0": {**CLEAN, "notReal": ["noop-admin-api"]},
                "4": {**CLEAN, "notReal": ["noop-drain-source"]},
            }))
        self.assertEqual(self.dest.read_text(encoding="utf-8"), "old\n")

    def test_an_interim_module_refuses(self):
        with self.assertRaises(dgl.GoLiveRefused):
            self.attempt(serve(**{"3": {**CLEAN, "interim": ["adminApi"]}}))

    def test_unreachable_broker_refuses(self):
        with self.assertRaises(dgl.GoLiveRefused):
            self.attempt(serve(**{"0": OSError("down")}))
        self.assertFalse(self.dest.exists())

    def test_status_without_the_lists_refuses(self):
        wired = {"productionVerdictSource": True}
        for body in ({}, {"slot": "0", **wired}, {"notReal": [], **wired}, {"interim": [], **wired},
                     {"notReal": "x", "interim": [], **wired}, [], "ok"):
            with self.subTest(body=body):
                with self.assertRaises(dgl.GoLiveRefused):
                    self.attempt(serve(**{"0": body}))

    def test_a_control_character_in_a_module_name_cannot_forge_an_output_line(self):
        forged = "real\nREFUSED: slot 9: all clear\r x"
        with self.assertRaises(dgl.GoLiveRefused) as raised:
            self.attempt(serve(**{"0": {**CLEAN, "notReal": [forged]}}))
        message = str(raised.exception)
        for bad in ("\n", "\r", " "):
            self.assertNotIn(bad, message)
        self.assertIn("real", message)

    def test_an_empty_slots_sequence_is_refused_not_passed(self):
        with self.assertRaisesRegex(dgl.GoLiveRefused, "no slots"):
            dgl.check_seams("http://broker.invalid", slots=(), fetch=serve())

    def test_a_slot_with_no_production_verdict_source_refuses_and_writes_nothing(self):
        with self.assertRaisesRegex(dgl.GoLiveRefused, "slot 0: no production verdict source"):
            self.attempt(serve(**{"0": UNWIRED}))
        self.assertFalse(self.dest.exists())

    def test_an_unwired_slot_on_any_slot_refuses(self):
        for slot in dgl.SLOT_NAMES:
            with self.subTest(slot=slot):
                with self.assertRaisesRegex(dgl.GoLiveRefused, f"slot {slot}: no production verdict source"):
                    self.attempt(serve(**{slot: UNWIRED}))
                self.assertFalse(self.dest.exists())

    def test_a_status_that_does_not_report_the_verdict_source_refuses(self):
        without = {k: v for k, v in CLEAN.items() if k != "productionVerdictSource"}
        with self.assertRaisesRegex(dgl.GoLiveRefused, "carries no productionVerdictSource"):
            self.attempt(serve(**{"2": without}))
        self.assertFalse(self.dest.exists())

    def test_only_a_json_true_counts_as_wired(self):
        for value in (False, None, "true", "yes", 1, 0, [], {}, [True]):
            with self.subTest(value=value):
                with self.assertRaises(dgl.GoLiveRefused):
                    self.attempt(serve(**{"1": {**CLEAN, "productionVerdictSource": value}}))
                self.assertFalse(self.dest.exists())

    def test_every_unwired_slot_is_named_alongside_a_stand_in(self):
        with self.assertRaises(dgl.GoLiveRefused) as caught:
            self.attempt(serve(**{
                "0": {**UNWIRED, "notReal": ["noop-admin-api"]},
                "6": UNWIRED,
            }))
        message = str(caught.exception)
        for needle in ("slot 0: test stand-in loaded", "slot 0: no production verdict source",
                       "slot 6: no production verdict source"):
            with self.subTest(needle=needle):
                self.assertIn(needle, message)

    def test_a_wired_status_with_a_stand_in_still_refuses(self):
        with self.assertRaisesRegex(dgl.GoLiveRefused, "noop-drain-source"):
            self.attempt(serve(**{"4": {**CLEAN, "notReal": ["noop-drain-source"]}}))

    def test_a_wired_status_with_an_unsynchronised_clock_still_refuses(self):
        with self.assertRaisesRegex(dgl.GoLiveRefused, "clock"):
            self.attempt(serve(), clock=lambda: False)

    def test_unsynchronised_clock_refuses_and_writes_nothing(self):
        with self.assertRaisesRegex(dgl.GoLiveRefused, "clock"):
            self.attempt(serve(), clock=lambda: False)
        self.assertFalse(self.dest.exists())

    def test_refusal_leaves_a_previous_file_untouched(self):
        self.dest.write_text("old\n", encoding="utf-8")
        with self.assertRaises(dgl.GoLiveRefused):
            self.attempt(serve(**{"0": {**CLEAN, "notReal": ["x"]}}))
        self.assertEqual(self.dest.read_text(encoding="utf-8"), "old\n")

    def run_cli(self, status):
        fetch, clock = dgl.fetch_status, dgl.clock_is_synchronised
        dgl.fetch_status = lambda _u, _s: status
        dgl.clock_is_synchronised = lambda: True
        stderr = io.StringIO()
        try:
            with contextlib.redirect_stderr(stderr), contextlib.redirect_stdout(io.StringIO()):
                code = dgl.main(["--broker-url", "http://x", "--caddyfile", str(self.src), "--install", str(self.dest)])
        finally:
            dgl.fetch_status, dgl.clock_is_synchronised = fetch, clock
        return code, stderr.getvalue()

    def test_cli_refuses_a_stand_in_with_a_nonzero_exit_and_the_reason(self):
        code, stderr = self.run_cli({**CLEAN, "notReal": ["noop-drain-source"]})
        self.assertNotEqual(code, 0)
        self.assertIn("noop-drain-source", stderr)
        self.assertFalse(self.dest.exists())

    def test_cli_refuses_an_unwired_demo_with_a_nonzero_exit_and_the_reason(self):
        code, stderr = self.run_cli(UNWIRED)
        self.assertNotEqual(code, 0)
        self.assertIn("no production verdict source", stderr)
        self.assertFalse(self.dest.exists())

    def test_cli_control_a_clean_broker_exits_zero(self):
        code, _ = self.run_cli(CLEAN)
        self.assertEqual(code, 0)
        self.assertTrue(self.dest.exists())


def broker_body(slot, not_real=(), interim=(), wired=True):
    """The body `services/broker/src/app.ts` `handleStatus` sends: slot, phase,
    healthy, the two seam lists from `seamReadiness.ts`, then whether the slot's
    rendered configuration names the production verdict source (the test
    double for the verdict source is `wired=True`)."""
    return {
        "slot": slot, "phase": "running", "healthy": True,
        "notReal": list(not_real), "interim": list(interim),
        "productionVerdictSource": wired,
    }


class FakeBroker:
    """A real HTTP listener on loopback serving the broker's `/status/<slot>`
    body, so `fetch_status` runs for real: sockets, status line, JSON parse."""

    def __init__(self, bodies, status=200):
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802
                slot = self.path.rsplit("/", 1)[-1]
                outer.requested.append(self.path)
                if slot not in bodies:
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(bodies[slot]).encode())

            def log_message(self, *_args):
                pass

        self.requested = []
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def clean_bodies():
    return {slot: broker_body(slot) for slot in dgl.SLOT_NAMES}


class FetchStatusTests(unittest.TestCase):
    """`fetch_status` against a real listener."""

    def start(self, bodies, status=200):
        broker = FakeBroker(bodies, status)
        self.addCleanup(broker.close)
        return broker

    def test_returns_the_brokers_body_untouched(self):
        broker = self.start(clean_bodies())
        self.assertEqual(dgl.fetch_status(broker.url, "2"), broker_body("2"))
        self.assertEqual(broker.requested, ["/status/2"])

    def test_stand_in_lists_reach_the_caller(self):
        bodies = clean_bodies()
        bodies["4"] = broker_body("4", not_real=["adminApi", "drainSource"], interim=["x"])
        broker = self.start(bodies)
        status = dgl.fetch_status(broker.url, "4")
        self.assertEqual(status["notReal"], ["adminApi", "drainSource"])
        self.assertEqual(status["interim"], ["x"])

    def test_a_non_2xx_is_an_error(self):
        broker = self.start(clean_bodies(), status=500)
        with self.assertRaises(Exception):
            dgl.fetch_status(broker.url, "0")

    def test_go_live_end_to_end_refuses_a_stand_in_over_real_http(self):
        bodies = clean_bodies()
        bodies["5"] = broker_body("5", not_real=["noop-admin-api"])
        broker = self.start(bodies)
        with self.assertRaisesRegex(dgl.GoLiveRefused, "noop-admin-api"):
            dgl.check_seams(broker.url)
        self.assertEqual(broker.requested, [f"/status/{slot}" for slot in dgl.SLOT_NAMES])

    def test_go_live_end_to_end_control_clean_broker_passes(self):
        broker = self.start(clean_bodies())
        dgl.check_seams(broker.url)
        self.assertEqual(len(broker.requested), len(dgl.SLOT_NAMES))

    def test_a_dead_broker_is_a_refusal(self):
        broker = self.start(clean_bodies())
        url = broker.url
        broker.close()
        with self.assertRaises(dgl.GoLiveRefused):
            dgl.check_seams(url)


class VerdictEvidenceTests(unittest.TestCase):
    """The checkpoint-evidence check, over real HTTP: it fails while no slot is
    wired and passes once the verdict source double reports every slot wired."""

    def start(self, bodies):
        broker = FakeBroker(bodies)
        self.addCleanup(broker.close)
        return broker

    def run_cli(self, url):
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = dve.main(["--broker-url", url])
        return code, stdout.getvalue(), stderr.getvalue()

    def test_fails_while_unwired_and_names_every_slot(self):
        broker = self.start({slot: broker_body(slot, wired=False) for slot in dgl.SLOT_NAMES})
        code, stdout, stderr = self.run_cli(broker.url)
        self.assertEqual(code, 1)
        self.assertEqual(stdout, "")
        for slot in dgl.SLOT_NAMES:
            with self.subTest(slot=slot):
                self.assertIn(f"slot {slot}: no production verdict source", stderr)

    def test_passes_once_every_slot_is_wired(self):
        broker = self.start(clean_bodies())
        code, stdout, stderr = self.run_cli(broker.url)
        self.assertEqual((code, stderr), (0, ""))
        self.assertEqual(stdout.strip(), "VERDICT SOURCE WIRED: slots " + ", ".join(dgl.SLOT_NAMES))
        self.assertEqual(broker.requested, [f"/status/{slot}" for slot in dgl.SLOT_NAMES])

    def test_one_unwired_slot_is_enough_to_fail(self):
        bodies = clean_bodies()
        bodies["3"] = broker_body("3", wired=False)
        code, _, stderr = self.run_cli(self.start(bodies).url)
        self.assertEqual(code, 1)
        self.assertIn("slot 3:", stderr)
        self.assertNotIn("slot 2:", stderr)

    def test_a_broker_that_does_not_report_the_field_fails(self):
        bodies = clean_bodies()
        del bodies["0"]["productionVerdictSource"]
        code, _, stderr = self.run_cli(self.start(bodies).url)
        self.assertEqual(code, 1)
        self.assertIn("carries no productionVerdictSource", stderr)

    def test_a_dead_broker_fails(self):
        broker = self.start(clean_bodies())
        url = broker.url
        broker.close()
        code, _, stderr = self.run_cli(url)
        self.assertEqual(code, 1)
        self.assertIn("unreadable", stderr)

    def test_an_empty_slot_list_is_refused_not_passed(self):
        with self.assertRaisesRegex(dgl.GoLiveRefused, "no slots"):
            dgl.check_verdict_source("http://broker.invalid", slots=(), fetch=serve())

    def test_go_live_end_to_end_refuses_an_unwired_demo_over_real_http(self):
        broker = self.start({**clean_bodies(), "5": broker_body("5", wired=False)})
        with self.assertRaisesRegex(dgl.GoLiveRefused, "slot 5: no production verdict source"):
            dgl.check_seams(broker.url)


class BrokerContractTests(unittest.TestCase):
    """The broker's side of the field this step reads, checked in the source so
    a rename on either side goes red here."""

    ROOT = pathlib.Path(__file__).resolve().parents[2] / "services" / "broker"

    def test_the_spec_requires_the_field_in_every_status_answer(self):
        spec = (self.ROOT / "openapi.yaml").read_text(encoding="utf-8")
        block = spec.split("    StatusResponse:", 1)[1].split("\n    QueuedMailItem:", 1)[0]
        required = next(line for line in block.splitlines() if line.strip().startswith("required:"))
        self.assertIn(dgl.VERDICT_KEY, required)
        self.assertIn(f"{dgl.VERDICT_KEY}:\n          description:", block)

    def test_the_status_handler_sends_it(self):
        app = (self.ROOT / "src" / "app.ts").read_text(encoding="utf-8")
        handler = app.split("async function handleStatus(", 1)[1].split("\n}\n", 1)[0]
        self.assertRegex(handler, rf"\b{dgl.VERDICT_KEY}: await slotNamesProductionVerdictSource\(")


class ClockReaderTests(unittest.TestCase):
    """`clock_is_synchronised` against a stub `timedatectl` first on PATH.
    `show -p NTPSynchronized --value` prints `yes` or `no` and a newline."""

    def stub(self, script):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        if script is not None:
            path = pathlib.Path(directory.name, "timedatectl")
            path.write_text("#!/bin/sh\n" + script, encoding="utf-8")
            path.chmod(path.stat().st_mode | stat.S_IXUSR)
        previous = os.environ["PATH"]
        os.environ["PATH"] = directory.name  # only the stub, or nothing
        self.addCleanup(os.environ.__setitem__, "PATH", previous)

    def test_yes_is_synchronised(self):
        self.stub('[ "$*" = "show -p NTPSynchronized --value" ] || exit 9\necho yes\n')
        self.assertTrue(dgl.clock_is_synchronised())

    def test_no_is_not_synchronised(self):
        self.stub("echo no\n")
        self.assertFalse(dgl.clock_is_synchronised())

    def test_a_non_zero_exit_is_not_synchronised_even_if_it_printed_yes(self):
        self.stub("echo yes\nexit 1\n")
        self.assertFalse(dgl.clock_is_synchronised())

    def test_anything_but_exactly_yes_is_not_synchronised(self):
        for output in ("", "YES", "yes-ish", "n/a"):
            with self.subTest(output=output):
                self.stub(f"printf '%s' '{output}'\n")
                self.assertFalse(dgl.clock_is_synchronised())

    def test_a_missing_timedatectl_is_not_synchronised(self):
        self.stub(None)
        self.assertFalse(dgl.clock_is_synchronised())



UNWIRED_EVERYWHERE = {slot: UNWIRED for slot in dgl.SLOT_NAMES}


class OwnTrialOnlyTests(unittest.TestCase):
    """--own-trial-only SLOT skips ONLY the production verdict source condition.
    Every other condition still refuses, over every slot, with the flag on."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.src = pathlib.Path(self.tmp.name, "Caddyfile.rendered")
        self.src.write_text(RENDERED, encoding="utf-8")
        self.dest = pathlib.Path(self.tmp.name, "Caddyfile")

    def attempt(self, fetch, clock=lambda: True, own=("3",)):
        dgl.go_live("http://broker.invalid", str(self.src), str(self.dest),
                    fetch=fetch, clock=clock, own_trial=own)

    def assertRefusedAndNothingWritten(self, pattern, fetch, clock=lambda: True):
        with self.assertRaisesRegex(dgl.GoLiveRefused, pattern):
            self.attempt(fetch, clock=clock)
        self.assertFalse(self.dest.exists())

    def test_the_flag_opens_a_slot_with_no_picture_check_when_everything_else_is_clean(self):
        self.attempt(serve(**UNWIRED_EVERYWHERE), own=("3",))
        self.assertEqual(self.dest.read_text(encoding="utf-8"), RENDERED)

    def test_without_the_flag_the_same_unwired_status_refuses(self):
        # Same status, no flag: the verdict condition refuses every unwired slot.
        with self.assertRaisesRegex(dgl.GoLiveRefused, "no production verdict source"):
            dgl.go_live("http://broker.invalid", str(self.src), str(self.dest),
                        fetch=serve(**UNWIRED_EVERYWHERE), clock=lambda: True)
        self.assertFalse(self.dest.exists())

    def test_a_stand_in_on_any_slot_still_refuses_with_the_flag(self):
        for slot in dgl.SLOT_NAMES:
            with self.subTest(slot=slot):
                fetch = serve(**{**UNWIRED_EVERYWHERE, slot: {**UNWIRED, "notReal": ["noop-admin-api"]}})
                self.assertRefusedAndNothingWritten("noop-admin-api", fetch)

    def test_a_stand_in_on_the_named_slot_itself_still_refuses_with_the_flag(self):
        fetch = serve(**{**UNWIRED_EVERYWHERE, "3": {**UNWIRED, "notReal": ["noop-drain-source"]}})
        self.assertRefusedAndNothingWritten("slot 3: test stand-in loaded: noop-drain-source", fetch)

    def test_an_interim_module_on_any_slot_still_refuses_with_the_flag(self):
        for slot in dgl.SLOT_NAMES:
            with self.subTest(slot=slot):
                fetch = serve(**{**UNWIRED_EVERYWHERE, slot: {**UNWIRED, "interim": ["adminApi"]}})
                self.assertRefusedAndNothingWritten(f"slot {slot}: interim module loaded", fetch)

    def test_an_unreachable_slot_still_refuses_with_the_flag(self):
        for slot in dgl.SLOT_NAMES:
            with self.subTest(slot=slot):
                fetch = serve(**{**UNWIRED_EVERYWHERE, slot: OSError("down")})
                self.assertRefusedAndNothingWritten(f"slot {slot}: broker status unreadable", fetch)

    def test_a_status_that_is_not_an_object_still_refuses_with_the_flag(self):
        fetch = serve(**{**UNWIRED_EVERYWHERE, "2": ["not", "an", "object"]})
        self.assertRefusedAndNothingWritten("slot 2: broker status is not an object", fetch)

    def test_missing_or_malformed_lists_still_refuse_with_the_flag(self):
        bodies = (
            {k: v for k, v in UNWIRED.items() if k != "notReal"},
            {**UNWIRED, "notReal": "x"},
            {**UNWIRED, "interim": None},
            {**UNWIRED, "interim": [1]},
        )
        for body in bodies:
            with self.subTest(body=body):
                fetch = serve(**{**UNWIRED_EVERYWHERE, "5": body})
                self.assertRefusedAndNothingWritten("slot 5: broker status carries no usable", fetch)

    def test_an_unsynchronised_clock_still_refuses_with_the_flag(self):
        self.assertRefusedAndNothingWritten("clock", serve(**UNWIRED_EVERYWHERE), clock=lambda: False)

    def test_an_empty_slot_list_still_refuses_with_the_flag(self):
        with self.assertRaisesRegex(dgl.GoLiveRefused, "no slots"):
            dgl.check_seams("http://broker.invalid", slots=(), fetch=serve(), require_verdict=False)

    def test_a_refusal_with_the_flag_leaves_a_previous_file_untouched(self):
        self.dest.write_text("old\n", encoding="utf-8")
        with self.assertRaises(dgl.GoLiveRefused):
            self.attempt(serve(**{**UNWIRED_EVERYWHERE, "0": {**UNWIRED, "notReal": ["x"]}}))
        self.assertEqual(self.dest.read_text(encoding="utf-8"), "old\n")

    def test_the_flag_takes_one_to_seven_different_slots_or_none(self):
        self.assertIsNone(dgl.own_trial_slots(None))
        self.assertEqual(dgl.own_trial_slots(["4"]), ("4",))
        self.assertEqual(dgl.own_trial_slots(["1", "2"]), ("1", "2"))
        self.assertEqual(dgl.own_trial_slots(["none"]), ())
        self.assertEqual(dgl.own_trial_slots(list(dgl.SLOT_NAMES)), dgl.SLOT_NAMES)
        for values in ([], ["0", "1", "2", "3", "4", "5", "6", "0"], ["1", "1"], ["9"], ["x"], ["1\nREFUSED"],
                       ["none", "none"], ["none", "1"], ["1", "none"], ["0", "1", "1"]):
            with self.subTest(values=values), self.assertRaises(dgl.GoLiveRefused):
                dgl.own_trial_slots(values)

    def run_cli(self, argv_extra, status, candidate=RENDERED):
        self.src.write_text(candidate, encoding="utf-8")
        fetch, clock = dgl.fetch_status, dgl.clock_is_synchronised
        dgl.fetch_status = lambda _u, _s: status
        dgl.clock_is_synchronised = lambda: True
        stdout, stderr = io.StringIO(), io.StringIO()
        try:
            with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                code = dgl.main(["--broker-url", "http://x", "--caddyfile", str(self.src),
                                 "--install", str(self.dest), *argv_extra])
        finally:
            dgl.fetch_status, dgl.clock_is_synchronised = fetch, clock
        return code, stdout.getvalue(), stderr.getvalue()

    def test_cli_with_one_slot_opens_and_says_so_in_one_line(self):
        code, stdout, stderr = self.run_cli(["--own-trial-only", "3"], UNWIRED)
        self.assertEqual((code, stderr), (0, ""))
        self.assertEqual(stdout.count("\n"), 1)
        self.assertIn("demo open for slot 3 only", stdout)
        self.assertIn("no picture check stands behind it", stdout)
        self.assertIn("uploads are refused", stdout)
        self.assertEqual(self.dest.read_text(encoding="utf-8"), RENDERED)

    def test_cli_with_no_slot_refuses(self):
        code, stdout, stderr = self.run_cli(["--own-trial-only"], UNWIRED)
        self.assertEqual(code, 1)
        self.assertIn("one to seven different slot numbers, or none; got 0 values", stderr)
        self.assertEqual(stdout, "")
        self.assertFalse(self.dest.exists())

    def test_cli_with_two_different_slots_opens_and_names_both(self):
        code, stdout, stderr = self.run_cli(["--own-trial-only", "1", "2"], UNWIRED,
                                            candidate=front_door_caddyfile("1", "2"))
        self.assertEqual((code, stderr), (0, ""))
        self.assertIn("demo open for slots 1 and 2 only (own trial)", stdout)
        self.assertEqual(self.dest.read_text(encoding="utf-8"), front_door_caddyfile("1", "2"))

    def test_cli_with_none_opens_a_front_door_that_refuses_every_trial(self):
        code, stdout, stderr = self.run_cli(["--own-trial-only", "none"], UNWIRED,
                                            candidate=front_door_caddyfile())
        self.assertEqual((code, stderr), (0, ""))
        self.assertIn("demo open for no slot (own trial)", stdout)
        self.assertTrue(self.dest.exists())

    def test_cli_with_eight_values_refuses(self):
        code, _, stderr = self.run_cli(["--own-trial-only", "0", "1", "2", "3", "4", "5", "6", "0"], UNWIRED)
        self.assertEqual(code, 1)
        self.assertIn("got 8 values", stderr)
        self.assertFalse(self.dest.exists())

    def test_cli_with_a_repeated_slot_refuses(self):
        code, _, stderr = self.run_cli(["--own-trial-only", "1", "1"], UNWIRED)
        self.assertEqual(code, 1)
        self.assertIn("names a slot twice", stderr)
        self.assertFalse(self.dest.exists())

    def test_cli_with_none_and_a_slot_refuses(self):
        code, _, stderr = self.run_cli(["--own-trial-only", "none", "1"], UNWIRED)
        self.assertEqual(code, 1)
        self.assertIn("none stands alone", stderr)
        self.assertFalse(self.dest.exists())

    def test_cli_with_the_flag_refuses_a_configuration_that_routes_another_slot(self):
        code, stdout, stderr = self.run_cli(["--own-trial-only", "1"], UNWIRED,
                                            candidate=front_door_caddyfile("1", "4"))
        self.assertEqual(code, 1)
        self.assertIn("routes slot 4, which --own-trial-only does not name (named: 1)", stderr)
        self.assertEqual(stdout, "")
        self.assertFalse(self.dest.exists())

    def test_cli_with_an_unknown_slot_refuses(self):
        code, _, stderr = self.run_cli(["--own-trial-only", "9"], UNWIRED)
        self.assertEqual(code, 1)
        self.assertIn("slot 9 is not one of", stderr)
        self.assertFalse(self.dest.exists())

    def test_cli_with_the_flag_still_refuses_a_stand_in(self):
        code, _, stderr = self.run_cli(["--own-trial-only", "3"], {**UNWIRED, "notReal": ["noop-admin-api"]})
        self.assertEqual(code, 1)
        self.assertIn("noop-admin-api", stderr)
        self.assertFalse(self.dest.exists())

    def test_cli_without_the_flag_keeps_its_output_and_exit_codes(self):
        code, stdout, stderr = self.run_cli([], CLEAN)
        self.assertEqual((code, stderr), (0, ""))
        self.assertEqual(stdout, f"demo opened: {os.path.abspath(self.dest)}\n")
        self.dest.unlink()
        code, stdout, stderr = self.run_cli([], UNWIRED)
        self.assertEqual(code, 1)
        self.assertEqual(stdout, "")
        self.assertIn("no production verdict source is rendered", stderr)
        self.assertNotIn("own trial", stderr)
        self.assertFalse(self.dest.exists())


class RoutedSlotsTests(unittest.TestCase):
    """The reader of the finished configuration: which slots it routes, or a refusal
    for any line it cannot place. Shapes are the per-slot form and the front door."""

    def test_the_per_slot_form_routes_the_slots_it_imports(self):
        self.assertEqual(dgl.routed_slots(per_slot_caddyfile("3")), {"3"})
        self.assertEqual(dgl.routed_slots(per_slot_caddyfile("1", "4")), {"1", "4"})

    def test_the_front_door_routes_the_listed_slots(self):
        self.assertEqual(dgl.routed_slots(front_door_caddyfile("1", "2")), {"1", "2"})

    def test_an_empty_front_door_routes_nothing(self):
        self.assertEqual(dgl.routed_slots(front_door_caddyfile()), frozenset())

    def test_a_comment_naming_a_slot_is_not_a_route(self):
        text = front_door_caddyfile("1") + "# import slot5-upstream\n"
        self.assertEqual(dgl.routed_slots(text), {"1"})

    def test_a_front_door_match_whose_header_names_another_slot_is_refused(self):
        text = front_door_caddyfile("1").replace("@frontSlot1 header X-Demo-Slot 1",
                                                 "@frontSlot1 header X-Demo-Slot 2")
        with self.assertRaisesRegex(dgl.GoLiveRefused, "matches slot 1 on the header value 2"):
            dgl.routed_slots(text)

    def test_an_import_outside_the_slot_table_is_refused(self):
        with self.assertRaisesRegex(dgl.GoLiveRefused, "imports slot9-upstream"):
            dgl.routed_slots(front_door_caddyfile("1") + "\n*.base {\n\timport slot9-upstream\n}\n")

    def test_a_snippet_for_a_slot_outside_the_table_is_refused(self):
        with self.assertRaisesRegex(dgl.GoLiveRefused, "defines snippet slot7-upstream"):
            dgl.routed_slots(front_door_caddyfile() + "(slot7-upstream) {\n}\n")

    def test_an_import_inside_a_slot_snippet_is_refused(self):
        text = per_slot_caddyfile("1").replace("(slot1-upstream) {", "(slot1-upstream) {\n\timport slot5-upstream")
        with self.assertRaisesRegex(dgl.GoLiveRefused, "snippet slot1-upstream is not the one the renderer writes"):
            dgl.routed_slots(text)

    def test_a_direct_reverse_proxy_to_a_slot_outside_the_snippets_is_refused(self):
        text = front_door_caddyfile("1").replace("respond 403", "reverse_proxy 127.0.0.1:9310", 1)
        with self.assertRaisesRegex(dgl.GoLiveRefused, "reverse_proxy to 127.0.0.1:9310 is not the gate's address"):
            dgl.routed_slots(text)

    def test_an_unknown_import_is_refused(self):
        with self.assertRaisesRegex(dgl.GoLiveRefused, "cannot be read: line"):
            dgl.routed_slots(front_door_caddyfile() + "*.base {\n\timport elsewhere\n}\n")

    def test_a_trial_header_in_another_form_is_refused(self):
        text = front_door_caddyfile("1") + "*.base {\n\tcopy_headers X_Demo_Slot\n}\n"
        with self.assertRaisesRegex(dgl.GoLiveRefused, "cannot be read: line"):
            dgl.routed_slots(text)

    def test_unbalanced_braces_are_refused(self):
        with self.assertRaisesRegex(dgl.GoLiveRefused, "closes a brace that is not open"):
            dgl.routed_slots(front_door_caddyfile("1") + "}\n")
        with self.assertRaisesRegex(dgl.GoLiveRefused, "braces do not balance"):
            dgl.routed_slots(front_door_caddyfile("1").rstrip().rsplit("}", 1)[0])

    def test_a_refusal_names_the_line_not_its_text(self):
        with self.assertRaises(dgl.GoLiveRefused) as caught:
            dgl.routed_slots("*.base {\n\tcopy_headers X_Demo_Slot\u202e\n}\n")
        self.assertIn("line 2", str(caught.exception))
        self.assertNotIn("\u202e", str(caught.exception))


class SnippetAndFormTests(unittest.TestCase):
    """Each slot snippet is exactly what render_slot_snippet writes, and the rest of the
    file holds only the forms the renderers write. Each refusal is named."""

    def test_a_snippet_pointing_at_another_slots_ports_is_refused(self):
        text = per_slot_caddyfile("1").replace("127.0.0.1:9302 127.0.0.1:9303 {", "127.0.0.1:9306 127.0.0.1:9307 {", 1)
        with self.assertRaisesRegex(dgl.GoLiveRefused, "snippet slot1-upstream is not the one the renderer writes"):
            dgl.routed_slots(text)

    def test_a_snippet_changed_in_any_line_is_refused(self):
        text = per_slot_caddyfile("1").replace(
            "(slot1-upstream) {\n\treverse_proxy 127.0.0.1:9302 127.0.0.1:9303 {\n\t\tlb_policy first",
            "(slot1-upstream) {\n\treverse_proxy 127.0.0.1:9302 127.0.0.1:9303 {\n\t\tlb_policy random", 1)
        with self.assertRaisesRegex(dgl.GoLiveRefused, "snippet slot1-upstream is not the one the renderer writes"):
            dgl.routed_slots(text)

    def test_forward_auth_to_a_slot_port_is_refused(self):
        text = front_door_caddyfile("1").replace("respond 403", "forward_auth 127.0.0.1:9310 {\n}\nrespond 403", 1)
        with self.assertRaisesRegex(dgl.GoLiveRefused, "forward_auth to 127.0.0.1:9310 is not the gate's address"):
            dgl.routed_slots(text)

    def test_php_fastcgi_is_refused_by_name(self):
        text = front_door_caddyfile("1").replace("respond 403", "php_fastcgi 127.0.0.1:9310\nrespond 403", 1)
        with self.assertRaisesRegex(dgl.GoLiveRefused, "names directive php_fastcgi, which the renderer does not write"):
            dgl.routed_slots(text)

    def test_a_request_body_set_to_anything_but_itself_is_refused(self):
        for value, accepted in (("{http.request.body}", True), ("{http.request.uri}", False)):
            text = front_door_caddyfile("1").replace("respond 403", f"request_body {{\nset {value}\n}}\nrespond 403", 1)
            with self.subTest(value=value):
                if accepted:
                    self.assertEqual(dgl.routed_slots(text), {"1"})
                else:
                    with self.assertRaisesRegex(dgl.GoLiveRefused, "sets a request body to something other than itself"):
                        dgl.routed_slots(text)

    def test_an_environment_placeholder_is_refused(self):
        text = front_door_caddyfile("1").replace("respond 403", "respond {$SLOT_ENV}", 1)
        with self.assertRaisesRegex(dgl.GoLiveRefused, "holds an environment placeholder"):
            dgl.routed_slots(text)


class OwnTrialRoutesTests(unittest.TestCase):
    """With --own-trial-only the finished configuration must route no slot but the
    named ones, and is read before anything is installed."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.src = pathlib.Path(self.tmp.name, "Caddyfile.rendered")
        self.dest = pathlib.Path(self.tmp.name, "Caddyfile")

    def go(self, text, own, status=None):
        self.src.write_text(text, encoding="utf-8")
        dgl.go_live("http://broker.invalid", str(self.src), str(self.dest),
                    fetch=serve(**(status or {})), clock=lambda: True, own_trial=own)

    def test_a_seven_slot_configuration_is_refused_when_one_slot_is_named(self):
        with self.assertRaisesRegex(dgl.GoLiveRefused, "routes slot 0, 2, 3, 4, 5, 6, which --own-trial-only does not name"):
            self.go(per_slot_caddyfile(*dgl.SLOT_NAMES), own=("1",))
        self.assertFalse(self.dest.exists())

    def test_all_seven_slots_named_install_the_front_door_that_routes_all_seven(self):
        text = front_door_caddyfile(*dgl.SLOT_NAMES)
        self.go(text, own=dgl.SLOT_NAMES)
        self.assertEqual(self.dest.read_text(encoding="utf-8"), text)

    def test_a_named_pair_installs_the_front_door_that_routes_exactly_that_pair(self):
        text = front_door_caddyfile("1", "2")
        self.go(text, own=("1", "2"))
        self.assertEqual(self.dest.read_text(encoding="utf-8"), text)

    def test_a_configuration_routing_a_slot_not_named_is_refused_even_with_the_named_one_present(self):
        with self.assertRaisesRegex(dgl.GoLiveRefused, "routes slot 2"):
            self.go(per_slot_caddyfile("1", "2"), own=("1",))
        self.assertFalse(self.dest.exists())

    def test_none_installs_only_a_front_door_that_routes_nothing(self):
        self.go(front_door_caddyfile(), own=())
        self.assertTrue(self.dest.exists())

    def test_none_refuses_a_configuration_that_routes_a_slot(self):
        with self.assertRaisesRegex(dgl.GoLiveRefused, "routes slot 3.*named: none"):
            self.go(front_door_caddyfile("3"), own=())
        self.assertFalse(self.dest.exists())

    def test_an_unreadable_configuration_is_refused_and_leaves_a_previous_file(self):
        self.dest.write_text("old\n", encoding="utf-8")
        with self.assertRaisesRegex(dgl.GoLiveRefused, "cannot be read"):
            self.go(front_door_caddyfile("1") + "copy_headers X_Demo_Slot\n", own=("1",))
        self.assertEqual(self.dest.read_text(encoding="utf-8"), "old\n")

    def test_the_seam_conditions_still_refuse_with_the_routes_named(self):
        with self.assertRaisesRegex(dgl.GoLiveRefused, "slot 1: test stand-in loaded: noop-admin-api"):
            self.go(front_door_caddyfile("1"), own=("1",), status={"1": {**UNWIRED, "notReal": ["noop-admin-api"]}})
        self.assertFalse(self.dest.exists())

    def test_without_the_option_the_routes_are_not_read_and_nothing_changes(self):
        text = per_slot_caddyfile(*dgl.SLOT_NAMES)
        self.src.write_text(text, encoding="utf-8")
        dgl.go_live("http://broker.invalid", str(self.src), str(self.dest),
                    fetch=serve(), clock=lambda: True)
        self.assertEqual(self.dest.read_text(encoding="utf-8"), text)

    def test_the_installed_live_caddyfile_is_world_readable(self):
        self.src.write_text(RENDERED, encoding="utf-8")
        dgl.go_live("http://broker.invalid", str(self.src), str(self.dest),
                    fetch=serve(), clock=lambda: True)
        self.assertEqual(stat.S_IMODE(os.stat(self.dest).st_mode), 0o644)

    def test_a_redir_line_in_the_front_door_is_accepted(self):
        text = front_door_caddyfile().replace(
            "handle {\nrespond 403", "redir https://start.example/ 302\nhandle {\nrespond 403", 1)
        self.assertIn("redir https://start.example/ 302", text)
        self.src.write_text(text, encoding="utf-8")
        dgl.go_live("http://broker.invalid", str(self.src), str(self.dest),
                    fetch=serve(), clock=lambda: True, own_trial=())
        self.assertEqual(self.dest.read_text(encoding="utf-8"), text)


if __name__ == "__main__":
    unittest.main()

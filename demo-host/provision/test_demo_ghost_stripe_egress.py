#!/usr/bin/env python3
"""Unit tests for demo_ghost_stripe_egress.

The Ghost run itself is in scripts/test-demo-container-egress.sh, which needs a
Docker-in-Docker host. These tests cover what can be checked from the repo:
the demo environment read from the golden compose, the fake key's shape, and
the rule that a demo slot is never rendered with host networking.
"""

from __future__ import annotations

import json
import pathlib
import re
import socket
import unittest

import demo_ghost_stripe_egress as probe

REPO = pathlib.Path(__file__).resolve().parents[2]
GOLDEN = REPO / "render-core" / "test" / "golden" / "demo.compose.yml"


class DemoEnvironmentTest(unittest.TestCase):
    def setUp(self) -> None:
        self.env = probe.demo_environment(GOLDEN.read_text(encoding="utf-8"))

    def test_carries_the_stripe_connect_limit(self) -> None:
        self.assertEqual(self.env["hostSettings__limits__limitStripeConnect__disabled"], "true")

    def test_carries_the_url_and_the_demo_identity(self) -> None:
        self.assertTrue(self.env["url"].startswith("https://"))
        self.assertEqual(self.env["BRANCHLEFT_DEMO_SLUG"], "demo-1")

    def test_leaves_out_every_host_secret(self) -> None:
        for key, value in self.env.items():
            self.assertNotIn("${", value, f"{key} must not carry an env-file reference")
        self.assertNotIn("mail__options__auth__pass", self.env)
        self.assertNotIn("bulkEmail__mailgun__apiKey", self.env)

    def test_reads_only_the_first_service(self) -> None:
        # The sidecar's environment, if any, must not leak into the Ghost's.
        self.assertNotIn("ghost-a", self.env)


class FakeKeyTest(unittest.TestCase):
    def test_key_is_test_format_and_fake(self) -> None:
        key = probe.fake_stripe_secret_key()
        self.assertTrue(key.startswith("sk_test_"))
        self.assertRegex(key, r"^sk_test_0+$")

    def test_source_holds_no_literal_key_prefix(self) -> None:
        # Built from parts, so no secret scanner matches a literal in this file.
        source = pathlib.Path(probe.__file__).read_text(encoding="utf-8")
        self.assertNotIn("sk_test_", source)
        self.assertNotIn("sk_live_", source)


class HostNetworkingTest(unittest.TestCase):
    def test_demo_slot_is_never_rendered_with_host_networking(self) -> None:
        text = GOLDEN.read_text(encoding="utf-8")
        self.assertNotIn("network_mode", text)
        self.assertIsNone(re.search(r"network\w*:\s*['\"]?host\b", text))
        self.assertIsNone(re.search(r"['\"]--network['\"],\s*['\"]host['\"]", text))


class ReachVerdictTest(unittest.TestCase):
    def test_container_not_running_is_an_error_not_a_block(self) -> None:
        for state in ("false", "missing", ""):
            code, line = probe.verdict(state, probe.EXIT_CONNECTED, "connected")
            self.assertEqual(code, probe.EXIT_ERROR, state)
            self.assertIn("not running", line)

    def test_dns_failure_is_an_error_not_a_block(self) -> None:
        output = "error: name resolution failed for api.stripe.com: Temporary failure"
        code, line = probe.verdict("true", probe.EXIT_PROBE_ERROR, output)
        self.assertEqual(code, probe.EXIT_ERROR)
        self.assertIn("could not test", line)
        self.assertIn("exit 3", line)

    def test_refused_is_a_pass_for_the_policy(self) -> None:
        code, line = probe.verdict("true", probe.EXIT_BLOCKED, "refused")
        self.assertEqual(code, probe.EXIT_BLOCKED)
        self.assertIn("refused", line)

    def test_connected_is_a_failure_for_the_policy(self) -> None:
        code, line = probe.verdict("true", probe.EXIT_CONNECTED, "connected")
        self.assertEqual(code, probe.EXIT_CONNECTED)
        self.assertIn("reaches", line)

    def test_unexpected_probe_exit_is_an_error(self) -> None:
        code, _ = probe.verdict("true", 127, "docker: no such image")
        self.assertEqual(code, probe.EXIT_ERROR)


class ConnectOutcomeTest(unittest.TestCase):
    def test_refused_port_is_refused(self) -> None:
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        # Nothing listens on the port once the listener is closed.
        self.assertIs(probe.connect("127.0.0.1", port), probe.Outcome.REFUSED)

    def test_listening_port_is_connected(self) -> None:
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            port = listener.getsockname()[1]
            self.assertIs(probe.connect("127.0.0.1", port), probe.Outcome.CONNECTED)

    def test_name_failure_raises_lookup_error(self) -> None:
        with self.assertRaises(LookupError):
            probe.connect("no-such-name.invalid", 443)


class SaveSucceededTest(unittest.TestCase):
    def test_settings_list_is_a_successful_save(self) -> None:
        body = json.dumps({"settings": [{"key": "title", "value": "SITE_TITLE"}]})
        self.assertTrue(probe.save_succeeded(body))

    def test_empty_or_non_settings_body_is_not_a_successful_save(self) -> None:
        self.assertFalse(probe.save_succeeded(json.dumps({"settings": []})))
        self.assertFalse(probe.save_succeeded(json.dumps({"errors": []})))
        self.assertFalse(probe.save_succeeded("not json"))


if __name__ == "__main__":
    unittest.main()

"""The pipe and parameter gate: a pipe off the contract is 404, a parameter off the allow-list is 400."""

from __future__ import annotations

import unittest

from gate import CONTRACT_PIPES, gate

ALLOW = {"api_top_pages": frozenset({"site_uuid", "limit", "skip", "pathname"})}


class GateTests(unittest.TestCase):
    def test_contract_is_the_thirteen_pipes(self) -> None:
        self.assertEqual(len(CONTRACT_PIPES), 13)

    def test_pipe_off_the_contract_is_404(self) -> None:
        refusal = gate("mv_hits", {}, ALLOW)
        self.assertIsNotNone(refusal)
        assert refusal is not None
        self.assertEqual(refusal.status, 404)

    def test_contract_pipe_with_no_allow_list_is_404(self) -> None:
        refusal = gate("api_kpis", {}, ALLOW)
        assert refusal is not None
        self.assertEqual(refusal.status, 404)

    def test_parameter_off_the_allow_list_is_400_and_named(self) -> None:
        refusal = gate("api_top_pages", {"limit": "5", "_refresh": "1"}, ALLOW)
        assert refusal is not None
        self.assertEqual(refusal.status, 400)
        self.assertIn("_refresh", refusal.reason)

    def test_listed_and_transport_parameters_pass(self) -> None:
        self.assertIsNone(gate("api_top_pages", {"limit": "5", "token": "x", "from": "1"}, ALLOW))


if __name__ == "__main__":
    unittest.main()

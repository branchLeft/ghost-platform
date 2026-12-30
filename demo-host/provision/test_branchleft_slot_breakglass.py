#!/usr/bin/env python3
"""Root's checks on the fourth slot shape: break-glass enabled.

render-core writes four `adapters__sso__*` keys beside the 0.13.0 set when a
demo's breakGlass is enabled. Root accepts them only with values it checks: an
Ed25519 SPKI public key, tenant equal to the demo's slug, and an email support
identity. Every other combination is refused, one test per refused case.
"""

from __future__ import annotations

import base64
import unittest
from pathlib import Path

import yaml

import branchleft_slot as bs

GOLDEN_DIR = Path(__file__).resolve().parent / "slot-files.golden"
GOLDEN_COMPOSE = (GOLDEN_DIR / "demo-0" / "compose.yml").read_text()
SLOT_ZERO_COMPOSE = (GOLDEN_DIR / "slot-0" / "compose.yml").read_text()
UNCAPPED_COMPOSE = (
    Path(__file__).resolve().parent / "slot-files.uncapped" / "demo-1" / "compose.yml"
).read_text()

_ED25519_PREFIX = bytes.fromhex("302a300506032b6570032100")
VALID_PUBLIC_KEY = base64.b64encode(_ED25519_PREFIX + bytes(range(32))).decode("ascii")
SUPPORT = "support@example.com"


def _render_core_0_13(text: str, slug: str) -> str:
    """The document with exactly the five 0.13.0 keys, as render-core writes them."""
    doc = bs._parse_slot_compose(text)
    for service in doc["services"].values():
        service["environment"].update(
            {
                "hostSettings__settingsOverrides__codeinjection_head": "",
                "hostSettings__settingsOverrides__codeinjection_foot": "",
                "BRANCHLEFT_DEMO_SLUG": slug,
                "privacy__useGravatar": False,
                "sendWelcomeEmail": False,
            }
        )
    return yaml.safe_dump(doc, default_flow_style=False, sort_keys=True)


def _content_slug(text: str) -> str:
    volumes = bs._parse_slot_compose(text)["volumes"]
    return next(k[len("ghost-"):-len("-content")] for k in volumes if k.endswith("-content"))


def _with_break_glass(
    text: str,
    *,
    public_key: str = VALID_PUBLIC_KEY,
    tenant: str | None = None,
    support: str = SUPPORT,
    only_ghost_a: bool = False,
) -> str:
    """The document with the four break-glass keys in both services (or only
    ghost-a). `tenant` defaults to the document's own content slug."""
    doc = bs._parse_slot_compose(text)
    tenant = _content_slug(text) if tenant is None else tenant
    values = {
        "adapters__sso__active": "BreakGlassSSO",
        "adapters__sso__BreakGlassSSO__publicKey": public_key,
        "adapters__sso__BreakGlassSSO__tenant": tenant,
        "adapters__sso__BreakGlassSSO__supportIdentity": support,
    }
    names = ["ghost-a"] if only_ghost_a else list(doc["services"])
    for name in names:
        doc["services"][name]["environment"].update(values)
    return yaml.safe_dump(doc, default_flow_style=False, sort_keys=True)


class BreakGlassAcceptedTests(unittest.TestCase):
    def test_accepts_break_glass_on_the_0_13_demo_0_shape(self) -> None:
        text = bs.check_slot_compose(_with_break_glass(_render_core_0_13(GOLDEN_COMPOSE, "demo-0")), "0")
        self.assertIn("adapters__sso__active: BreakGlassSSO\n", text)

    def test_accepts_break_glass_on_the_uncapped_demo_1_shape(self) -> None:
        text = bs.check_slot_compose(_with_break_glass(_render_core_0_13(UNCAPPED_COMPOSE, "demo-1")), "1")
        self.assertIn("name: demo-1\n", text)

    def test_accepts_break_glass_on_the_slot_zero_shape(self) -> None:
        text = bs.check_slot_compose(_with_break_glass(_render_core_0_13(SLOT_ZERO_COMPOSE, "slot-0")), "0")
        self.assertIn("name: slot-0\n", text)

    def test_root_copy_carries_the_checked_values(self) -> None:
        text = bs.check_slot_compose(_with_break_glass(_render_core_0_13(GOLDEN_COMPOSE, "demo-0")), "0")
        env = yaml.safe_load(text)["services"]["ghost-a"]["environment"]
        self.assertEqual(env["adapters__sso__BreakGlassSSO__publicKey"], VALID_PUBLIC_KEY)
        self.assertEqual(env["adapters__sso__BreakGlassSSO__supportIdentity"], SUPPORT)

    def test_accepts_an_apostrophe_in_the_support_identity(self) -> None:
        text = bs.check_slot_compose(
            _with_break_glass(_render_core_0_13(GOLDEN_COMPOSE, "demo-0"), support="o'brien@example.co.uk"),
            "0",
        )
        env = yaml.safe_load(text)["services"]["ghost-a"]["environment"]
        self.assertEqual(env["adapters__sso__BreakGlassSSO__supportIdentity"], "o'brien@example.co.uk")

    def test_accepts_a_support_identity_of_exactly_254_characters(self) -> None:
        address = "a" * 242 + "@example.com"
        self.assertEqual(len(address), 254)
        text = bs.check_slot_compose(
            _with_break_glass(_render_core_0_13(GOLDEN_COMPOSE, "demo-0"), support=address), "0"
        )
        self.assertIn(address, text)

    def test_disabled_break_glass_still_accepts_the_0_13_shape(self) -> None:
        text = bs.check_slot_compose(_render_core_0_13(GOLDEN_COMPOSE, "demo-0"), "0")
        self.assertNotIn("adapters__sso__", text)


class BreakGlassRefusedTests(unittest.TestCase):
    def _base(self) -> str:
        return _render_core_0_13(GOLDEN_COMPOSE, "demo-0")

    def assertRefused(self, text: str, slot: str = "0") -> None:
        with self.assertRaises(bs.RefusedSlotFile):
            bs.check_slot_compose(text, slot)

    def test_refuses_a_public_key_that_is_not_ed25519(self) -> None:
        wrong = base64.b64encode(bytes(44)).decode("ascii")
        self.assertRefused(_with_break_glass(self._base(), public_key=wrong))

    def test_refuses_a_public_key_of_the_wrong_length(self) -> None:
        short = base64.b64encode(_ED25519_PREFIX[:-1] + bytes(31)).decode("ascii")
        self.assertRefused(_with_break_glass(self._base(), public_key=short))

    def test_refuses_a_public_key_that_is_not_base64(self) -> None:
        self.assertRefused(_with_break_glass(self._base(), public_key="not a key!"))

    def test_refuses_a_public_key_with_a_non_canonical_encoding(self) -> None:
        encoded = VALID_PUBLIC_KEY
        # Change the final character so the decoded bytes differ in their
        # unused low bits; the re-encoding then no longer matches the input.
        altered = encoded[:-2] + ("B" if encoded[-2] != "B" else "C") + encoded[-1]
        self.assertRefused(_with_break_glass(self._base(), public_key=altered))

    def test_refuses_a_tenant_that_is_not_the_demo_slug(self) -> None:
        self.assertRefused(_with_break_glass(self._base(), tenant="someone-else"))

    def test_refuses_a_support_identity_that_is_not_an_email(self) -> None:
        for bad in ("not-an-address", "a b@example.com", "x@", "x" * 250 + "@example.com"):
            with self.subTest(bad=bad[:20]):
                self.assertRefused(_with_break_glass(self._base(), support=bad))

    def test_refuses_a_support_identity_with_a_dollar_sign(self) -> None:
        self.assertRefused(_with_break_glass(self._base(), support="o$x@example.com"))

    def test_refuses_a_support_identity_of_255_characters(self) -> None:
        address = "a" * 243 + "@example.com"
        self.assertEqual(len(address), 255)
        self.assertRefused(_with_break_glass(self._base(), support=address))

    def test_refuses_break_glass_active_with_another_name(self) -> None:
        text = _with_break_glass(self._base()).replace(
            "adapters__sso__active: BreakGlassSSO", "adapters__sso__active: Other", 1
        )
        self.assertRefused(text)

    def test_refuses_a_partial_set_of_the_break_glass_keys(self) -> None:
        text = _with_break_glass(self._base())
        text = text.replace("adapters__sso__BreakGlassSSO__supportIdentity: support@example.com\n", "")
        self.assertRefused(text)

    def test_refuses_break_glass_keys_in_one_service_only(self) -> None:
        self.assertRefused(_with_break_glass(self._base(), only_ghost_a=True))

    def test_refuses_break_glass_keys_beside_the_pre_0_13_shape(self) -> None:
        self.assertRefused(_with_break_glass(GOLDEN_COMPOSE))

    def test_refuses_break_glass_keys_under_another_slot(self) -> None:
        self.assertRefused(_with_break_glass(self._base()), slot="1")

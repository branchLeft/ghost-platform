#!/usr/bin/env python3
"""Root's check on the one trusted-pictures key in a slot's compose.yml.

workspace#6248: a trial whose owner is on the sealed approved list gets
`storage__images__verdictSource: trusted-pictures` in its compose, and nothing
else changes. Root accepts exactly that one key, on the 0.13.0 shape, with
exactly that value, for the images feature. Every other value, every other
feature, every other shape and every slot that is not a demo slot is refused.
"""

from __future__ import annotations

import unittest
from pathlib import Path

import yaml

import branchleft_slot as bs

GOLDEN_DIR = Path(__file__).resolve().parent / "slot-files.golden" / "demo-0"
GOLDEN_COMPOSE = (GOLDEN_DIR / "compose.yml").read_text()
UNCAPPED_COMPOSE = (
    Path(__file__).resolve().parent / "slot-files.uncapped" / "demo-1" / "compose.yml"
).read_text()
SLOT_ZERO_COMPOSE = (
    Path(__file__).resolve().parent / "slot-files.golden" / "slot-0" / "compose.yml"
).read_text()
KEY = "storage__images__verdictSource"


def _render_core_0_13(text: str, slug: str) -> str:
    """The golden with exactly the five 0.13.0 environment keys, as the
    neighbouring test module writes them."""
    doc = bs._parse_slot_compose(text)
    for service in doc["services"].values():
        for key in bs._DEMO_SIGN_UP_KEYS:
            service["environment"].pop(key, None)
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


def _with_key(text: str, key: str, value: object) -> str:
    """The same document with `key: value` added to every service's environment."""
    doc = bs._parse_slot_compose(text)
    for service in doc["services"].values():
        service["environment"][key] = value
    return yaml.safe_dump(doc, default_flow_style=False, sort_keys=True)


class AcceptsTrustedPicturesTests(unittest.TestCase):
    def test_accepts_the_trusted_pictures_key_on_the_0_13_compose_for_demo_0(self) -> None:
        text = bs.check_slot_compose(_with_key(_render_core_0_13(GOLDEN_COMPOSE, "demo-0"), KEY, "trusted-pictures"), "0")
        self.assertIn("name: demo-0\n", text)
        self.assertIn(KEY, text)

    def test_accepts_the_trusted_pictures_key_on_the_uncapped_trial_compose_for_demo_1(self) -> None:
        text = bs.check_slot_compose(_with_key(_render_core_0_13(UNCAPPED_COMPOSE, "demo-1"), KEY, "trusted-pictures"), "1")
        self.assertIn("name: demo-1\n", text)

    def test_accepts_the_trusted_pictures_key_for_the_owners_first_lease(self) -> None:
        text = bs.check_slot_compose(_with_key(_render_core_0_13(SLOT_ZERO_COMPOSE, "slot-0"), KEY, "trusted-pictures"), "0")
        self.assertIn("name: slot-0\n", text)

    def test_root_copy_keeps_the_key_it_checked(self) -> None:
        text = bs.check_slot_compose(_with_key(_render_core_0_13(GOLDEN_COMPOSE, "demo-0"), KEY, "trusted-pictures"), "0")
        self.assertIn(f"{KEY}: trusted-pictures", text)


class RefusesEverythingElseTests(unittest.TestCase):
    def _trusted(self, value: object = "trusted-pictures", key: str = KEY, slot: str = "0") -> str:
        base = _render_core_0_13(GOLDEN_COMPOSE, "demo-0")
        return _with_key(base, key, value)

    def test_refuses_any_other_value(self) -> None:
        for value in ("production", "none", "trusted-pictures ", "Trusted-Pictures", "", True):
            with self.subTest(value=value), self.assertRaises(bs.RefusedSlotFile):
                bs.check_slot_compose(self._trusted(value), "0")

    def test_refuses_the_key_on_the_media_feature(self) -> None:
        with self.assertRaises(bs.RefusedSlotFile):
            bs.check_slot_compose(self._trusted(key="storage__media__verdictSource"), "0")

    def test_refuses_the_key_on_the_files_feature(self) -> None:
        with self.assertRaises(bs.RefusedSlotFile):
            bs.check_slot_compose(self._trusted(key="storage__files__verdictSource"), "0")

    def test_refuses_the_key_without_the_0_13_keys(self) -> None:
        text = _with_key(GOLDEN_COMPOSE, KEY, "trusted-pictures")
        with self.assertRaises(bs.RefusedSlotFile):
            bs.check_slot_compose(text, "0")

    def test_refuses_the_key_with_a_wrong_slug(self) -> None:
        text = _with_key(_render_core_0_13(GOLDEN_COMPOSE, "demo-1"), KEY, "trusted-pictures")
        with self.assertRaises(bs.RefusedSlotFile):
            bs.check_slot_compose(text, "0")

    def test_refuses_the_key_beside_a_production_verdict_source(self) -> None:
        text = self._trusted()
        text = _with_key(text, "storage__media__verdictSource", "production")
        with self.assertRaises(bs.RefusedSlotFile):
            bs.check_slot_compose(text, "0")

    def test_refuses_the_key_on_a_slot_that_is_not_a_demo_slot(self) -> None:
        # A paid or unknown slot name never reaches the shape check at all.
        for slot in ("7", "paid", "customer-30000"):
            with self.subTest(slot=slot), self.assertRaises(bs.RefusedSlotFile):
                bs.check_slot_compose(self._trusted(), slot)

    def test_refuses_the_key_on_one_service_only(self) -> None:
        doc = bs._parse_slot_compose(_render_core_0_13(GOLDEN_COMPOSE, "demo-0"))
        doc["services"]["ghost-a"]["environment"][KEY] = "trusted-pictures"
        text = yaml.safe_dump(doc, default_flow_style=False, sort_keys=True)
        with self.assertRaises(bs.RefusedSlotFile):
            bs.check_slot_compose(text, "0")


if __name__ == "__main__":
    unittest.main()

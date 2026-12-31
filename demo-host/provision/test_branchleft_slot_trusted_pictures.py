#!/usr/bin/env python3
"""Root's check on the one trusted-pictures key in a slot's compose.yml.

workspace#6248: a trial whose owner is on the sealed approved list gets
`storage__images__verdictSource: trusted-pictures` in its compose, and nothing
else changes. render-core 0.16.0 writes that document as its 0.15.0 document
(the sign-up keys are on every demo) plus that one key on each service. Root
accepts exactly that, for the images feature, with exactly that value. Every
other value, feature, shape and slot is refused.

`slot-files.trusted/demo-0` is render-core 0.16.0's real output for the demo-0
descriptor with `safety.verdictSource: "trusted-pictures"`. It equals the demo-0
golden plus the one key on each service; the tests below use it as written.
"""

from __future__ import annotations

import unittest
from pathlib import Path

import yaml

import branchleft_slot as bs

HERE = Path(__file__).resolve().parent
TRUSTED_COMPOSE = (HERE / "slot-files.trusted" / "demo-0" / "compose.yml").read_text()
GOLDEN_COMPOSE = (HERE / "slot-files.golden" / "demo-0" / "compose.yml").read_text()
UNCAPPED_COMPOSE = (HERE / "slot-files.uncapped" / "demo-1" / "compose.yml").read_text()
SLOT_ZERO_COMPOSE = (HERE / "slot-files.golden" / "slot-0" / "compose.yml").read_text()
KEY = "storage__images__verdictSource"


def _with_key(text: str, key: str, value: object) -> str:
    """The same document with `key: value` added to every service's environment."""
    doc = bs._parse_slot_compose(text)
    for service in doc["services"].values():
        service["environment"][key] = value
    return yaml.safe_dump(doc, default_flow_style=False, sort_keys=True)


def _without(text: str, keys: tuple[str, ...]) -> str:
    doc = bs._parse_slot_compose(text)
    for service in doc["services"].values():
        for key in keys:
            service["environment"].pop(key, None)
    return yaml.safe_dump(doc, default_flow_style=False, sort_keys=True)


class RenderCoreOutputTests(unittest.TestCase):
    def test_the_real_trusted_output_is_the_golden_plus_only_the_key(self) -> None:
        golden = yaml.safe_load(GOLDEN_COMPOSE)
        real = yaml.safe_load(TRUSTED_COMPOSE)
        for service in ("ghost-a", "ghost-b"):
            env = dict(golden["services"][service]["environment"])
            env[KEY] = "trusted-pictures"
            self.assertEqual(real["services"][service]["environment"], env)
        self.assertEqual(
            {k: v for k, v in real.items() if k != "services"},
            {k: v for k, v in golden.items() if k != "services"},
        )

    def test_accepts_the_real_trusted_output_for_demo_0(self) -> None:
        self.assertIn("name: demo-0\n", bs.check_slot_compose(TRUSTED_COMPOSE, "0"))


class AcceptsTrustedPicturesTests(unittest.TestCase):
    def test_accepts_the_trusted_pictures_key_on_the_demo_0_compose(self) -> None:
        text = bs.check_slot_compose(TRUSTED_COMPOSE, "0")
        self.assertIn("name: demo-0\n", text)
        self.assertIn(KEY, text)

    def test_accepts_the_trusted_pictures_key_on_the_uncapped_trial_compose_for_demo_1(self) -> None:
        text = bs.check_slot_compose(_with_key(UNCAPPED_COMPOSE, KEY, "trusted-pictures"), "1")
        self.assertIn("name: demo-1\n", text)

    def test_accepts_the_trusted_pictures_key_for_the_owners_first_lease(self) -> None:
        text = bs.check_slot_compose(_with_key(SLOT_ZERO_COMPOSE, KEY, "trusted-pictures"), "0")
        self.assertIn("name: slot-0\n", text)

    def test_root_copy_keeps_the_key_it_checked(self) -> None:
        text = bs.check_slot_compose(TRUSTED_COMPOSE, "0")
        self.assertIn(f"{KEY}: trusted-pictures", text)


class RefusesEverythingElseTests(unittest.TestCase):
    def _trusted(self, value: object = "trusted-pictures", key: str = KEY) -> str:
        return _with_key(TRUSTED_COMPOSE, key, value)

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

    def test_refuses_the_key_without_the_0_15_keys(self) -> None:
        # The pre-sign-up 0.13.0 shape is never what render-core 0.16.0 writes.
        text = _with_key(_without(GOLDEN_COMPOSE, tuple(bs._DEMO_SIGN_UP_KEYS)), KEY, "trusted-pictures")
        with self.assertRaises(bs.RefusedSlotFile):
            bs.check_slot_compose(text, "0")

    def test_refuses_the_key_with_a_wrong_slug(self) -> None:
        text = _with_key(UNCAPPED_COMPOSE, KEY, "trusted-pictures")
        with self.assertRaises(bs.RefusedSlotFile):
            bs.check_slot_compose(text, "0")

    def test_refuses_the_key_beside_a_production_verdict_source(self) -> None:
        text = _with_key(TRUSTED_COMPOSE, "storage__media__verdictSource", "production")
        with self.assertRaises(bs.RefusedSlotFile):
            bs.check_slot_compose(text, "0")

    def test_refuses_the_key_on_a_slot_that_is_not_a_demo_slot(self) -> None:
        for slot in ("7", "paid", "customer-30000"):
            with self.subTest(slot=slot), self.assertRaises(bs.RefusedSlotFile):
                bs.check_slot_compose(self._trusted(), slot)

    def test_refuses_the_key_on_one_service_only(self) -> None:
        doc = bs._parse_slot_compose(GOLDEN_COMPOSE)
        doc["services"]["ghost-a"]["environment"][KEY] = "trusted-pictures"
        text = yaml.safe_dump(doc, default_flow_style=False, sort_keys=True)
        with self.assertRaises(bs.RefusedSlotFile):
            bs.check_slot_compose(text, "0")


if __name__ == "__main__":
    unittest.main()

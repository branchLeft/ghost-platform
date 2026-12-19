"""Unit tests for release/changeset_gate.py."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from ring_controller_changeset_gate import (  # noqa: E402
    RELEASE_AUTHOR,
    RELEASE_HEAD,
    is_release_pull_request,
    missing_changeset_message,
    ships,
)

SOURCE = ("M", "services/ring-controller/src/applyLock.ts")
CHANGESET = ("A", "services/ring-controller/.changeset/brave-owls-sing.md")
EMPTY_CHANGESET = ("A", "services/ring-controller/.changeset/quiet-lamps.md")
RELEASE = [
    ("D", "services/ring-controller/.changeset/brave-owls-sing.md"),
    ("M", "services/ring-controller/package.json"),
    ("A", "services/ring-controller/CHANGELOG.md"),
]


class ShipsTest(unittest.TestCase):
    def test_source_ships(self) -> None:
        self.assertTrue(ships("services/ring-controller/src/applyLock.ts"))

    def test_bundle_packer_ships(self) -> None:
        self.assertTrue(ships("services/ring-controller/release/pack_bundle.py"))

    def test_tests_and_docs_do_not_ship(self) -> None:
        for path in (
            "services/ring-controller/test/applyLock.test.ts",
            "services/ring-controller/src/applyLock.test.ts",
            "services/ring-controller/release/test_pack_bundle.py",
            "services/ring-controller/README.md",
            "services/ring-controller/vitest.config.ts",
            "services/ring-controller/.changeset/README.md",
        ):
            self.assertFalse(ships(path), path)

    def test_other_packages_do_not_ship_here(self) -> None:
        self.assertFalse(ships("render-core/src/index.ts"))


class MissingChangesetTest(unittest.TestCase):
    def test_shipping_change_without_changeset_fails(self) -> None:
        self.assertIsNotNone(missing_changeset_message([SOURCE]))

    def test_shipping_change_with_changeset_passes(self) -> None:
        self.assertIsNone(missing_changeset_message([SOURCE, CHANGESET]))

    def test_shipping_change_with_empty_changeset_passes(self) -> None:
        self.assertIsNone(missing_changeset_message([SOURCE, EMPTY_CHANGESET]))

    def test_edited_existing_changeset_does_not_opt_out(self) -> None:
        self.assertIsNotNone(missing_changeset_message([SOURCE, ("M", CHANGESET[1])]))

    def test_test_only_change_passes(self) -> None:
        self.assertIsNone(missing_changeset_message([("M", "services/ring-controller/test/x.test.ts")]))

    def test_change_outside_package_passes(self) -> None:
        self.assertIsNone(missing_changeset_message([("M", "render-core/src/index.ts")]))

    def test_deleted_changeset_alone_passes_because_nothing_ships(self) -> None:
        self.assertIsNone(missing_changeset_message([("D", CHANGESET[1])]))


class ReleasePullRequestTest(unittest.TestCase):
    def test_genuine_release_pull_request_is_exempt(self) -> None:
        self.assertTrue(is_release_pull_request(RELEASE_HEAD, RELEASE_AUTHOR, RELEASE))
        self.assertIsNone(missing_changeset_message(RELEASE, RELEASE_HEAD, RELEASE_AUTHOR))

    def test_release_shape_on_another_branch_is_not_exempt(self) -> None:
        self.assertIsNotNone(missing_changeset_message(RELEASE, "feature/x", RELEASE_AUTHOR))

    def test_release_shape_by_another_author_is_not_exempt(self) -> None:
        self.assertIsNotNone(missing_changeset_message(RELEASE, RELEASE_HEAD, "someone"))

    def test_release_with_source_change_is_not_exempt(self) -> None:
        self.assertIsNotNone(missing_changeset_message(RELEASE + [SOURCE], RELEASE_HEAD, RELEASE_AUTHOR))


if __name__ == "__main__":
    unittest.main()

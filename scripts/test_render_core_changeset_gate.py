"""Unit tests for scripts/render_core_changeset_gate.py."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from render_core_changeset_gate import missing_changeset_message  # noqa: E402

CHANGESET = "render-core/.changeset/brave-owls-sing.md"
SOURCE = "render-core/src/index.ts"
PKG = "render-core/package.json"
CHANGELOG = "render-core/CHANGELOG.md"


class MissingChangesetMessageTest(unittest.TestCase):
    def test_no_render_core_change_passes(self) -> None:
        self.assertIsNone(missing_changeset_message(["README.md"], [], []))

    def test_source_change_without_changeset_fails(self) -> None:
        self.assertIsNotNone(missing_changeset_message([SOURCE], [SOURCE], []))

    def test_source_change_with_added_changeset_passes(self) -> None:
        changed = [SOURCE, CHANGESET]
        self.assertIsNone(missing_changeset_message(changed, [CHANGESET], []))

    def test_readme_in_changeset_dir_is_not_a_changeset(self) -> None:
        readme = "render-core/.changeset/README.md"
        self.assertIsNotNone(missing_changeset_message([SOURCE, readme], [readme], []))

    def test_changeset_setup_config_alone_passes(self) -> None:
        config = "render-core/.changeset/config.json"
        self.assertIsNone(missing_changeset_message([config], [config], []))

    def test_release_pr_consuming_changesets_passes(self) -> None:
        changed = [PKG, CHANGELOG, CHANGESET]
        self.assertIsNone(missing_changeset_message(changed, [], [CHANGESET]))

    def test_deleting_changeset_with_source_change_fails(self) -> None:
        # Sabotage guard: a changeset deletion must not let a code change through.
        changed = [SOURCE, CHANGESET]
        self.assertIsNotNone(missing_changeset_message(changed, [], [CHANGESET]))

    def test_deletion_with_package_json_only_fails_when_source_touched(self) -> None:
        changed = [SOURCE, PKG, CHANGESET]
        self.assertIsNotNone(missing_changeset_message(changed, [], [CHANGESET]))

    def test_release_files_without_any_deletion_fail(self) -> None:
        self.assertIsNotNone(missing_changeset_message([PKG, CHANGELOG], [], []))


if __name__ == "__main__":
    unittest.main()

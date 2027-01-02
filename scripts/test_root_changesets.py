"""Guard: root .changeset entries must name the root package only.

The release workflow runs `changesets version` from the repository root, which
has no workspace. A changeset there that names any other package makes that
command fail ("not in the workspace"). Other packages keep their changesets in
their own directory, as RELEASING.md describes.

Run: python3 -m unittest scripts/test_root_changesets.py
"""

from __future__ import annotations

import json
import re
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
ROOT_CHANGESET_DIR = REPO / ".changeset"
ROOT_PACKAGE = json.loads((REPO / "package.json").read_text(encoding="utf-8"))["name"]
FRONTMATTER_KEY = re.compile(r"""^\s*["']?([@\w./-]+)["']?\s*:\s*(major|minor|patch)\s*$""", re.M)


def root_changeset_packages(directory: Path) -> dict[str, list[str]]:
    """Map each pending changeset file in the root directory to the packages it names."""
    found: dict[str, list[str]] = {}
    for path in sorted(directory.glob("*.md")):
        if path.name == "README.md":
            continue
        text = path.read_text(encoding="utf-8")
        frontmatter = text.split("---", 2)[1] if text.startswith("---") else ""
        found[path.name] = [m.group(1) for m in FRONTMATTER_KEY.finditer(frontmatter)]
    return found


class RootChangesetTest(unittest.TestCase):
    def test_root_changesets_name_only_the_root_package(self) -> None:
        offenders = {
            name: [pkg for pkg in pkgs if pkg != ROOT_PACKAGE]
            for name, pkgs in root_changeset_packages(ROOT_CHANGESET_DIR).items()
        }
        offenders = {name: pkgs for name, pkgs in offenders.items() if pkgs}
        self.assertEqual(
            {},
            offenders,
            f"root .changeset names packages outside the root workspace "
            f"({ROOT_PACKAGE} only); move each to its package's own .changeset/: {offenders}",
        )


if __name__ == "__main__":
    unittest.main()

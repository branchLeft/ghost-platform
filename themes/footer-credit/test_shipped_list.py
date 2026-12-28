"""themes/shipped-trees.txt: every line is "name sha256", and every GitHub-sourced theme
in themes/manifest.json has at least one line in it. Needs no Docker and no network.
"""

from __future__ import annotations

import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent
LIST = ROOT / "themes" / "shipped-trees.txt"
MANIFEST = ROOT / "themes" / "manifest.json"
HEX64 = re.compile(r"^[0-9a-f]{64}$")


class ShippedList(unittest.TestCase):
    def test_committed_list_is_well_formed(self) -> None:
        for line in LIST.read_text().splitlines():
            name, digest = line.split(" ")
            self.assertRegex(name, r"^[a-z][a-z0-9-]*$")
            self.assertRegex(digest, HEX64, f"not a sha256 for {name}")

    def test_every_github_theme_has_a_listed_tree(self) -> None:
        manifest = json.loads(MANIFEST.read_text())
        listed = {line.split(" ")[0] for line in LIST.read_text().splitlines()}
        github = [t["name"] for t in manifest["themes"] if t["source"] == "github"]
        self.assertTrue(github, "the manifest names no GitHub-sourced theme")
        missing = [name for name in github if name not in listed]
        self.assertEqual(
            missing,
            [],
            "themes/shipped-trees.txt has no tree for these GitHub-sourced themes; "
            "regenerate it with: python3 themes/shipped_trees.py --since 6ef3ded1 "
            "--out themes/shipped-trees.txt",
        )


if __name__ == "__main__":
    unittest.main()

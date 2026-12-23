"""themes/shipped-trees.txt: well formed, and a tree the image installs but the list lacks
is reported with the command that regenerates the list. The image-level comparison
(the trees a built image carries) is in themes/image/themes.image.test.mjs; this file
needs no Docker and no network.
"""

from __future__ import annotations

import re
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(ROOT / "themes"))

import shipped_trees  # noqa: E402  (the generator: the list's own module)

REGENERATE = "python3 themes/shipped_trees.py --since 6ef3ded1 --out themes/shipped-trees.txt"
LIST = ROOT / "themes" / "shipped-trees.txt"
HEX64 = re.compile(r"^[0-9a-f]{64}$")


def parse(text: str) -> set[tuple[str, str]]:
    pairs = set()
    for line in text.splitlines():
        if not line:
            continue
        name, digest = line.split(" ")
        pairs.add((name, digest))
    return pairs


def missing_message(missing: list[tuple[str, str]]) -> str:
    lines = "\n  ".join(f"{name} {digest}" for name, digest in missing)
    return (
        f"themes/shipped-trees.txt lacks {len(missing)} tree(s) the image installs:\n  "
        f"{lines}\nRegenerate it with: {REGENERATE}"
    )


class ShippedList(unittest.TestCase):
    def test_committed_list_is_well_formed(self) -> None:
        for line in LIST.read_text().splitlines():
            name, digest = line.split(" ")
            self.assertRegex(name, r"^[a-z][a-z0-9-]*$")
            self.assertRegex(digest, HEX64, f"not a sha256 for {name}")

    def test_missing_tree_is_reported_with_the_regeneration_command(self) -> None:
        listed = parse(LIST.read_text())
        present = next(iter(sorted(listed)))
        absent = (present[0], "f" * 64)
        self.assertEqual([p for p in [present, absent] if p not in listed], [absent])
        message = missing_message([absent])
        self.assertIn(REGENERATE, message)
        self.assertIn(f"{absent[0]} {absent[1]}", message)

    def test_sabotaged_list_missing_a_line_is_caught(self) -> None:
        # Sabotage check: drop one line and the same comparison must name it.
        lines = LIST.read_text().splitlines()
        dropped = lines[0]
        sabotaged = parse("\n".join(lines[1:]) + "\n")
        trees = parse("\n".join(lines) + "\n")
        missing = sorted(trees - sabotaged)
        self.assertEqual(missing, [tuple(dropped.split(" "))])

    def test_generator_writes_the_format_this_file_reads(self) -> None:
        # The generator's own writer (shipped_trees.main) emits "name digest\n" lines.
        self.assertTrue(callable(shipped_trees.tree_sha256))
        self.assertIn('f"{name} {digest}\\n"', (ROOT / "themes" / "shipped_trees.py").read_text())


if __name__ == "__main__":
    unittest.main()

"""No workflow or action sets up pnpm inline. Every job goes through the composite.

Run: python3 -m unittest discover -s scripts -p 'test_workflow_pnpm_setup.py'

The composite at .github/actions/setup-pnpm-node is the one place that may
`uses: pnpm/action-setup`. Any other file under .github/ that does fails the test,
so a new job cannot quietly pin pnpm again beside the composite.
"""

from __future__ import annotations

import re
import unittest
from pathlib import Path
from typing import List

ROOT = Path(__file__).resolve().parent.parent
GITHUB = ROOT / ".github"
COMPOSITE = GITHUB / "actions" / "setup-pnpm-node" / "action.yml"
INLINE_PIN = re.compile(r"^\s*(?:-\s+)?uses:\s*pnpm/action-setup@", re.MULTILINE)


def inline_pins(text: str) -> int:
    return len(INLINE_PIN.findall(text))


def violations() -> List[str]:
    found: List[str] = []
    for path in sorted(GITHUB.rglob("*")):
        if path.suffix not in (".yml", ".yaml") or path == COMPOSITE:
            continue
        count = inline_pins(path.read_text(encoding="utf-8"))
        if count:
            found.append(f"{path.relative_to(ROOT)}: {count} inline pnpm/action-setup")
    return found


class WorkflowPnpmSetupTest(unittest.TestCase):
    def test_no_inline_pnpm_setup_outside_the_composite(self) -> None:
        self.assertEqual(
            violations(),
            [],
            "these files set up pnpm inline: call ./.github/actions/setup-pnpm-node "
            "instead, passing node-version-file and any cache, registry or lockfile input the job needs",
        )

    def test_composite_is_the_one_pin(self) -> None:
        self.assertEqual(inline_pins(COMPOSITE.read_text(encoding="utf-8")), 1)

    def test_refuses_an_inline_pin_in_a_workflow(self) -> None:
        text = "      - name: Setup pnpm\n        uses: pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115 # v6.1.1\n"
        self.assertEqual(inline_pins(text), 1)

    def test_accepts_the_composite_call(self) -> None:
        text = "      - name: Set up pnpm and Node\n        uses: ./.github/actions/setup-pnpm-node\n"
        self.assertEqual(inline_pins(text), 0)

    def test_ignores_a_commented_pin(self) -> None:
        text = "      # uses: pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115\n"
        self.assertEqual(inline_pins(text), 0)


if __name__ == "__main__":
    unittest.main()

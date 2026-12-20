"""The top-level concurrency block of broker-release-pr.yml must keep every push to main in its own group.

A group keyed on the ref would let a newer push cancel a pending release-merge run, and that run's
tag cut would be lost. The block must key on the run, and never cancel a push run.
"""

from __future__ import annotations

import re
import unittest
from pathlib import Path

WORKFLOW = Path(__file__).resolve().parents[3] / ".github" / "workflows" / "broker-release-pr.yml"


def top_level_concurrency(text: str) -> dict[str, str]:
    """The `group` and `cancel-in-progress` values of the top-level concurrency block."""
    lines = text.splitlines()
    start = next(i for i, line in enumerate(lines) if re.fullmatch(r"concurrency:", line))
    block: dict[str, str] = {}
    for line in lines[start + 1 :]:
        if line and not line.startswith(" "):
            break
        match = re.fullmatch(r"\s+(group|cancel-in-progress):\s*(.+?)\s*", line)
        if match:
            block[match.group(1)] = match.group(2)
    return block


def problems(block: dict[str, str]) -> list[str]:
    found = []
    if "github.run_id" not in block.get("group", ""):
        found.append("the top-level group is not keyed on the run for a push (github.run_id)")
    if "github.ref" in block.get("group", ""):
        found.append("the top-level group is keyed on the ref, so a newer push can cancel a release merge")
    if block.get("cancel-in-progress") != "${{ github.event_name == 'pull_request' }}":
        found.append("cancel-in-progress is not limited to pull requests")
    return found


class ConcurrencyBlockTest(unittest.TestCase):
    def test_block_keeps_each_push_in_its_own_group(self) -> None:
        self.assertEqual(problems(top_level_concurrency(WORKFLOW.read_text(encoding="utf-8"))), [])

    def test_ref_keyed_group_is_refused(self) -> None:
        ref_keyed = {"group": "${{ github.workflow }}-${{ github.ref }}", "cancel-in-progress": "false"}
        self.assertTrue(any("keyed on the ref" in p for p in problems(ref_keyed)))


if __name__ == "__main__":
    unittest.main()

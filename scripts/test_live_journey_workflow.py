"""The live-journey workflow is a landing-only probe: one stage, no tenancy secret, main only, least grant, pinned actions.

Run: python3 -m unittest discover -s scripts -p 'test_live_journey_workflow.py'
Tracked in the workspace issue for the live journey.
"""

from __future__ import annotations

import re
import unittest
from pathlib import Path
from typing import List

ROOT = Path(__file__).resolve().parent.parent
WORKFLOW = ROOT / ".github" / "workflows" / "live-journey.yml"

SHA_PIN = re.compile(r"^\s*(?:-\s*)?uses:\s*\S+@[0-9a-f]{40}\b")
STAGES_FLAG = re.compile(r"--stages(?:\s+|=)(\S+)")
TENANCY_SECRET = re.compile(r"secrets\.LIVE_JOURNEY_(PASSPHRASE|LEASE)\b")
TENANCY_FLAG = re.compile(r"--(passphrase-file|lease)\b")


def lines_of(text: str) -> List[str]:
    return [line for line in text.splitlines() if not re.match(r"^\s*#", line)]


def run_blocks(text: str) -> List[str]:
    """The text of every `run:` step: the inline line, and the block under `run: |` until the next key at its indent."""
    found: List[str] = []
    lines = text.splitlines()
    for i, line in enumerate(lines):
        match = re.match(r"^(\s*)(?:-\s*)?run:\s*(.*)$", line)
        if not match:
            continue
        indent = len(match.group(1))
        body = [match.group(2)]
        for follow in lines[i + 1 :]:
            if follow.strip() == "":
                body.append(follow)
                continue
            if len(follow) - len(follow.lstrip()) <= indent:
                break
            body.append(follow)
        found.append("\n".join(body))
    return found


def violations(text: str) -> List[str]:
    found: List[str] = []
    body = lines_of(text)
    joined = "\n".join(body)
    if not re.search(r"^on:", joined, re.MULTILINE):
        found.append("no `on:` trigger")
    if "workflow_dispatch:" not in joined:
        found.append("no workflow_dispatch trigger")
    crons = re.findall(r"-\s*cron:\s*'([^']+)'", joined)
    if not crons:
        found.append("no schedule")
    for expr in crons:
        first = expr.split()[0]
        if first == "0" or first.startswith("0,") or first.startswith("0-"):
            found.append(f"schedule fires at minute zero: {expr}")
    if not re.search(r"^permissions:\s*\n\s+contents:\s*read\s*$", text, re.MULTILINE):
        found.append("no top-level least grant `permissions: contents: read`")
    if "refs/heads/main" not in joined:
        found.append("the job is not limited to main")
    if not re.search(r"^\s+environment:\s*live-journey\s*$", text, re.MULTILINE):
        found.append("the job does not use the live-journey environment")
    for line in text.splitlines():
        if re.match(r"^\s*(?:-\s*)?uses:", line) and not SHA_PIN.match(line):
            found.append(f"action not pinned by SHA: {line.strip()}")
    for block in run_blocks(text):
        if "${{" in block:
            found.append(f"an expression inside a run line: {block.strip().splitlines()[0]}")
        if TENANCY_FLAG.search(block):
            found.append(f"a tenancy flag in a run line: {block.strip().splitlines()[0]}")
    if TENANCY_SECRET.search(joined):
        found.append("a passphrase or lease secret is referenced")
    selected = [m.strip("'\"") for m in STAGES_FLAG.findall(joined)]
    if selected != ["landing"]:
        found.append(f"the run must select exactly the landing stage; it selects {selected or 'every stage'}")
    return found


class LiveJourneyWorkflow(unittest.TestCase):
    def setUp(self) -> None:
        self.text = WORKFLOW.read_text(encoding="utf-8")

    def test_the_workflow_holds_its_rules(self) -> None:
        self.assertEqual(violations(self.text), [], "live-journey breaks a rule in the brief")

    def test_the_reader_reads_the_workflow(self) -> None:
        self.assertGreaterEqual(len(run_blocks(self.text)), 2)

    def test_the_reader_flags_an_expression_in_a_run_line(self) -> None:
        bad = self.text.replace(
            "python3 -m demo_path_e2e summary",
            "echo ${{ vars.LIVE_JOURNEY_BASE_URL }}; python3 -m demo_path_e2e summary",
            1,
        )
        self.assertTrue(any("expression inside a run line" in v for v in violations(bad)))

    def test_the_reader_flags_an_unpinned_action(self) -> None:
        bad = self.text.replace("actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1", "actions/checkout@v7", 1)
        self.assertTrue(any("not pinned" in v for v in violations(bad)))

    def test_the_reader_flags_a_minute_zero_schedule(self) -> None:
        bad = self.text.replace("'37 */6 * * *'", "'0 */6 * * *'", 1)
        self.assertTrue(any("minute zero" in v for v in violations(bad)))

    def test_the_reader_flags_a_stage_beyond_landing(self) -> None:
        bad = self.text.replace("--stages landing \\", "--stages landing,arrival \\", 1)
        self.assertTrue(any("exactly the landing stage" in v for v in violations(bad)))

    def test_the_reader_flags_a_run_with_no_stage_selector(self) -> None:
        bad = self.text.replace("            --stages landing \\\n", "", 1)
        self.assertTrue(any("exactly the landing stage" in v for v in violations(bad)))

    def test_the_reader_flags_a_passphrase_secret(self) -> None:
        bad = self.text.replace(
            "LIVE_JOURNEY_BASE_URL: ${{ vars.LIVE_JOURNEY_BASE_URL }}",
            "LIVE_JOURNEY_BASE_URL: ${{ vars.LIVE_JOURNEY_BASE_URL }}\n          P: ${{ secrets.LIVE_JOURNEY_PASSPHRASE }}",
            1,
        )
        self.assertTrue(any("passphrase or lease secret" in v for v in violations(bad)))

    def test_the_reader_flags_a_lease_secret(self) -> None:
        bad = self.text.replace(
            "LIVE_JOURNEY_BASE_URL: ${{ vars.LIVE_JOURNEY_BASE_URL }}",
            "LIVE_JOURNEY_BASE_URL: ${{ vars.LIVE_JOURNEY_BASE_URL }}\n          L: ${{ secrets.LIVE_JOURNEY_LEASE }}",
            1,
        )
        self.assertTrue(any("passphrase or lease secret" in v for v in violations(bad)))

    def test_the_reader_flags_a_tenancy_flag(self) -> None:
        bad = self.text.replace(
            "--stages landing \\",
            "--stages landing --lease x \\",
            1,
        )
        self.assertTrue(any("tenancy flag" in v for v in violations(bad)))


if __name__ == "__main__":
    unittest.main()

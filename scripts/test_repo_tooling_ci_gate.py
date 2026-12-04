"""The format-and-lint job runs even when its decision job fails.

Run: python3 -m unittest discover -s scripts -p 'test_repo_tooling_ci_gate.py'
A job that needs `changes` with no job-level `if` is skipped when `changes`
fails, and a skipped job reports as passing for the required check, so the
tests and the secret scan would not run. The job must carry `!cancelled()`,
and its two format and lint steps must be gated on the decision.
"""

from __future__ import annotations

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CI = ROOT / ".github" / "workflows" / "repo-tooling-ci.yml"


def job_block(text: str, job: str) -> str:
    """The text of one job: from its key line to the next job key at two spaces."""
    match = re.search(rf"^  {re.escape(job)}:\n(.*?)(?=^  \S[^\n]*:\n|\Z)", text, re.S | re.M)
    if match is None:
        raise AssertionError(f"job {job} not found")
    return match.group(1)


def step_block(job_text: str, name: str) -> str:
    match = re.search(
        rf"- name: {re.escape(name)}\n(.*?)(?=\n      - name: |\Z)", job_text, re.S
    )
    if match is None:
        raise AssertionError(f"step {name} not found")
    return match.group(1)


class FormatAndLintRunsAfterDecisionFailure(unittest.TestCase):
    def setUp(self) -> None:
        self.text = CI.read_text(encoding="utf-8")
        self.job = job_block(self.text, "format-and-lint")

    def test_job_needs_the_decision(self) -> None:
        self.assertRegex(self.job, r"(?m)^    needs: changes$")

    def test_job_is_not_skipped_when_the_decision_fails(self) -> None:
        self.assertRegex(self.job, r"(?m)^    if: \$\{\{ !cancelled\(\) \}\}$")

    def test_format_and_lint_steps_are_gated_on_the_decision(self) -> None:
        for name in ("Check formatting", "Lint"):
            with self.subTest(step=name):
                step = step_block(self.job, name)
                self.assertIn("needs.changes.result != 'success'", step)
                self.assertIn("needs.changes.outputs.scan == 'true'", step)

    def test_tests_and_secret_scan_are_not_gated(self) -> None:
        for name in ("Root guard tests", "Committed-secret guard"):
            with self.subTest(step=name):
                self.assertNotIn("if:", step_block(self.job, name).split("run:")[0])


if __name__ == "__main__":
    unittest.main()

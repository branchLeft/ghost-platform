"""The two apply jobs refuse to deploy over a newer commit, before anything else.

Run: python3 infra/scripts/test_deploy_order_step.py
The text of each workflow is read, the way test_apply_environment_routing.py reads them.
"""

from __future__ import annotations

import re
import unittest
from pathlib import Path
from typing import List, Tuple

ROOT = Path(__file__).resolve().parent.parent.parent
WORKFLOWS = ROOT / ".github" / "workflows"
STEP_NAME = "Refuse to deploy over a newer commit"
ACTION = "branchLeft/github-workflows/.github/actions/deploy-order@"
# (workflow file, apply job key, the job's displayed name)
APPLY_JOBS: List[Tuple[str, str, str]] = [
    ("infra-hosts-ci.yml", "apply", "Apply (hosts, pulumi up)"),
    ("infra-demo-host-ci.yml", "apply", "Apply (demo host, pulumi up)"),
]


def job_text(source: str, job: str) -> str:
    """The text of one job, from its `  job:` key to the next job key."""
    match = re.search(r"^  %s:\n(.*?)(?=^  [A-Za-z0-9_-]+:\n|\Z)" % re.escape(job), source, re.M | re.S)
    if match is None:
        raise AssertionError("job %r not found" % job)
    return match.group(1)


def first_step(job: str) -> str:
    """The first step's text, from its `- ` line to the next step."""
    steps = job.split("\n    steps:\n", 1)[1]
    starts = [m.start() for m in re.finditer(r"^      - ", steps, re.M)]
    if not starts:
        raise AssertionError("job has no steps")
    end = starts[1] if len(starts) > 1 else len(steps)
    return steps[starts[0] : end]


def job_permissions(job: str) -> List[str]:
    """The keys under the job's own `permissions:` mapping, as written."""
    match = re.search(r"^    permissions:\n((?:      \S.*\n)+)", job, re.M)
    return [line.strip() for line in match.group(1).splitlines()] if match else []


def guard_problems(source: str, job: str, display: str) -> List[str]:
    """Every way the job's guard is wrong; empty when it is right."""
    text = job_text(source, job)
    problems: List[str] = []
    named = "job %r (%s)" % (job, display)
    step = first_step(text)
    if not step.startswith("      - name: %s\n" % STEP_NAME):
        problems.append("%s: the first step is not %r" % (named, STEP_NAME))
    if ACTION not in step:
        problems.append("%s: the first step does not run the deploy-order action" % named)
    if "job-name: '%s'" % display not in step:
        problems.append("%s: job-name is not the job's name" % named)
    permissions = job_permissions(text)
    for scope in ("actions: read", "contents: read"):
        if scope not in permissions:
            problems.append("%s lacks %s" % (named, scope))
    return problems


def without_step(source: str, name: str) -> str:
    """The workflow with one named step removed, for the sabotage case."""
    return re.sub(r"^      - name: %s\n(?:(?!      - ).*\n)*" % re.escape(name), "", source, flags=re.M)


class DeployOrderStepTest(unittest.TestCase):
    def test_each_apply_job_refuses_a_newer_commit_first(self) -> None:
        for filename, job, display in APPLY_JOBS:
            with self.subTest(job=display):
                source = (WORKFLOWS / filename).read_text(encoding="utf-8")
                self.assertEqual(guard_problems(source, job, display), [])

    def test_removing_the_step_names_the_job(self) -> None:
        for filename, job, display in APPLY_JOBS:
            with self.subTest(job=display):
                source = (WORKFLOWS / filename).read_text(encoding="utf-8")
                sabotaged = without_step(source, STEP_NAME)
                self.assertNotEqual(sabotaged, source, "the sabotage removed nothing")
                problems = guard_problems(sabotaged, job, display)
                self.assertTrue(problems, "a job without the step passed")
                self.assertTrue(any(display in p for p in problems), problems)


if __name__ == "__main__":
    unittest.main()

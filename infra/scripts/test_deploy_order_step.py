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


# The demo host has no dispatch: no person can approve its environment, so a rollback of it is
# a revert on main. A dispatch of the hosts workflow plans and applies a named commit on main. Its two
# jobs, the plan and the apply, are the only ones it runs: typecheck is skipped.
CHECKOUT_REF = "          ref: ${{ inputs.commit || github.sha }}"
COMMIT_WITH = "          commit: ${{ inputs.commit }}"
ALLOW_WITH = "          allow-older-commit: ${{ inputs.allow-older-commit }}"
PLAN_IF = (
    "!failure() && !cancelled() && needs.typecheck.result != 'cancelled' && "
    "contains(fromJSON('[\"push\",\"workflow_dispatch\"]'), github.event_name) && "
    "github.ref == 'refs/heads/main'"
)
APPLY_IF = (
    "!failure() && !cancelled() && needs.plan.result == 'success' && "
    "contains(fromJSON('[\"push\",\"workflow_dispatch\"]'), github.event_name) && "
    "github.ref == 'refs/heads/main' && needs.plan.outputs.has_changes != 'false'"
)
DISPATCH_FILES: List[Tuple[str, str, str]] = [
    # (workflow file, plan job's displayed name, apply job's displayed name)
    ("infra-hosts-ci.yml", "Plan (hosts, pulumi preview)", "Apply (hosts, pulumi up)"),
]


def folded_if(job: str) -> str:
    """A job's `if:`, its folded block lines joined with single spaces."""
    match = re.search(r"^    if: >-\n((?:      .*\n)+)", job, re.M)
    if match is None:
        match = re.search(r"^    if: (.+)$", job, re.M)
        return match.group(1).strip() if match else ""
    return " ".join(line.strip() for line in match.group(1).splitlines())


def steps_of(job: str) -> List[str]:
    """Each step's text in a job, from its `- ` line to the next step."""
    body = job.split("\n    steps:\n", 1)[1]
    starts = [m.start() for m in re.finditer(r"^      - ", body, re.M)]
    ends = starts[1:] + [len(body)]
    return [body[s:e] for s, e in zip(starts, ends)]


def checkout_refs(job: str) -> List[str]:
    """The `ref:` line of every checkout step in a job, or '' where it has none."""
    refs = []
    for step in steps_of(job):
        if "uses: actions/checkout@" not in step:
            continue
        match = re.search(r"^          ref: .*$", step, re.M)
        refs.append(match.group(0) if match else "")
    return refs


def run_script_lines(source: str) -> List[str]:
    """Every line of every `run:` script in a workflow, with each block's own lines."""
    lines = source.split("\n")
    out: List[str] = []
    for i, line in enumerate(lines):
        match = re.match(r"^( *)run:(.*)$", line)
        if match is None:
            continue
        indent = len(match.group(1))
        if match.group(2).strip() and not re.match(r"^\s*[|>]", match.group(2)):
            out.append(match.group(2))
        for follower in lines[i + 1 :]:
            if follower.strip() and len(follower) - len(follower.lstrip()) <= indent:
                break
            out.append(follower)
    return out


def dispatch_problems(source: str, plan: str, apply: str) -> List[str]:
    """Every way a hosts workflow's dispatch wiring is wrong. Empty when it is right."""
    problems: List[str] = []
    dispatch = source.split("\n\n# `packages: read`", 1)[0].split("\non:\n", 1)[1]
    if "\n  workflow_dispatch:\n" not in "\n" + dispatch:
        problems.append("no workflow_dispatch trigger")
    commit = dispatch.split("\n      commit:\n", 1)[1].split("\n      allow-older-commit:", 1)[0]
    if "required: true" not in commit or "type: string" not in commit:
        problems.append("the commit input is not a required string")
    allow = dispatch.split("\n      allow-older-commit:\n", 1)[1]
    if "default: false" not in allow or "type: boolean" not in allow:
        problems.append("allow-older-commit does not default to false")
    plan_job = job_text(source, "plan")
    apply_job = job_text(source, "apply")
    if folded_if(plan_job) != PLAN_IF:
        problems.append("the plan condition is not a push to main or a dispatch from main")
    if folded_if(apply_job) != APPLY_IF:
        problems.append("the apply condition is not a push to main or a dispatch from main")
    for name, job in (("plan", plan_job), ("apply", apply_job)):
        refs = checkout_refs(job)
        if not refs:
            problems.append("the %s job has no checkout" % name)
        for ref in refs:
            if ref != CHECKOUT_REF:
                problems.append("a %s checkout does not use the named commit: %r" % (name, ref))
    if plan_job and "if: github.event_name == 'workflow_dispatch'" not in steps_of(plan_job)[0]:
        problems.append("the plan's first step is not a dispatch-only deploy-order step")
    for name, job in (("plan", plan_job), ("apply", apply_job)):
        deploy_order = [s for s in steps_of(job) if STEP_NAME in s]
        if not deploy_order:
            problems.append("the %s job has no deploy-order step" % name)
        for line in (COMMIT_WITH, ALLOW_WITH):
            if not any(line in s for s in deploy_order):
                problems.append("the %s deploy-order step lacks %r" % (name, line.strip()))
    if any("inputs." in line for line in run_script_lines(source)):
        problems.append("an inputs. expression is inside a run script")
    return problems


class DispatchRollbackTest(unittest.TestCase):
    def test_each_hosts_workflow_wires_the_dispatch_correctly(self) -> None:
        for filename, plan, apply in DISPATCH_FILES:
            with self.subTest(workflow=filename):
                source = (WORKFLOWS / filename).read_text(encoding="utf-8")
                self.assertEqual(dispatch_problems(source, "plan", "apply"), [])
                self.assertIn(plan, source)
                self.assertIn(apply, source)

    def test_a_checkout_that_ignores_the_named_commit_is_refused(self) -> None:
        for filename, _, _ in DISPATCH_FILES:
            with self.subTest(workflow=filename):
                source = (WORKFLOWS / filename).read_text(encoding="utf-8")
                sabotaged = source.replace(CHECKOUT_REF, "          ref: ${{ github.sha }}", 1)
                self.assertNotEqual(sabotaged, source, "the sabotage changed nothing")
                self.assertTrue(dispatch_problems(sabotaged, "plan", "apply"), "a checkout on github.sha passed")

    def test_an_apply_that_a_skipped_typecheck_would_skip_is_refused(self) -> None:
        # Without a status function GitHub adds success(), and a dispatch never applies.
        for filename, _, _ in DISPATCH_FILES:
            with self.subTest(workflow=filename):
                source = (WORKFLOWS / filename).read_text(encoding="utf-8")
                sabotaged = source.replace(
                    "      !failure() && !cancelled() && needs.plan.result", "      needs.plan.result", 1
                )
                self.assertNotEqual(sabotaged, source, "the sabotage removed nothing")
                self.assertIn(
                    "the apply condition is not a push to main or a dispatch from main",
                    dispatch_problems(sabotaged, "plan", "apply"),
                )

    def test_a_plan_that_a_cancelled_run_would_still_start_is_refused(self) -> None:
        for filename, _, _ in DISPATCH_FILES:
            with self.subTest(workflow=filename):
                source = (WORKFLOWS / filename).read_text(encoding="utf-8")
                sabotaged = source.replace("      !failure() && !cancelled() && needs.typecheck", "      always() && needs.typecheck", 1)
                self.assertNotEqual(sabotaged, source, "the sabotage changed nothing")
                self.assertIn(
                    "the plan condition is not a push to main or a dispatch from main",
                    dispatch_problems(sabotaged, "plan", "apply"),
                )

    def test_a_plan_after_a_typecheck_that_timed_out_is_refused(self) -> None:
        # A job that times out is cancelled while its run is not, so cancelled() misses it.
        for filename, _, _ in DISPATCH_FILES:
            with self.subTest(workflow=filename):
                source = (WORKFLOWS / filename).read_text(encoding="utf-8")
                sabotaged = source.replace(" && needs.typecheck.result != 'cancelled'", "", 1)
                self.assertNotEqual(sabotaged, source, "the sabotage removed nothing")
                self.assertIn(
                    "the plan condition is not a push to main or a dispatch from main",
                    dispatch_problems(sabotaged, "plan", "apply"),
                )

    def test_the_demo_host_has_no_dispatch(self) -> None:
        source = (WORKFLOWS / "infra-demo-host-ci.yml").read_text(encoding="utf-8")
        self.assertNotIn("workflow_dispatch", source)

    def test_an_input_missing_from_the_deploy_order_step_is_refused(self) -> None:
        for filename, _, _ in DISPATCH_FILES:
            with self.subTest(workflow=filename):
                source = (WORKFLOWS / filename).read_text(encoding="utf-8")
                sabotaged = source.replace(COMMIT_WITH + "\n", "", 1)
                self.assertNotEqual(sabotaged, source, "the sabotage removed nothing")
                self.assertTrue(dispatch_problems(sabotaged, "plan", "apply"), "a step without the commit passed")

    def test_an_input_interpolated_into_a_run_script_is_refused(self) -> None:
        for filename, _, _ in DISPATCH_FILES:
            with self.subTest(workflow=filename):
                source = (WORKFLOWS / filename).read_text(encoding="utf-8")
                sabotaged = source.replace(
                    "          checked_out=$(git rev-parse HEAD)\n",
                    "          echo ${{ inputs.commit }}\n          checked_out=$(git rev-parse HEAD)\n",
                    1,
                )
                self.assertNotEqual(sabotaged, source, "the sabotage changed nothing")
                self.assertTrue(dispatch_problems(sabotaged, "plan", "apply"), "a run script with inputs passed")


if __name__ == "__main__":
    unittest.main()

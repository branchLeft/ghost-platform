#!/usr/bin/env python3
"""Pin tests for .github/workflows/pulumi-drift-check.yml, read as parsed YAML.

Each stack's drift job holds what its plan job holds and nothing more, writes nothing, and
sits in a concurrency group of its own. See pulumi_drift_verdict.md.

Needs PyYAML (the repo-tooling job installs it before running this file).
Run: python3 -m unittest discover -s scripts -p 'test_pulumi_drift_check_workflow.py'
"""

from __future__ import annotations

import copy
import functools
import unittest
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml

import pulumi_drift_verdict as verdict

ROOT = Path(__file__).resolve().parent.parent
WORKFLOWS = ROOT / ".github" / "workflows"
DRIFT = WORKFLOWS / "pulumi-drift-check.yml"

Mapping = dict[str, Any]


@dataclass(frozen=True)
class Stack:
    """A stack's drift job and the workflow whose plan and apply jobs it is pinned to."""

    workflow: str
    plan: str
    apply: str
    environment: str
    group: str
    apply_group: str


# The drift job of each stack (its key in `jobs` is the stack's name), and its plan and apply
# jobs. The apply group is the one the apply job holds in its workflow.
STACKS = {
    "hosts": Stack(
        "infra-hosts-ci.yml", "plan", "apply", "hosts-plan", "pulumi-drift-hosts", "pulumi-platform-hosts-deploy"
    ),
    "demo-host": Stack(
        "infra-demo-host-ci.yml",
        "plan",
        "apply",
        "demo-host-plan",
        "pulumi-drift-demo-host",
        "pulumi-demo-host-deploy",
    ),
}
MAIN_ONLY = "github.ref == 'refs/heads/main'"
SHARED_INFRA_CRON_FIELDS = ["23", "4"]
LOCAL_ACTION_PREFIX = "./.github/actions/"
# What must never run in a drift job: each writes state, config or a resource, or reaches
# beyond what a read needs.
FORBIDDEN_COMMANDS = (
    "pulumi up",
    "pulumi destroy",
    "pulumi refresh",
    "pulumi import",
    "pulumi cancel",
    "pulumi state",
    "pulumi stack init",
    "pulumi stack import",
    "pulumi stack rm",
    "pulumi config set",
    "pulumi login",
    "gh issue",
    "gh workflow",
    "gh api",
)


def load(text: str) -> Mapping:
    """A workflow, parsed. YAML 1.1 reads the bare key `on` as `True`; it is renamed back."""
    parsed = yaml.safe_load(text)
    assert isinstance(parsed, dict)  # noqa: S101
    return {("on" if key is True else str(key)): value for key, value in parsed.items()}


def load_file(name: str) -> Mapping:
    return load((WORKFLOWS / name).read_text(encoding="utf-8"))


def run_text(job: Mapping) -> str:
    return "\n".join(str(step.get("run", "")) for step in job["steps"])


def groups_of(workflow: Mapping) -> set[str]:
    """Every concurrency group a workflow names, at its top level or on a job."""
    found: set[str] = set()
    for holder in (workflow, *workflow.get("jobs", {}).values()):
        concurrency = holder.get("concurrency")
        if isinstance(concurrency, dict):
            found.add(str(concurrency.get("group")))
        elif isinstance(concurrency, str):
            found.add(concurrency)
    return found


@functools.cache
def other_groups() -> frozenset[str]:
    """The groups of every other workflow in the repository: applies, plans and every other
    job. No drift job may be in any of them."""
    found: set[str] = set()
    for path in sorted(WORKFLOWS.glob("*.yml")):
        if path != DRIFT:
            found |= groups_of(load(path.read_text(encoding="utf-8")))
    return frozenset(found)


def step_named(job: Mapping, name: str) -> list[Mapping]:
    return [step for step in job["steps"] if step.get("name") == name]


def secret_entries(env: Mapping | None) -> set[tuple[str, str]]:
    """The (name, secret reference) entries of one env mapping."""
    return {(name, str(value)) for name, value in (env or {}).items() if "secrets." in str(value)}


def secret_env(job: Mapping) -> set[tuple[str, str]]:
    """Every secret entry the job or any of its steps can see."""
    return secret_entries(job.get("env")) | {entry for step in job.get("steps", []) for entry in secret_entries(step.get("env"))}


def pulumi_steps(job: Mapping) -> list[Mapping]:
    """The steps that run the pulumi CLI."""
    return [step for step in job["steps"] if "pulumi " in str(step.get("run", ""))]


def env_holding(job: Mapping, name: str) -> dict:
    """The env mapping of the first pulumi step of the job that sets NAME."""
    for step in pulumi_steps(job):
        if name in (step.get("env") or {}):
            return step["env"]
    raise KeyError(name)


def problems(drift: Mapping, plans: dict[str, Mapping], others: frozenset[str] | set[str] | None = None) -> list[str]:
    """Every way the drift workflow is looser than the plan jobs it is pinned to."""
    found: list[str] = []
    others = other_groups() if others is None else others
    jobs = drift["jobs"]
    if sorted(jobs) != sorted([*STACKS, "guard", "overview"]):
        found.append(f"jobs are {sorted(jobs)}")
    own = [str(job["concurrency"]["group"]) for name, job in jobs.items() if name in STACKS and "concurrency" in job]
    if len(set(own)) != len(own):
        found.append("two drift jobs share a concurrency group")
    guard = jobs.get("guard", {})
    if guard.get("permissions") != {"contents": "read", "actions": "read"}:
        found.append("guard: permissions are not read-only contents and actions")
    if "environment" in guard or "secrets." in yaml.safe_dump(guard).replace("github.token", ""):
        found.append("guard: holds an environment or a secret")
    for name, job in jobs.items():
        if name != "guard" and "actions" in (job.get("permissions") or {}):
            found.append(f"job {name}: holds the actions permission, which only the guard needs")
    triggers = drift["on"]
    if sorted(triggers) != ["schedule", "workflow_dispatch"]:
        found.append(f"triggers are {sorted(triggers)}")
    if drift.get("permissions") != {"contents": "read", "packages": "read"}:
        found.append("the default token is not read-only contents and packages")
    if "concurrency" in drift:
        found.append("a top-level concurrency group would queue the stack jobs on one another")
    for stack, shape in STACKS.items():
        if stack not in jobs:
            continue
        job, plan = jobs[stack], plans[stack]["jobs"][shape.plan]
        where = f"job {stack}"
        if job.get("environment") != plan["environment"]:
            found.append(f"{where}: environment is not the plan job's {plan['environment']}")
        # Each pulumi step must hold the plan's full credential set, and the job itself none at job level.
        full = set().union(*(secret_entries(step.get("env")) for step in pulumi_steps(plan)))
        if secret_entries(job.get("env")) != secret_entries(plan.get("env")) or any(
            secret_entries(step.get("env")) != full for step in pulumi_steps(job)
        ):
            found.append(f"{where}: pulumi steps do not hold the plan job's credentials, credential for credential")
        if job.get("defaults") != plan["defaults"]:
            found.append(f"{where}: working directory is not the plan job's")
        # GitHub keeps one pending run per group and replaces an older pending run with a newer
        # one, so a check in an apply's group could cancel a pending apply. Its group is its own.
        concurrency = job.get("concurrency", {})
        if concurrency != {"group": shape.group, "cancel-in-progress": False}:
            found.append(f"{where}: concurrency is not its own group {shape.group}, never cancelling")
        if str(concurrency.get("group")) in others:
            found.append(f"{where}: shares a group with another workflow's job, so it could cancel a pending run")
        if f"needs.guard.outputs.{verdict.output_key(stack)} == 'proceed'" not in str(job.get("if", "")) or job.get(
            "needs"
        ) != ["guard"]:
            found.append(f"{where}: does not wait for the guard's proceed")
        if job.get("permissions") != {"contents": "read", "packages": "read"}:
            found.append(f"{where}: permissions are not read-only contents and packages")
        condition = " ".join(str(job.get("if", "")).split())
        if MAIN_ONLY not in [part.strip() for part in condition.split("&&")] or "||" in condition:
            found.append(f"{where}: not limited to main")
        text = run_text(job)
        for command in FORBIDDEN_COMMANDS:
            if command in text:
                found.append(f"{where}: runs `{command}`")
        # Each preview must refresh. The only one that does not is the plan saved without a
        # refresh, after a refused first, which writes no state either.
        previews = [
            str(step["run"]).replace("\\\n", " ").split("pulumi preview", 2)[1]
            for step in job["steps"]
            if "pulumi preview" in str(step.get("run", ""))
        ]
        if len(previews) != 2 or any("--refresh" not in first for first in previews):
            found.append(f"{where}: a pulumi preview without --refresh")
        for label in ("Install Pulumi CLI", "Set up pnpm and Node", "Install dependencies"):
            if step_named(job, label) != step_named(plan, label):
                found.append(f"{where}: step `{label}` is not the plan job's")
        gate = [s for s in job["steps"] if s.get("id") == "noop"]
        plan_gate = [s for s in plan["steps"] if s.get("id") == "noop"]
        if len(gate) != 1 or gate[0]["uses"] != plan_gate[0]["uses"]:
            found.append(f"{where}: plan-has-changes is not the plan job's pinned action")
        if not job.get("timeout-minutes"):
            found.append(f"{where}: no timeout")
    overview = jobs.get("overview", {})
    if overview.get("permissions") != {"contents": "read"}:
        found.append("overview: permissions are not read-only contents")
    if "environment" in overview or "secrets." in yaml.safe_dump(overview):
        found.append("overview: holds an environment or a secret")
    if sorted(overview.get("needs", [])) != sorted([*STACKS, "guard"]):
        found.append("overview: does not need every stack job and the guard")
    if "always()" not in str(overview.get("if", "")):
        found.append("overview: does not run after a failed stack job")
    for name, job in jobs.items():
        if "issues" in (job.get("permissions") or {}):
            found.append(f"job {name}: has an issues permission")
        for step in job.get("steps", []):
            uses = str(step.get("uses", ""))
            if uses and not uses.startswith(LOCAL_ACTION_PREFIX) and not _full_sha(uses):
                found.append(f"job {name}: {uses} is not pinned by a full commit id")
    return found


def _full_sha(uses: str) -> bool:
    _, _, ref = uses.partition("@")
    return len(ref) == 40 and all(c in "0123456789abcdef" for c in ref)


def parsed() -> tuple[Mapping, dict[str, Mapping]]:
    return load(DRIFT.read_text(encoding="utf-8")), {stack: load_file(shape.workflow) for stack, shape in STACKS.items()}


class DriftWorkflowTests(unittest.TestCase):
    def setUp(self) -> None:
        self.drift, self.plans = parsed()

    def test_it_has_no_problem(self) -> None:
        self.assertEqual(problems(self.drift, self.plans), [])

    def test_it_runs_nightly_and_not_in_the_slot_shared_infra_uses(self) -> None:
        # The organisation's 20 CI runners are one pool: shared-infra's check runs at 04:23 UTC.
        mine = self.drift["on"]["schedule"]
        self.assertEqual(len(mine), 1)
        fields = mine[0]["cron"].split()
        self.assertEqual(fields[2:], ["*", "*", "*"])
        self.assertNotEqual(fields[:2], SHARED_INFRA_CRON_FIELDS)
        self.assertNotEqual(fields[1], SHARED_INFRA_CRON_FIELDS[1])

    def test_no_stack_job_names_an_apply_environment(self) -> None:
        for stack, shape in STACKS.items():
            environment = str(self.drift["jobs"][stack]["environment"])
            with self.subTest(stack=stack):
                self.assertEqual(environment, shape.environment)
                self.assertTrue(environment.endswith("-plan"), environment)
                self.assertNotIn("production", environment)
                self.assertNotEqual(environment, str(self.plans[stack]["jobs"][shape.apply].get("environment")))

    def test_every_stack_with_a_plan_job_is_covered(self) -> None:
        # A new workflow that plans a Pulumi stack must be added here or the check is silent
        # about it: read every workflow for a job that runs `pulumi preview` and `pulumi up`.
        applying: set[str] = set()
        for path in sorted(WORKFLOWS.glob("*.yml")):
            workflow = load(path.read_text(encoding="utf-8"))
            if path != DRIFT and any("pulumi up" in run_text(job) for job in workflow["jobs"].values() if "steps" in job):
                applying.add(path.name)
        self.assertEqual(applying, {shape.workflow for shape in STACKS.values()})

    def test_each_drift_group_is_its_own_plain_literal_and_in_no_other_workflow(self) -> None:
        groups = other_groups()
        # The control: the set read here holds the groups the applies use, so "not in it" is
        # a statement about something.
        for shape in STACKS.values():
            self.assertIn(shape.apply_group, groups)
        for stack, shape in STACKS.items():
            group = self.drift["jobs"][stack]["concurrency"]["group"]
            with self.subTest(stack=stack):
                self.assertEqual(group, shape.group)
                self.assertNotIn("${{", group)
                self.assertNotIn(group, groups)
                self.assertEqual(self.plans[stack]["jobs"][shape.apply]["concurrency"]["group"], shape.apply_group)
                self.assertNotEqual(group, shape.apply_group)

    def test_the_guard_is_the_first_thing_every_stack_job_waits_for(self) -> None:
        for stack in STACKS:
            with self.subTest(stack=stack):
                self.assertEqual(self.drift["jobs"][stack]["needs"], ["guard"])

    def test_the_guard_watches_the_apply_jobs_by_the_names_the_workflows_give_them(self) -> None:
        # A job renamed in its workflow would otherwise leave the guard waiting for a name that
        # no longer exists, and every stack would read as nothing in flight.
        self.assertEqual(sorted(verdict.WATCHED), sorted(STACKS))
        for stack, shape in STACKS.items():
            with self.subTest(stack=stack):
                self.assertEqual(verdict.WATCHED[stack].workflow, shape.workflow)
                self.assertEqual(verdict.WATCHED[stack].job, self.plans[stack]["jobs"][shape.apply]["name"])

    def test_the_guard_reads_every_stack_and_the_overview_names_every_stack(self) -> None:
        guard_text = run_text(self.drift["jobs"]["guard"])
        overview_text = run_text(self.drift["jobs"]["overview"])
        for stack in STACKS:
            with self.subTest(stack=stack):
                self.assertIn(f"--stack {stack}", guard_text)
                self.assertIn(f"--stack {stack}", overview_text)

    def test_the_guard_outputs_are_the_ones_the_stack_jobs_and_the_overview_read(self) -> None:
        outputs = set(self.drift["jobs"]["guard"]["outputs"])
        for stack in STACKS:
            key = verdict.output_key(stack)
            with self.subTest(stack=stack):
                self.assertLessEqual({key, f"{key}_run"}, outputs)
                env = self.drift["jobs"]["overview"]["env"]
                self.assertIn(f"needs.guard.outputs.{key}_run }}", env[f"{key.upper()}_DEFERRED"])
                self.assertIn(f"needs.guard.outputs.{key} }}", env[f"{key.upper()}_GUARD"])

    def test_the_workflow_and_the_script_are_owned_by_the_owner(self) -> None:
        lines = [
            line.split() for line in (ROOT / ".github" / "CODEOWNERS").read_text(encoding="utf-8").splitlines() if line.strip()
        ]
        for path in ("/.github/workflows/pulumi-drift-check.yml", "/scripts/pulumi_drift_verdict.py"):
            with self.subTest(path=path):
                self.assertEqual([row for row in lines if row[0] == path], [[path, "@branchLeft/branchleft-admin"]])


Change = Callable[[Mapping], None]


class SabotageTests(unittest.TestCase):
    """The control of the pins above: each loosening, made for each stack in turn, is found by
    the problem it names."""

    def setUp(self) -> None:
        self.drift, self.plans = parsed()

    def mutate(self, change: Change, others: frozenset[str] | set[str] | None = None) -> list[str]:
        drift = copy.deepcopy(self.drift)
        change(drift)
        return problems(drift, self.plans, others)

    def assertFound(self, change: Change, fragment: str, others: frozenset[str] | set[str] | None = None) -> None:
        found = self.mutate(change, others)
        self.assertTrue(any(fragment in line for line in found), f"{fragment!r} not in {found}")

    def each_stack(self, make: Callable[[str], Change], fragment: str) -> None:
        for stack in STACKS:
            with self.subTest(stack=stack):
                self.assertFound(make(stack), fragment)

    def test_an_apply_environment(self) -> None:
        for stack, apply_environment in (("hosts", "production"), ("demo-host", "production-demo-host")):
            with self.subTest(stack=stack):
                self.assertFound(lambda d, s=stack, e=apply_environment: d["jobs"][s].update(environment=e), "environment is not")

    def test_a_credential_the_plan_job_lacks(self) -> None:
        self.each_stack(lambda s: lambda d: d["jobs"][s]["env"].update(EXTRA="${{ secrets.X }}"), "credential for credential")

    def test_a_missing_credential(self) -> None:
        self.each_stack(lambda s: lambda d: env_holding(d["jobs"][s], "HCLOUD_TOKEN").pop("HCLOUD_TOKEN"), "credential for credential")

    def test_a_drift_job_put_back_in_its_apply_group(self) -> None:
        # The loosening the first review of the sibling check found: in an apply's group a check
        # replaces a pending apply. Each stack is put back in turn.
        for stack, shape in STACKS.items():
            with self.subTest(stack=stack):
                self.assertFound(
                    lambda d, s=stack, g=shape.apply_group: d["jobs"][s]["concurrency"].update(group=g),
                    "shares a group with another workflow's job, so it could cancel a pending run",
                )
                self.assertFound(
                    lambda d, s=stack, g=shape.apply_group: d["jobs"][s]["concurrency"].update(group=g),
                    "is not its own group",
                )

    def test_a_drift_job_in_the_other_stacks_apply_group(self) -> None:
        for stack in STACKS:
            other = next(shape for name, shape in STACKS.items() if name != stack)
            with self.subTest(stack=stack):
                self.assertFound(
                    lambda d, s=stack, g=other.apply_group: d["jobs"][s]["concurrency"].update(group=g),
                    "shares a group with another workflow's job",
                )

    def test_a_drift_job_in_a_group_of_any_other_workflow(self) -> None:
        # The set of other groups is every group in every other workflow, so the check is not
        # limited to the two applies: any group named there is refused.
        borrowed = "a-group-some-other-workflow-holds"
        for stack in STACKS:
            with self.subTest(stack=stack):
                self.assertFound(
                    lambda d, s=stack: d["jobs"][s]["concurrency"].update(group=borrowed),
                    "shares a group with another workflow's job",
                    {borrowed},
                )

    def test_two_drift_jobs_in_one_group(self) -> None:
        self.assertFound(
            lambda d: d["jobs"]["demo-host"]["concurrency"].update(group="pulumi-drift-hosts"),
            "two drift jobs share a concurrency group",
        )

    def test_a_stack_job_that_does_not_wait_for_the_guard(self) -> None:
        self.each_stack(lambda s: lambda d: d["jobs"][s].pop("needs"), "does not wait for the guard")

    def test_a_stack_job_that_does_not_read_the_guards_answer(self) -> None:
        self.each_stack(
            lambda s: lambda d: d["jobs"][s].update({"if": "github.ref == 'refs/heads/main'"}), "does not wait for the guard"
        )

    def test_a_guard_with_a_write_permission_or_an_environment_or_a_secret(self) -> None:
        self.assertFound(lambda d: d["jobs"]["guard"]["permissions"].update(issues="write"), "guard: permissions")
        self.assertFound(lambda d: d["jobs"]["guard"]["permissions"].update(packages="read"), "guard: permissions")
        self.assertFound(lambda d: d["jobs"]["guard"]["permissions"].pop("actions"), "guard: permissions")
        self.assertFound(lambda d: d["jobs"]["guard"].update(environment="hosts-plan"), "guard: holds")
        self.assertFound(
            lambda d: d["jobs"]["guard"]["steps"][-1]["env"].update(TOKEN="${{ secrets.HCLOUD_TOKEN_ESTATE }}"), "guard: holds"
        )

    def test_the_actions_permission_on_a_job_that_is_not_the_guard(self) -> None:
        self.each_stack(
            lambda s: lambda d: d["jobs"][s]["permissions"].update(actions="read"), "holds the actions permission"
        )

    def test_a_cancelling_group(self) -> None:
        self.each_stack(lambda s: lambda d: d["jobs"][s]["concurrency"].update({"cancel-in-progress": True}), "never cancelling")

    def test_an_issue_permission(self) -> None:
        self.assertFound(lambda d: d["jobs"]["overview"]["permissions"].update(issues="write"), "issues permission")

    def test_a_write_permission_on_a_stack_job(self) -> None:
        self.each_stack(lambda s: lambda d: d["jobs"][s]["permissions"].update(contents="write"), "permissions are not")

    def test_an_unpinned_action(self) -> None:
        self.each_stack(
            lambda s: lambda d: d["jobs"][s]["steps"][0].update(uses="actions/checkout@v7"), "not pinned by a full commit id"
        )

    def test_a_preview_without_refresh(self) -> None:
        def make(stack: str) -> Change:
            def change(d: Mapping) -> None:
                step = next(s for s in d["jobs"][stack]["steps"] if s.get("id") == "preview")
                step["run"] = "pulumi preview --stack production --json > preview.json"

            return change

        self.each_stack(make, "without --refresh")

    def test_an_apply_step(self) -> None:
        self.each_stack(
            lambda s: lambda d: d["jobs"][s]["steps"].append({"name": "Apply", "run": "pulumi up --stack production --yes"}),
            "runs `pulumi up`",
        )

    def test_a_stack_init(self) -> None:
        self.each_stack(
            lambda s: lambda d: d["jobs"][s]["steps"].append({"name": "Open", "run": "pulumi stack init production"}),
            "runs `pulumi stack init`",
        )

    def test_a_job_that_runs_off_main(self) -> None:
        self.each_stack(lambda s: lambda d: d["jobs"][s].update({"if": "true"}), "not limited to main")

    def test_a_trigger_from_a_push(self) -> None:
        self.assertFound(lambda d: d["on"].update(push={"branches": ["main"]}), "triggers are")

    def test_a_top_level_group(self) -> None:
        self.assertFound(lambda d: d.update(concurrency={"group": "x"}), "top-level concurrency")

    def test_an_overview_that_skips_a_stack(self) -> None:
        self.assertFound(lambda d: d["jobs"]["overview"].update(needs=["hosts"]), "every stack job and the guard")

    def test_an_overview_that_does_not_run_after_a_failure(self) -> None:
        self.assertFound(lambda d: d["jobs"]["overview"].pop("if"), "after a failed stack job")

    def test_a_changed_pulumi_version(self) -> None:
        def make(stack: str) -> Change:
            def change(d: Mapping) -> None:
                step = next(s for s in d["jobs"][stack]["steps"] if s.get("name") == "Install Pulumi CLI")
                step["with"] = {"pulumi-version": "3.0.0"}

            return change

        self.each_stack(make, "Install Pulumi CLI")

    def test_a_changed_plan_has_changes_pin(self) -> None:
        def make(stack: str) -> Change:
            def change(d: Mapping) -> None:
                step = next(s for s in d["jobs"][stack]["steps"] if s.get("id") == "noop")
                step["uses"] = "branchLeft/github-workflows/.github/actions/plan-has-changes@" + "0" * 40

            return change

        self.each_stack(make, "plan-has-changes is not the plan job's pinned action")

    def test_a_different_working_directory(self) -> None:
        self.each_stack(
            lambda s: lambda d: d["jobs"][s]["defaults"]["run"].update({"working-directory": "infra"}),
            "working directory is not the plan job's",
        )


class ReaderTests(unittest.TestCase):
    def test_the_reader_finds_the_groups_of_the_other_workflows(self) -> None:
        groups = other_groups()
        self.assertGreater(len(groups), 10)
        self.assertNotIn("pulumi-drift-hosts", groups)

    def test_a_group_written_as_a_bare_string_is_read(self) -> None:
        workflow = {"concurrency": "bare", "jobs": {"a": {"concurrency": {"group": "g"}}, "b": {}}}
        self.assertEqual(groups_of(workflow), {"bare", "g"})


if __name__ == "__main__":
    unittest.main()

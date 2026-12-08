#!/usr/bin/env python3
"""Judge the nightly Pulumi drift check: the guard, one stack's verdict, the overview.

Run by .github/workflows/pulumi-drift-check.yml. See pulumi_drift_verdict.md.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

CLEAN = "CLEAN"
DRIFT = "DRIFT"
UNREADABLE = "UNREADABLE"
SKIPPED = "SKIPPED"
# What does not make the run red: a stack that is clean, or one deferred to an apply in flight.
NOT_RED = frozenset({CLEAN, SKIPPED})

# Operations a preview lists that change nothing. `read` is how a StackReference
# appears, and `refresh` is what a refresh step is called; whether a refreshed
# resource that did change also lists an update is settled by plan-has-changes,
# which decides CLEAN, so these two only keep a clean stack from being counted
# as changed.
UNCHANGING_OPS = frozenset({"same", "read", "refresh"})

# The one hash of nothing (sha256 of empty input): a state export that printed
# nothing, so it is no fingerprint.
EMPTY_INPUT_HASH = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
HASH_PATTERN = re.compile(r"^[0-9a-f]{64}$")
OP_PATTERN = re.compile(r"^[a-z][a-z-]{0,31}$")
STACK_PATTERN = re.compile(r"^[a-z][a-z0-9-]{0,31}$")
COUNTS_PATTERN = re.compile(r"^(none|[a-z][a-z-]*=[0-9]+( [a-z][a-z-]*=[0-9]+)*)$")
RESOURCES_PATTERN = re.compile(r"^[0-9]{1,6}$")
REPO_PATTERN = re.compile(r"^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$")
DEFERRED_PATTERN = re.compile(r"^([a-z-]+\.yml):([0-9]{1,15})$")
JOB_RESULTS = frozenset({"success", "failure", "cancelled", "skipped"})
OTHER_OP = "other"
ANSI_PATTERN = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
SUMMARY_LIMIT = 120

# Reasons are fixed text, except the one error diagnostic's first line below,
# which is cleaned (see summary_line). Nothing else read from the preview, the
# state or the environment is ever copied into a reason.
REASON_PREVIEW_FAILED = "the preview did not succeed"
REASON_PREVIEW_UNREADABLE = "the preview output is missing or not a preview"
REASON_PREVIEW_ERROR = "the preview reported an error diagnostic"
REASON_NO_FINGERPRINT = "the state could not be fingerprinted before and after the preview"
REASON_STATE_CHANGED = "the state changed while the check ran, so its answer is not trusted"
REASON_NO_VERDICT = "plan-has-changes gave no verdict"
REASON_CLEAN = "the refreshed preview changes nothing"
REASON_STEPS = "the refreshed preview lists changes"
REASON_NO_STEPS = (
    "plan-has-changes says changes, but no resource step changes: "
    "outputs differ or the plan shape was not understood"
)
REASON_CONTRADICTION = "plan-has-changes says clean, but the preview lists changes"
REASON_JOB = "the drift job gave no verdict"
REASON_GUARD_UNREADABLE = "the Actions API could not be read, so an apply in flight could not be ruled out"
REASON_GUARD_MISSING = "the guard gave no answer"

# What the guard reads: for each stack, the workflow that applies it and the `name:` of that
# workflow's apply job. scripts/test_pulumi_drift_check_workflow.py pins both to the workflows.
PUSH_EVENT = "push"
# Every state a run can be in before it is completed. The runs API lists a run just after a
# push as `requested` or `pending`, before it is `queued`: leaving those two out would let the
# guard proceed in that window.
ACTIVE_STATUSES = ("queued", "in_progress", "waiting", "pending", "requested")
PROCEED = "proceed"
DEFER = "skipped"
UNREAD = "unreadable"


@dataclass(frozen=True)
class Watch:
    """The workflow that applies a stack, and the name of its apply job."""

    workflow: str
    job: str


WATCHED: dict[str, Watch] = {
    "hosts": Watch("infra-hosts-ci.yml", "Apply (hosts, pulumi up)"),
    "demo-host": Watch("infra-demo-host-ci.yml", "Apply (demo host, pulumi up)"),
}
STACKS = tuple(WATCHED)


@dataclass(frozen=True)
class Verdict:
    verdict: str
    reason: str
    counts: dict[str, int]
    resources: int = 0


def summary_line(message: object) -> str:
    """The first line of a diagnostic's message, cleaned to plain printable text.

    Only the first line (the summary) is kept, escape codes are dropped, anything but
    printable ASCII and anything that could break a table or a link becomes `?`, and it
    is cut at 120 characters.
    """
    if not isinstance(message, str):
        return "no message"
    for line in ANSI_PATTERN.sub("", message).splitlines():
        line = line.strip()
        if line:
            cleaned = "".join(c if " " <= c <= "~" and c not in "|`<>[]\\$&" else "?" for c in line)
            return cleaned[:SUMMARY_LIMIT]
    return "no message"


def error_summary(preview: object) -> str | None:
    """The cleaned first line of the first `error` diagnostic of a preview, if it has one."""
    if not isinstance(preview, dict):
        return None
    diagnostics = preview.get("diagnostics")
    if not isinstance(diagnostics, list):
        return None
    for diagnostic in diagnostics:
        if isinstance(diagnostic, dict) and diagnostic.get("severity") == "error":
            return summary_line(diagnostic.get("message"))
    return None


def count_steps(preview: object) -> tuple[dict[str, int], int] | None:
    """Count the preview's steps by operation, leaving `same` out, and the resources they
    change; None if it is no preview.

    An operation name that is not plain lowercase letters and dashes is counted as `other`,
    so no text from the preview reaches a summary. The resources are counted by distinct
    URN, so a replacement (several steps for one URN) is one resource; a changing step with
    no URN of its own counts as one resource. A URN is only counted here, never kept.
    """
    if not isinstance(preview, dict):
        return None
    steps = preview.get("steps")
    if not isinstance(steps, list):
        return None
    counts: dict[str, int] = {}
    changed: set[str] = set()
    unnamed = 0
    for step in steps:
        if not isinstance(step, dict):
            return None
        op = step.get("op")
        if not isinstance(op, str):
            return None
        if op == "same":
            continue
        name = op if OP_PATTERN.match(op) else OTHER_OP
        counts[name] = counts.get(name, 0) + 1
        if name in UNCHANGING_OPS:
            continue
        urn = step.get("urn")
        if isinstance(urn, str) and urn:
            changed.add(urn)
        else:
            unnamed += 1
    return counts, len(changed) + unnamed


def changing(counts: dict[str, int]) -> int:
    return sum(n for op, n in counts.items() if op not in UNCHANGING_OPS)


def format_counts(counts: dict[str, int]) -> str:
    if not counts:
        return "none"
    return " ".join(f"{op}={counts[op]}" for op in sorted(counts))


def valid_fingerprint(value: str) -> bool:
    return bool(HASH_PATTERN.match(value)) and value != EMPTY_INPUT_HASH


def decide(
    preview_outcome: str,
    preview_text: str | None,
    has_changes: str,
    state_before: str,
    state_after: str,
) -> Verdict:
    """The verdict. Only a preview that succeeded, parsed, reported no error, left the state
    as it found it, and that plan-has-changes calls wholly unchanged is CLEAN; every other
    path is red."""
    if preview_outcome != "success":
        return Verdict(UNREADABLE, REASON_PREVIEW_FAILED, {})
    parsed: object = None
    if preview_text:
        try:
            parsed = json.loads(preview_text)
        except (ValueError, RecursionError):
            parsed = None
    found = count_steps(parsed)
    if found is None:
        return Verdict(UNREADABLE, REASON_PREVIEW_UNREADABLE, {})
    counts, resources = found
    error = error_summary(parsed)
    if error is not None:
        return Verdict(UNREADABLE, f"{REASON_PREVIEW_ERROR}: {error}", counts, resources)
    if not (valid_fingerprint(state_before) and valid_fingerprint(state_after)):
        return Verdict(UNREADABLE, REASON_NO_FINGERPRINT, counts, resources)
    if state_before != state_after:
        return Verdict(UNREADABLE, REASON_STATE_CHANGED, counts, resources)
    if has_changes == "false":
        if changing(counts) == 0:
            return Verdict(CLEAN, REASON_CLEAN, counts, resources)
        return Verdict(DRIFT, REASON_CONTRADICTION, counts, resources)
    if has_changes == "true":
        if changing(counts) > 0:
            return Verdict(DRIFT, REASON_STEPS, counts, resources)
        return Verdict(DRIFT, REASON_NO_STEPS, counts, resources)
    return Verdict(UNREADABLE, REASON_NO_VERDICT, counts, resources)


# The guard: is an apply of this stack queued, waiting or running?


@dataclass(frozen=True)
class ActiveRun:
    """A run of a workflow that is not completed, with each job's status."""

    workflow: str
    run_id: int
    jobs: tuple[tuple[str, str], ...]


@dataclass(frozen=True)
class Guard:
    state: str
    workflow: str = ""
    run_id: int = 0


def guard_decision(stack: str, runs: list[ActiveRun] | None) -> Guard:
    """PROCEED, DEFER to a run, or UNREAD. `runs` is None when an API read failed.

    A run that is not completed defers the stack unless the apply job of that run is listed
    and completed. An apply job that is not listed yet (the run has not reached it) defers
    too: the run may still apply.
    """
    if runs is None:
        return Guard(UNREAD)
    watch = WATCHED[stack]
    for run in sorted(runs, key=lambda r: r.run_id):
        if run.workflow != watch.workflow:
            continue
        statuses = [status for name, status in run.jobs if name == watch.job]
        if not statuses or any(status != "completed" for status in statuses):
            return Guard(DEFER, run.workflow, run.run_id)
    return Guard(PROCEED)


class ApiError(Exception):
    """An Actions API read failed or answered something this script does not understand."""


GetJson = Callable[[str], object]


def gh_json(path: str) -> object:
    """One read of the Actions API through the gh CLI, with the job's own token."""
    try:
        result = subprocess.run(
            ["gh", "api", path], capture_output=True, text=True, check=False, timeout=60
        )
    except (OSError, subprocess.SubprocessError) as error:
        raise ApiError("gh could not run") from error
    if result.returncode != 0:
        raise ApiError("the Actions API did not answer")
    try:
        return json.loads(result.stdout)
    except ValueError as error:
        raise ApiError("the Actions API answer is not JSON") from error


def listing(page: object, key: str) -> list[dict[str, object]]:
    """The items of one API page, refusing a page that is not whole.

    A page that holds fewer items than its total_count is refused: a run or a job on the
    next page could be the apply, and it would be read as no apply.
    """
    if not isinstance(page, dict):
        raise ApiError("the Actions API answer is not an object")
    items = page.get(key)
    total = page.get("total_count")
    if not isinstance(items, list) or not isinstance(total, int) or isinstance(total, bool):
        raise ApiError("the Actions API answer has no list and total")
    if total > len(items) or not all(isinstance(item, dict) for item in items):
        raise ApiError("the Actions API answer is not a whole page")
    return [item for item in items if isinstance(item, dict)]


def fetch_active_runs(repo: str, workflow: str, get: GetJson) -> list[ActiveRun]:
    """Every run of one workflow's pushes that is not completed, with its jobs' statuses."""
    seen: dict[int, ActiveRun] = {}
    for status in ACTIVE_STATUSES:
        query = f"status={status}&per_page=100&event={PUSH_EVENT}"
        page = get(f"repos/{repo}/actions/workflows/{workflow}/runs?{query}")
        for run in listing(page, "workflow_runs"):
            run_id = run.get("id")
            if not isinstance(run_id, int) or isinstance(run_id, bool):
                raise ApiError("a run has no id")
            if run_id in seen:
                continue
            jobs_page = get(f"repos/{repo}/actions/runs/{run_id}/jobs?per_page=100")
            jobs: list[tuple[str, str]] = []
            for job in listing(jobs_page, "jobs"):
                name, state = job.get("name"), job.get("status")
                if not isinstance(name, str) or not isinstance(state, str):
                    raise ApiError("a job has no name or status")
                jobs.append((name, state))
            seen[run_id] = ActiveRun(workflow, run_id, tuple(jobs))
    return list(seen.values())


def guard_all(repo: str, stacks: list[str], get: GetJson) -> dict[str, Guard]:
    """The guard's answer for each stack. A workflow that could not be read makes every stack
    that watches it UNREAD: a failed read is never SKIPPED, and never PROCEED."""
    runs_by_workflow: dict[str, list[ActiveRun] | None] = {}
    answers: dict[str, Guard] = {}
    for stack in stacks:
        workflow = WATCHED[stack].workflow
        if workflow not in runs_by_workflow:
            try:
                runs_by_workflow[workflow] = fetch_active_runs(repo, workflow, get)
            except ApiError:
                runs_by_workflow[workflow] = None
        answers[stack] = guard_decision(stack, runs_by_workflow[workflow])
    return answers


def output_key(stack: str) -> str:
    """A stack name as a step-output name and an environment variable stem."""
    return stack.replace("-", "_")


def append(path: Path, text: str) -> None:
    with path.open("a", encoding="utf-8") as handle:
        handle.write(text)


def guard(repo: str, stacks: list[str], github_output: Path) -> int:
    answers = guard_all(repo, stacks, gh_json)
    lines = []
    for stack in stacks:
        answer = answers[stack]
        deferred = f"{answer.workflow}:{answer.run_id}" if answer.state == DEFER else ""
        key = output_key(stack)
        lines.append(f"{key}={answer.state}\n{key}_run={deferred}\n")
        print(f"{stack}: {answer.state} {deferred}".rstrip())
    append(github_output, "".join(lines))
    return 0


def read_preview(path: Path) -> str | None:
    try:
        return path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return None


def check(stack: str, preview: Path, github_output: Path, github_summary: Path) -> int:
    verdict = decide(
        os.environ.get("PREVIEW_OUTCOME", ""),
        read_preview(preview),
        os.environ.get("HAS_CHANGES", ""),
        os.environ.get("STATE_BEFORE", ""),
        os.environ.get("STATE_AFTER", ""),
    )
    counts = format_counts(verdict.counts)
    append(
        github_summary,
        "## Pulumi drift: " + stack + "\n\n"
        "| Stack | Verdict | Changes by operation | Changed resources | Why |\n"
        "| --- | --- | --- | --- | --- |\n"
        f"| {stack} | {verdict.verdict} | {counts} | {verdict.resources} | {verdict.reason} |\n",
    )
    # Written last and in one write: a failure before this leaves the outputs
    # unset, which the overview reads as UNREADABLE.
    append(
        github_output,
        f"verdict={verdict.verdict}\ncounts={counts}\nresources={verdict.resources}\nreason={verdict.reason}\n",
    )
    print(f"{stack}: {verdict.verdict}: {counts}: {verdict.resources} resources: {verdict.reason}")
    return 0 if verdict.verdict == CLEAN else 1


def deferred_text(deferred: str, repo: str) -> str:
    """'deferred to infra-hosts-ci.yml run 123' with a link when the repository name is a plain one."""
    match = DEFERRED_PATTERN.match(deferred)
    if match is None:
        return "deferred to a run in flight"
    workflow, run_id = match.group(1), match.group(2)
    if workflow not in {watch.workflow for watch in WATCHED.values()}:
        return "deferred to a run in flight"
    label = f"{workflow} run {run_id}"
    if REPO_PATTERN.match(repo):
        label = f"[{label}](https://github.com/{repo}/actions/runs/{run_id})"
    return f"deferred to {label}, which has an apply for this stack queued, waiting or running"


def overview_row(
    guard_state: str,
    deferred: str,
    verdict: str,
    counts: str,
    resources: str,
    result: str,
    repo: str = "",
) -> tuple[str, str, str, str]:
    """(verdict, counts, resources, why) for one stack; anything not known is UNREADABLE.

    The values come from job outputs, so each is checked against its fixed form before it
    is printed. The guard is read first: a stack it deferred is SKIPPED, not red, and a
    stack it could not judge is never SKIPPED.
    """
    if guard_state == DEFER:
        return SKIPPED, "none", "none", deferred_text(deferred, repo)
    if guard_state == UNREAD:
        return UNREADABLE, "unknown", "unknown", REASON_GUARD_UNREADABLE
    if guard_state != PROCEED:
        return UNREADABLE, "unknown", "unknown", REASON_GUARD_MISSING
    safe_result = result if result in JOB_RESULTS else "unknown"
    if verdict not in {CLEAN, DRIFT, UNREADABLE}:
        return UNREADABLE, "unknown", "unknown", f"{REASON_JOB} (job {safe_result})"
    safe_counts = counts if COUNTS_PATTERN.match(counts) else "unknown"
    safe_resources = resources if RESOURCES_PATTERN.match(resources) else "unknown"
    why = REASON_CLEAN if verdict == CLEAN else "read the stack's own job summary"
    return verdict, safe_counts, safe_resources, why


def overview(stacks: list[str], github_summary: Path) -> int:
    rows = []
    red = False
    repo = os.environ.get("GITHUB_REPOSITORY", "")
    for stack in stacks:
        key = output_key(stack).upper()
        verdict, counts, resources, why = overview_row(
            os.environ.get(f"{key}_GUARD", ""),
            os.environ.get(f"{key}_DEFERRED", ""),
            os.environ.get(f"{key}_VERDICT", ""),
            os.environ.get(f"{key}_COUNTS", ""),
            os.environ.get(f"{key}_RESOURCES", ""),
            os.environ.get(f"{key}_RESULT", ""),
            repo,
        )
        red = red or verdict not in NOT_RED
        rows.append(f"| {stack} | {verdict} | {counts} | {resources} | {why} |")
    text = (
        "## Pulumi drift check\n\n"
        "| Stack | Verdict | Changes by operation | Changed resources | Why |\n"
        "| --- | --- | --- | --- | --- |\n" + "\n".join(rows) + "\n"
    )
    append(github_summary, text)
    print(text)
    return 1 if red else 0


def stack_name(value: str) -> str:
    if not STACK_PATTERN.match(value):
        raise argparse.ArgumentTypeError("a stack name is lowercase letters, digits and dashes")
    return value


def repo_name(value: str) -> str:
    if not REPO_PATTERN.match(value):
        raise argparse.ArgumentTypeError("a repository is owner/name")
    return value


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").split("\n", 1)[0])
    commands = parser.add_subparsers(dest="command", required=True)
    ahead = commands.add_parser("guard", help="defer a stack that has an apply in flight")
    ahead.add_argument("--repo", required=True, type=repo_name)
    ahead.add_argument("--stack", required=True, action="append", type=stack_name, choices=sorted(WATCHED))
    ahead.add_argument("--github-output", required=True, type=Path)
    one = commands.add_parser("check", help="judge one stack's preview")
    one.add_argument("--stack", required=True, type=stack_name)
    one.add_argument("--preview", required=True, type=Path)
    one.add_argument("--github-output", required=True, type=Path)
    one.add_argument("--github-summary", required=True, type=Path)
    every = commands.add_parser("overview", help="one table over every stack's job")
    every.add_argument("--stack", required=True, action="append", type=stack_name)
    every.add_argument("--github-summary", required=True, type=Path)
    args = parser.parse_args(argv)
    if args.command == "guard":
        return guard(args.repo, args.stack, args.github_output)
    if args.command == "check":
        return check(args.stack, args.preview, args.github_output, args.github_summary)
    return overview(args.stack, args.github_summary)


if __name__ == "__main__":
    sys.exit(main())

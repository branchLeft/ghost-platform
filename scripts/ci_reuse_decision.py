#!/usr/bin/env python3
"""Decide whether a push to main may reuse the pass its merged pull request earned.

Prints ``reuse`` or ``run``. build.yml builds and publishes nothing (registry-push.yml
builds, scans, pushes and attests the published image and is not touched), so this
only answers whether build.yml's own build would repeat a proven result.

``reuse`` needs a merged pull request whose merge commit is the pushed commit; the
pushed tree equal to its head's tree; the pushed commit's first parent an ancestor of
that head (so every base its run could have tested is too, and the tested tree is the
head tree); and a finished pull_request run of build.yml on that head with ``success``
for the run, the image job and the ``docker build`` gate (a skipped image job is not
one). The run's ``pull_requests`` list is never read: GitHub empties it on merge.
Anything else, or any API read error, prints ``run`` and exits 0.

Usage: ci_reuse_decision.py --repo OWNER/NAME --sha COMMIT   (GH_TOKEN in the environment)
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any, Final

WORKFLOW_FILE: Final = "build.yml"
IMAGE_JOB: Final = "Build and test the image"
GATE_JOB: Final = "docker build"
REQUIRED_JOBS: Final[tuple[str, ...]] = (IMAGE_JOB, GATE_JOB)

Api = Callable[[str], Any]


@dataclass(frozen=True)
class Candidate:
    """One finished pull_request run of build.yml on a merged pull request's head."""

    head_tree: str
    base_is_ancestor: bool
    run_conclusion: str
    job_conclusions: tuple[tuple[str, str], ...]


def decide(push_tree: str, candidates: Sequence[Candidate]) -> str:
    """``reuse`` only when a candidate proves this exact tree passed the image job."""
    if not push_tree:
        return "run"
    for candidate in candidates:
        if candidate.head_tree != push_tree:
            continue
        if not candidate.base_is_ancestor:
            continue
        if candidate.run_conclusion != "success":
            continue
        jobs = dict(candidate.job_conclusions)
        if all(jobs.get(name) == "success" for name in REQUIRED_JOBS):
            return "reuse"
    return "run"


def gh_api(path: str) -> Any:
    """Read one GitHub API path with the gh CLI; raises on any failure."""
    result = subprocess.run(
        ["gh", "api", path],
        check=True,
        capture_output=True,
        text=True,
        timeout=60,
    )
    return json.loads(result.stdout)


def collect(repo: str, sha: str, api: Api) -> tuple[str, list[Candidate]]:
    """Read the pushed tree and every candidate run for the pull request that merged it."""
    pushed = api(f"repos/{repo}/git/commits/{sha}")
    push_tree = str(pushed["tree"]["sha"])
    parents = pushed.get("parents") or []
    if not parents:
        return push_tree, []
    first_parent = str(parents[0]["sha"])
    candidates: list[Candidate] = []
    for pull in api(f"repos/{repo}/commits/{sha}/pulls?per_page=100"):
        if not pull.get("merged_at") or pull.get("merge_commit_sha") != sha:
            continue
        head_sha = str(pull["head"]["sha"])
        head_tree = str(api(f"repos/{repo}/git/commits/{head_sha}")["tree"]["sha"])
        runs = api(
            f"repos/{repo}/actions/workflows/{WORKFLOW_FILE}/runs"
            f"?head_sha={head_sha}&event=pull_request&status=completed&per_page=100"
        )["workflow_runs"]
        for run in runs:
            if run.get("head_sha") != head_sha:
                continue
            status = api(f"repos/{repo}/compare/{first_parent}...{head_sha}")["status"]
            jobs = api(f"repos/{repo}/actions/runs/{run['id']}/jobs?per_page=100")["jobs"]
            candidates.append(
                Candidate(
                    head_tree=head_tree,
                    base_is_ancestor=status in ("ahead", "identical"),
                    run_conclusion=str(run.get("conclusion")),
                    job_conclusions=tuple((str(job["name"]), str(job.get("conclusion"))) for job in jobs),
                )
            )
    return push_tree, candidates


def main(argv: Sequence[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--sha", required=True)
    args = parser.parse_args(argv[1:])
    try:
        push_tree, candidates = collect(args.repo, args.sha, gh_api)
        print(decide(push_tree, candidates))
    except Exception as error:  # noqa: BLE001 - any failure to read means run
        sys.stderr.write(f"Could not prove a reuse, so the image runs: {error}\n")
        print("run")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

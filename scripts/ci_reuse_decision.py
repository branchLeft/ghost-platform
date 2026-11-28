#!/usr/bin/env python3
"""Decide whether a push to main may reuse the image its pull request already built.

The Build image workflow builds and tests the image, and publishes nothing:
registry-push.yml builds, scans, pushes and attests the image that is published,
and it is not touched by this decision. On a push to main this script answers
whether build.yml's own build would only repeat a result already proven, and
prints ``reuse`` or ``run``.

It prints ``reuse`` only when all of these hold:

* the pushed commit is the merge commit of a merged pull request;
* the pushed tree is byte-for-byte the tree of that pull request's head commit;
* the base the pull request was tested against is an ancestor of that head, so
  the tree the pull request run tested (head merged into base) is the head tree;
* a pull_request run of build.yml on that head finished ``success``, and both its
  ``Build and test the image`` job and its ``docker build`` gate finished
  ``success``. A skipped image job is not a success.

Anything else, and any error reading the GitHub API, prints ``run``. The script
never exits nonzero over a read failure: the answer is ``run``.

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
    push_tree = str(api(f"repos/{repo}/git/commits/{sha}")["tree"]["sha"])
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
            base_sha = _tested_base(run, pull["number"])
            if base_sha is None:
                continue
            status = api(f"repos/{repo}/compare/{base_sha}...{head_sha}")["status"]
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


def _tested_base(run: dict[str, Any], number: int) -> str | None:
    """The base commit this run was tested against, for the run's own pull request."""
    for pull in run.get("pull_requests") or []:
        if pull.get("number") == number:
            return str(pull["base"]["sha"])
    return None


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

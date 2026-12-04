#!/usr/bin/env python3
"""Derive the inputs of one promote-candidate dispatch from the head of main.

Usage:
    derive_promotion_inputs.py --sha <40 hex> --image ghcr.io/<owner>/<name> \
        --repo <owner>/<name> --workflow promote-candidate-trigger.yml \
        --push-workflow registry-push.yml --output PATH
    (env GH_TOKEN: the run's own token, used to read the run history)

A release is a change of the pinned Ghost release in the Dockerfile and nothing
else, seen by the nightly or the manual trigger. The commit's image must have
been pushed by a successful run of the push workflow, or the run is red. The
baseline is the commit the last successful run of the trigger processed, not the
commit's parent: a night with no green push, or a failed run, leaves a pin change
ahead of the baseline and the next run promotes it. Each run names its commit in
its run name, and a run counts only when its `trigger` job concluded success. The
parent stands in only when no run has succeeded.

Same pin: `promote=false`. Otherwise `promote=true`, the digest the registry
holds for the commit's tag, `version` and `from-version` (plain tags such as
v6.78.0). Exit 1 and nothing written for anything unreadable, so a failure is a
red run and never a silent skip. Fixed code only: no model.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Callable, Mapping, Optional, Sequence, Tuple

SHA = re.compile(r"\A[0-9a-f]{40}\Z")
DIGEST = re.compile(r"\Asha256:[0-9a-f]{64}\Z")
IMAGE = re.compile(r"\Aghcr\.io/[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*\Z")
RUN_NAME = re.compile(r"\ATrigger candidate promotion for ([0-9a-f]{40})\Z")
REPO_NAME = re.compile(r"\A[A-Za-z0-9._-]+/[A-Za-z0-9._-]+\Z")
WORKFLOW_FILE = re.compile(r"\A[A-Za-z0-9._-]+\.yml\Z")
# The job whose success means a commit was processed; promote-candidate-trigger.yml names it.
TRIGGER_JOB = "trigger"
# Recent successful runs looked through to find one whose job succeeded.
RUNS_LOOKED_AT = 20
FROM_LINE = re.compile(r"^FROM ghost:(\d+\.\d+\.\d+)-alpine@sha256:[0-9a-f]{64}$")
MANIFEST_TYPES = ", ".join(
    [
        "application/vnd.oci.image.index.v1+json",
        "application/vnd.oci.image.manifest.v1+json",
        "application/vnd.docker.distribution.manifest.v2+json",
        "application/vnd.docker.distribution.manifest.list.v2+json",
    ]
)

# method, url, headers -> status, response headers (lower-case names), body
Http = Callable[[str, str, Mapping[str, str]], Tuple[int, Mapping[str, str], bytes]]
# A revision and a path -> the file's text at that revision. Raises on a miss.
ReadFile = Callable[[str, str], str]


class DeriveError(Exception):
    """An input could not be read. The message names what, never a secret."""


def ghost_pin(dockerfile: str) -> str:
    """The plain release tag (v6.78.0) of the one `FROM ghost:` line."""
    lines = [line for line in dockerfile.splitlines() if line.startswith("FROM ghost:")]
    if len(lines) != 1:
        raise DeriveError("the Dockerfile must hold exactly one FROM ghost: line")
    match = FROM_LINE.match(lines[0])
    if match is None:
        raise DeriveError("the FROM ghost: line is not a pinned X.Y.Z-alpine@sha256 reference")
    return f"v{match.group(1)}"


def derive(head_dockerfile: str, baseline_dockerfile: str) -> Optional[Tuple[str, str]]:
    """(from_version, version) when the pin differs from the baseline's, else None."""
    version = ghost_pin(head_dockerfile)
    from_version = ghost_pin(baseline_dockerfile)
    return None if version == from_version else (from_version, version)


def urllib_http(method: str, url: str, headers: Mapping[str, str]) -> Tuple[int, Mapping[str, str], bytes]:
    request = urllib.request.Request(url, method=method, headers=dict(headers))
    try:
        with urllib.request.urlopen(request, timeout=30) as response:  # noqa: S310 - https only, checked by caller
            return response.status, {k.lower(): v for k, v in response.headers.items()}, response.read(1 << 20)
    except urllib.error.HTTPError as error:
        return error.code, {}, b""


def registry_digest(image: str, tag: str, http: Http = urllib_http) -> str:
    """The digest the registry holds for one tag of a public image, read anonymously."""
    if IMAGE.match(image) is None:
        raise DeriveError("the image is not ghcr.io/<owner>/<name>")
    path = image[len("ghcr.io/") :]
    status, _, body = http("GET", f"https://ghcr.io/token?scope=repository:{path}:pull", {})
    token = re.search(rb'"token"\s*:\s*"([^"]+)"', body) if status == 200 else None
    if token is None:
        raise DeriveError("the registry gave no pull token")
    status, headers, _ = http(
        "HEAD",
        f"https://ghcr.io/v2/{path}/manifests/{tag}",
        {"Authorization": f"Bearer {token.group(1).decode('ascii')}", "Accept": MANIFEST_TYPES},
    )
    digest = headers.get("docker-content-digest", "")
    if status != 200 or DIGEST.match(digest) is None:
        raise DeriveError("the registry holds no well-formed digest for the commit's tag")
    return digest


def _get_json(url: str, token: str, http: Http) -> object:
    status, _, body = http("GET", url, {"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json"})
    if status != 200:
        raise DeriveError("the workflow run history could not be read")
    try:
        return json.loads(body)
    except ValueError:
        raise DeriveError("the workflow run history is not JSON") from None


def last_processed_sha(repo: str, workflow_file: str, token: str, http: Http) -> Optional[str]:
    """The commit the newest successful run of the trigger processed, or None when none has.

    A run counts only when its own `trigger` job concluded success, whatever the
    run's conclusion says of a skipped job. A run whose name does not carry a
    commit, a listing that cannot be read and a listing with no usable run among
    the newest few all raise: an unreadable baseline must never look like "no
    release has been processed".
    """
    if REPO_NAME.match(repo) is None or WORKFLOW_FILE.match(workflow_file) is None:
        raise DeriveError("the repository or the workflow file is malformed")
    if not token:
        raise DeriveError("no token to read the workflow run history")
    api = f"https://api.github.com/repos/{repo}/actions"
    listing = _get_json(f"{api}/workflows/{workflow_file}/runs?status=success&per_page={RUNS_LOOKED_AT}", token, http)
    runs = listing.get("workflow_runs") if isinstance(listing, dict) else None
    if not isinstance(runs, list):
        raise DeriveError("the workflow run listing is malformed")
    if not runs:
        return None
    for run in runs:
        run_id = run.get("id") if isinstance(run, dict) else None
        title = run.get("display_title") if isinstance(run, dict) else None
        if not isinstance(run_id, int) or isinstance(run_id, bool) or not isinstance(title, str):
            raise DeriveError("a workflow run in the listing is malformed")
        jobs_body = _get_json(f"{api}/runs/{run_id}/jobs?per_page=100", token, http)
        jobs = jobs_body.get("jobs") if isinstance(jobs_body, dict) else None
        if not isinstance(jobs, list):
            raise DeriveError("a workflow run's job listing is malformed")
        done = any(isinstance(j, dict) and j.get("name") == TRIGGER_JOB and j.get("conclusion") == "success" for j in jobs)
        if not done:
            continue
        named = RUN_NAME.match(title)
        if named is None:
            raise DeriveError("the newest processed run does not name its commit")
        return named.group(1)
    raise DeriveError("no recent successful run of the trigger has a successful trigger job")


def push_succeeded(repo: str, push_workflow: str, sha: str, token: str, http: Http) -> None:
    """Raise unless a successful push run on main built this commit's image.

    The registry holding a tag is not enough: a push run that failed after the
    push step, or is still running, has not been through the push workflow's own
    checks. A red nightly run is the signal; a green skip would hide it.
    """
    if REPO_NAME.match(repo) is None or WORKFLOW_FILE.match(push_workflow) is None or SHA.match(sha) is None:
        raise DeriveError("the repository, the push workflow file or the commit is malformed")
    if not token:
        raise DeriveError("no token to read the push workflow's runs")
    url = (
        f"https://api.github.com/repos/{repo}/actions/workflows/{push_workflow}/runs"
        f"?head_sha={sha}&branch=main&event=push&status=success&per_page=1"
    )
    listing = _get_json(url, token, http)
    runs = listing.get("workflow_runs") if isinstance(listing, dict) else None
    if not isinstance(runs, list):
        raise DeriveError("the push workflow's run listing is malformed")
    if not any(isinstance(r, dict) and r.get("head_sha") == sha and r.get("head_branch") == "main" for r in runs):
        raise DeriveError("no successful push run on main built this commit's image; run the trigger again once it has")


def git_show(revision: str, path: str) -> str:
    def show() -> "subprocess.CompletedProcess[str]":
        return subprocess.run(["git", "show", f"{revision}:{path}"], check=False, capture_output=True, text=True)

    result = show()
    if result.returncode != 0 and SHA.match(revision) is not None:
        # The baseline is an older commit of main than the shallow checkout holds.
        subprocess.run(["git", "fetch", "--no-tags", "--depth=1", "origin", revision], check=False, capture_output=True)
        result = show()
    if result.returncode != 0:
        raise DeriveError(f"{path} could not be read at {revision}")
    return result.stdout


def outputs(sha: str, image: str, read_file: ReadFile, http: Http, baseline: Optional[str]) -> Mapping[str, str]:
    """The lines to write for one commit. Raises DeriveError for anything unreadable.

    `baseline` is the commit the last successful trigger run processed; None stands in
    the commit's parent, for a trigger that has never succeeded.
    """
    if SHA.match(sha) is None:
        raise DeriveError("the commit is not 40 lowercase hex digits")
    if baseline is not None and SHA.match(baseline) is None:
        raise DeriveError("the baseline is not 40 lowercase hex digits")
    pins = derive(read_file(sha, "Dockerfile"), read_file(baseline if baseline is not None else f"{sha}^", "Dockerfile"))
    if pins is None:
        return {"promote": "false"}
    from_version, version = pins
    return {
        "promote": "true",
        "image-digest": registry_digest(image, sha, http),
        "version": version,
        "from-version": from_version,
    }


def main(
    argv: Optional[Sequence[str]] = None,
    read_file: ReadFile = git_show,
    http: Http = urllib_http,
) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--image", required=True)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--workflow", required=True, help="the trigger's own file name, e.g. promote-candidate-trigger.yml")
    parser.add_argument("--push-workflow", required=True, help="the file that pushes the image, e.g. registry-push.yml")
    parser.add_argument("--output", required=True)
    args = parser.parse_args(argv)
    try:
        token = os.environ.get("GH_TOKEN", "")
        push_succeeded(args.repo, args.push_workflow, args.sha, token, http)
        baseline = last_processed_sha(args.repo, args.workflow, token, http)
        print(f"baseline: {baseline or 'none, the commit parent stands in'}")
        result = outputs(args.sha, args.image, read_file, http, baseline)
    except DeriveError as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    with Path(args.output).open("a", encoding="utf-8") as handle:
        for key, value in result.items():
            handle.write(f"{key}={value}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())

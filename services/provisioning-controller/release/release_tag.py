#!/usr/bin/env python3
"""Cut the `provisioning-controller-vX.Y.Z` tags of merged release pull requests that have none yet.

Usage: release_tag.py --plan --repo ORG/REPO [--root DIR]
       release_tag.py --cut --repo ORG/REPO [--root DIR]

The decision is read from history, not from the run that fired it. Walking first-parent
history from HEAD (main, as checked out), a release commit is one whose subject is
`Release provisioning-controller-vX.Y.Z` (the release pull request's title, with or
without a squash merge's `(#N)`) and whose CHANGELOG.md has the `## vX.Y.Z` heading. The
walk stops at the newest release whose tag exists. Every release commit newer than that,
with no tag, is pending.

--plan prints one pending `vX.Y.Z SHA` line per pending release, oldest first, and nothing
when none is pending.

--cut cuts each pending tag, and only when `guard` allows it: the tag does not exist yet,
the commit is on origin/main, and a release pull request titled for this version merged
that commit. The tag is an annotated tag object and then the ref, through the GitHub API
with the token in GH_TOKEN (the release App). Stdlib only, plus git and gh on PATH.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from collections.abc import Callable
from pathlib import Path

from release_fragments import TAG_PREFIX, parse_version

# The release branch the release job opens; a release pull request has this head.
RELEASE_BRANCH = "release/provisioning-controller"
# The login the release App's pull requests carry.
RELEASE_AUTHOR = "branchleft-release[bot]"
SUBJECT = re.compile(r"Release " + re.escape(TAG_PREFIX) + r"(v\d+\.\d+\.\d+)(?: \(#\d+\))?")
REPO = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")
HISTORY_LIMIT = 200

Api = Callable[[str, str, dict[str, object]], dict[str, object]]
Commit = tuple[str, str]
Pending = tuple[str, str]


def version_in_subject(subject: str) -> str | None:
    """The `vX.Y.Z` a commit subject names, or None when it is not a release subject."""
    match = SUBJECT.fullmatch(subject.strip())
    if match is None:
        return None
    version = match.group(1)
    return version if parse_version(TAG_PREFIX + version) is not None else None


def has_heading(changelog: str, version: str) -> bool:
    """True when CHANGELOG.md has the entry heading for `version`."""
    return any(line.strip() == f"## {version}" for line in changelog.splitlines())


def pending_releases(
    commits: list[Commit], changelog_at: Callable[[str], str], tags: list[str]
) -> list[Pending]:
    """Untagged release commits newer than the newest tagged release, as (version, sha), oldest first.

    `commits` is first-parent history, newest first, as (sha, subject). The walk stops at
    the first release whose tag exists, so older untagged history is never cut.
    """
    found: list[Pending] = []
    for sha, subject in commits:
        version = version_in_subject(subject)
        if version is None:
            continue
        if TAG_PREFIX + version in tags:
            break
        if has_heading(changelog_at(sha), version):
            found.append((version, sha))
    return list(reversed(found))


def guard(version: str, *, tag_exists: bool, on_main: bool, pull_titles: list[str]) -> str | None:
    """Why this tag must not be cut, or None when it may be. The facts are read by `cut`."""
    if tag_exists:
        return f"tag {TAG_PREFIX}{version} already exists; refusing to move or replace it"
    if not on_main:
        return f"commit for {version} is not on origin/main; refusing to tag it"
    if f"Release {TAG_PREFIX}{version}" not in pull_titles:
        return (
            f"no merged release pull request titled 'Release {TAG_PREFIX}{version}' "
            f"names this commit (heads: {RELEASE_BRANCH}); refusing to tag it"
        )
    return None


def _gh(args: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["gh", "api", *args], capture_output=True, text=True, check=False)


def tag_exists(repo: str, version: str) -> bool:
    """Whether the remote already has the tag. A 404 is 'no'; any other failure stops the run."""
    result = _gh([f"repos/{repo}/git/ref/tags/{TAG_PREFIX}{version}"])
    if result.returncode == 0:
        return True
    if "HTTP 404" in result.stderr:
        return False
    raise SystemExit(f"release_tag: could not read tag {TAG_PREFIX}{version}: {result.stderr.strip()}")


def release_titles(pulls: list[dict[str, object]], repo: str, sha: str) -> list[str]:
    """Titles of the merged release pull requests that merged `sha` into main.

    A pull request counts only when its head is the release branch in this same
    repository (a fork's branch of that name does not), its author is the release App,
    it merged into main, and its merge commit is `sha`.
    """
    titles: list[str] = []
    for pull in pulls:
        head = pull.get("head")
        base = pull.get("base")
        user = pull.get("user")
        if not isinstance(head, dict) or not isinstance(base, dict) or not isinstance(user, dict):
            continue
        head_repo = head.get("repo")
        head_full = head_repo.get("full_name") if isinstance(head_repo, dict) else None
        if (
            head_full == repo
            and head.get("ref") == RELEASE_BRANCH
            and base.get("ref") == "main"
            and user.get("login") == RELEASE_AUTHOR
            and bool(pull.get("merged_at"))
            and pull.get("merge_commit_sha") == sha
            and isinstance(pull.get("title"), str)
        ):
            titles.append(str(pull["title"]))
    return titles


def pulls_of(repo: str, sha: str) -> list[dict[str, object]]:
    """The pull requests that contain `sha`, as GitHub returns them."""
    result = _gh([f"repos/{repo}/commits/{sha}/pulls"])
    if result.returncode != 0:
        raise SystemExit(f"release_tag: could not list pull requests for {sha}: {result.stderr.strip()}")
    loaded = json.loads(result.stdout)
    if not isinstance(loaded, list):
        raise SystemExit(f"release_tag: pull request list for {sha} is not a JSON array")
    return [pull for pull in loaded if isinstance(pull, dict)]


def opening_blocked(pending: list[Pending]) -> str | None:
    """Why a new release pull request must not be opened yet, or None when it may be.

    A merged release whose tag is not cut yet must be tagged first; otherwise a second
    release pull request could carry the same version.
    """
    if not pending:
        return None
    versions = ", ".join(version for version, _ in pending)
    return f"release {versions} is merged but not tagged yet; no new release pull request is opened until its tag is cut"


def on_origin_main(root: Path, sha: str) -> bool:
    """Whether `sha` is an ancestor of origin/main, the ref the workflow fetched."""
    result = subprocess.run(
        ["git", "merge-base", "--is-ancestor", sha, "origin/main"], cwd=root, capture_output=True, check=False
    )
    if result.returncode in (0, 1):
        return result.returncode == 0
    raise SystemExit(f"release_tag: could not compare {sha} with origin/main")


def cut(repo: str, sha: str, version: str, api: Api) -> None:
    """Write the annotated tag object for `sha`, then the ref that points at it."""
    tag = api("POST", f"repos/{repo}/git/tags", {"tag": TAG_PREFIX + version, "message": TAG_PREFIX + version, "object": sha, "type": "commit"})
    tag_sha = tag.get("sha")
    if not isinstance(tag_sha, str):
        raise SystemExit(f"release_tag: the API gave no tag object for {version}")
    api("POST", f"repos/{repo}/git/refs", {"ref": f"refs/tags/{TAG_PREFIX}{version}", "sha": tag_sha})


def git(root: Path, *args: str) -> str:
    return subprocess.run(["git", *args], cwd=root, check=True, capture_output=True, text=True).stdout


def first_parent_history(root: Path) -> list[Commit]:
    """Up to HISTORY_LIMIT first-parent commits of HEAD as (sha, subject), newest first."""
    out = git(root, "log", "--first-parent", f"-n{HISTORY_LIMIT}", "--format=%H%x1f%s", "HEAD")
    commits: list[Commit] = []
    for line in out.splitlines():
        sha, _, subject = line.partition("\x1f")
        commits.append((sha, subject))
    return commits


def changelog_at(root: Path, sha: str) -> str:
    """CHANGELOG.md as of `sha`, in this package; empty when the commit has none."""
    try:
        return git(root, "show", f"{sha}:services/provisioning-controller/CHANGELOG.md")
    except subprocess.CalledProcessError:
        return ""


def local_tags(root: Path) -> list[str]:
    return git(root, "tag", "--list", f"{TAG_PREFIX}v*").split()


def gh_api(method: str, endpoint: str, body: dict[str, object]) -> dict[str, object]:
    """Call the GitHub REST API through gh with `body` as JSON; the token comes from GH_TOKEN."""
    result = subprocess.run(
        ["gh", "api", "-X", method, endpoint, "--input", "-"],
        input=json.dumps(body),
        check=True,
        capture_output=True,
        text=True,
    )
    loaded = json.loads(result.stdout)
    if not isinstance(loaded, dict):
        raise SystemExit(f"release_tag: gh api {method} {endpoint} gave no JSON object")
    return loaded


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--plan", action="store_true")
    mode.add_argument("--cut", action="store_true")
    mode.add_argument("--open-check", action="store_true", help="print 'open' or 'blocked' for the opener")
    parser.add_argument("--repo", required=True, help="ORG/REPO")
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parent.parent)
    args = parser.parse_args(argv)
    if REPO.fullmatch(args.repo) is None:
        parser.error("--repo must be ORG/REPO")
    pending = pending_releases(
        first_parent_history(args.root),
        lambda sha: changelog_at(args.root, sha),
        local_tags(args.root),
    )
    if args.open_check:
        reason = opening_blocked(pending)
        if reason is not None:
            print(f"release_tag: {reason}", file=sys.stderr)
            print("blocked")
        else:
            print("open")
        return 0
    if not pending:
        print("release_tag: no release tag is pending", file=sys.stderr)
        return 0
    for version, sha in pending:
        if args.plan:
            print(f"{version} {sha}")
            continue
        reason = guard(
            version,
            tag_exists=tag_exists(args.repo, version),
            on_main=on_origin_main(args.root, sha),
            pull_titles=release_titles(pulls_of(args.repo, sha), args.repo, sha),
        )
        if reason is not None:
            raise SystemExit(f"release_tag: {reason}")
        cut(args.repo, sha, version, gh_api)
        print(f"{TAG_PREFIX}{version}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

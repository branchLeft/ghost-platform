#!/usr/bin/env python3
"""Commit the working copy's changes on top of HEAD through the GitHub API.

A commit that git makes locally is unsigned, and the org ruleset refuses a pull
request that holds one. This builds the commit through the Git Data API with the
caller's token, so GitHub signs it, and points the branch at it. The tree is
HEAD's tree with the changed files applied, so the release content is what
`git add -A` would have committed. A commit GitHub does not verify is refused.

Usage: release_commit.py --repo ORG/REPO --branch BRANCH --message TEXT
The token is read from GH_TOKEN by gh. Stdlib only, plus git and gh on PATH.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Change:
    """One file that differs from HEAD: status is A (added), M (modified) or D (deleted)."""

    status: str
    path: str


def git(*args: str) -> str:
    return subprocess.run(["git", *args], check=True, capture_output=True, text=True).stdout


def gh_api(method: str, endpoint: str, body: dict[str, object] | None = None) -> dict[str, object]:
    """Call the GitHub REST API through gh, sending `body` as JSON when given."""
    command = ["gh", "api", "-X", method, endpoint]
    stdin = None
    if body is not None:
        command += ["--input", "-"]
        stdin = json.dumps(body)
    result = subprocess.run(command, input=stdin, check=True, capture_output=True, text=True)
    loaded = json.loads(result.stdout)
    if not isinstance(loaded, dict):
        raise SystemExit(f"gh api {method} {endpoint}: expected a JSON object")
    return loaded


def changes() -> list[Change]:
    """Stage everything, then list what differs from HEAD (NUL-separated, so paths are safe)."""
    git("add", "-A")
    fields = git("diff", "--cached", "--name-status", "-z", "HEAD").split("\0")
    found: list[Change] = []
    for status, path in zip(fields[::2], fields[1::2], strict=False):
        if status not in ("A", "M", "D"):
            raise SystemExit(f"release_commit: unexpected change {status!r} to {path}")
        found.append(Change(status, path))
    return found


def tree_entry(repo: str, change: Change) -> dict[str, object]:
    """A tree entry for one change: a new blob, or sha null to delete the path."""
    if change.status == "D":
        return {"path": change.path, "mode": "100644", "type": "blob", "sha": None}
    content = Path(change.path).read_bytes()
    blob = gh_api(
        "POST",
        f"repos/{repo}/git/blobs",
        {"content": base64.b64encode(content).decode("ascii"), "encoding": "base64"},
    )
    mode = "100755" if os.access(change.path, os.X_OK) else "100644"
    return {"path": change.path, "mode": mode, "type": "blob", "sha": blob["sha"]}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--repo", required=True, help="ORG/REPO")
    parser.add_argument("--branch", required=True, help="branch to point at the new commit")
    parser.add_argument("--message", required=True, help="commit message")
    args = parser.parse_args(argv)

    base = git("rev-parse", "HEAD").strip()
    base_tree = git("rev-parse", "HEAD^{tree}").strip()
    pending = changes()
    if not pending:
        print("release_commit: nothing changed; the branch is untouched", file=sys.stderr)
        return 0
    entries = [tree_entry(args.repo, change) for change in pending]
    tree = gh_api("POST", f"repos/{args.repo}/git/trees", {"base_tree": base_tree, "tree": entries})
    commit = gh_api(
        "POST",
        f"repos/{args.repo}/git/commits",
        {"message": args.message, "tree": tree["sha"], "parents": [base]},
    )
    verification = commit.get("verification")
    if not (isinstance(verification, dict) and verification.get("verified") is True):
        raise SystemExit(f"release_commit: GitHub did not verify {commit['sha']}; the branch is untouched")

    ref = f"repos/{args.repo}/git/refs/heads/{args.branch}"
    exists = subprocess.run(["gh", "api", ref], capture_output=True, check=False).returncode == 0
    if exists:
        gh_api("PATCH", ref, {"sha": commit["sha"], "force": True})
    else:
        gh_api("POST", f"repos/{args.repo}/git/refs", {"ref": f"refs/heads/{args.branch}", "sha": commit["sha"]})
    print(commit["sha"])
    return 0


if __name__ == "__main__":
    sys.exit(main())

"""Entry point: poll the registry, reconcile the line's PR, publish the poll age."""

import argparse
import os
import sys
import time

from release_watcher import core
from release_watcher.clients import DockerHubRegistry, GitHubApi
from release_watcher.pins import DIST_PREFIX, PINS_PATH, regenerate

BRANCH_PREFIX = "release-watcher/ghost-"
PR_BASE = "main"
DOCKERFILE_PATH = "Dockerfile"


def line_branch(pin):
    """One branch per major line: at most one watcher PR per line, ever."""
    return f"{BRANCH_PREFIX}{pin.version[0]}"


def recreate_stale_branch(github, branch, main_sha):
    """Replace a stale watcher branch with one cut from main's tip.

    The branch is deleted before its PR is closed. If the delete fails, the PR is
    still open, so a rerun updates it instead of reading a closed PR as the owner's
    choice. Only ever a release-watcher branch: the name comes from line_branch, and
    this refuses anything else before it deletes a thing.
    """
    if not branch.startswith(BRANCH_PREFIX):
        raise RuntimeError(f"refusing to recreate {branch}: not a release-watcher branch")
    pulls = github.list_pulls(branch, "open")
    github.delete_branch(branch)
    for pull in pulls:
        github.close_pull(pull["number"])
    if not github.create_branch(branch, main_sha):
        raise RuntimeError(f"{branch} still exists after its delete; not continuing")


def check_existing_branch(github, branch, main_sha):
    """A kept branch that is current with main must change only the Dockerfile."""
    comparison = github.compare(main_sha, branch)
    allowed = (DOCKERFILE_PATH, PINS_PATH)
    other = [
        f["filename"]
        for f in comparison.get("files", [])
        if f["filename"] not in allowed and not f["filename"].startswith(DIST_PREFIX)
    ]
    if other:
        raise RuntimeError(
            f"{branch} changes files other than {DOCKERFILE_PATH} and {PINS_PATH}: "
            f"{', '.join(other)}; refusing"
        )


def reconcile_pr(github, main_text, main_sha, pin, decision):
    """Create or resume the line's PR. Every step is safe to rerun after a failure."""
    branch = line_branch(pin)
    created = github.create_branch(branch, main_sha)
    if not created:
        if github.compare(main_sha, branch)["behind_by"] > 0:
            stale_text = github.read_file(DOCKERFILE_PATH, branch)
            if (
                not github.list_pulls(branch, "open")
                and github.list_pulls(branch, "closed")
                and core.apply_pin(stale_text, decision.pr_tag, decision.pr_digest) == stale_text
            ):
                return (
                    f"not reopened: the PR for {decision.pr_tag} was closed without merging; "
                    "a new tag or digest reopens it"
                )
            recreate_stale_branch(github, branch, main_sha)
            created = True
        else:
            check_existing_branch(github, branch, main_sha)
    branch_text = main_text if created else github.read_file(DOCKERFILE_PATH, branch)
    if core.without_from_line(branch_text) != core.without_from_line(main_text):
        raise RuntimeError(
            f"{branch} differs from main outside the FROM line; the owner must delete it "
            "before the watcher can continue"
        )
    target_text = core.apply_pin(branch_text, decision.pr_tag, decision.pr_digest)
    open_pulls = github.list_pulls(branch, "open")
    if not open_pulls and not created and target_text == branch_text:
        if github.list_pulls(branch, "closed"):
            return (
                f"not reopened: the PR for {decision.pr_tag} was closed without merging; "
                "a new tag or digest reopens it"
            )

    # The pins are regenerated from the new Dockerfile before anything is committed,
    # so a failed regeneration leaves the branch as it was. A rerun compares again.
    dist = {}
    target_pins = regenerate(target_text, dist_out=dist)
    branch_pins = github.read_file(PINS_PATH, branch)
    if target_text != branch_text:
        blob = github.file_blob_sha(DOCKERFILE_PATH, branch)
        github.commit_file(
            DOCKERFILE_PATH, branch, blob, target_text, f"Move Ghost base image to {decision.pr_tag}"
        )
    if target_pins != branch_pins:
        blob = github.file_blob_sha(PINS_PATH, branch)
        github.commit_file(
            PINS_PATH, branch, blob, target_pins, f"Regenerate widget pins for {decision.pr_tag}"
        )
    # The vendored bytes the pins describe travel with them. The digest gate checks
    # each one against the npm registry before the PR can merge.
    for name, data in sorted(dist.items()):
        path = DIST_PREFIX + name
        text = data.decode("utf-8")
        if github.read_file(path, branch) != text:
            blob = github.file_blob_sha(path, branch)
            github.commit_file(
                path, branch, blob, text, f"Re-vendor widget bundle {name} for {decision.pr_tag}"
            )
    title = f"Move Ghost base image to {decision.pr_tag}"
    body = (
        f"Moves the Ghost base image to `ghost:{decision.pr_tag}` at `{decision.pr_digest}`.\n\n"
        "Opened by the release watcher. Only the `ARG GHOST_BASE` line of `Dockerfile` changes, "
        f"and `{PINS_PATH}` is regenerated from it. "
        "The watcher updates this PR in place for later tags or digests on the same major line.\n"
    )
    if open_pulls:
        github.update_pull(open_pulls[0]["number"], title, body)
        return f"updated PR {open_pulls[0].get('html_url', '(no url)')}"
    pull = github.open_pull(branch, PR_BASE, title, body)
    return f"opened PR {pull.get('html_url', '(no url returned)')}"


def main(argv=None):
    parser = argparse.ArgumentParser(prog="release-watcher")
    parser.add_argument("--dockerfile", default=DOCKERFILE_PATH)
    parser.add_argument("--metrics", required=True)
    args = parser.parse_args(argv)

    with open(args.dockerfile, encoding="utf-8") as handle:
        dockerfile_text = handle.read()
    pin = core.read_pin(dockerfile_text)

    registry = DockerHubRegistry()
    decision = core.decide(pin, registry.list_tags(), registry.resolve_digest, registry.platforms)

    notes = [decision.reason]
    if decision.notify_major is not None:
        # Not recorded as noticed: nothing takes this notice from the job to
        # the owner, so it is raised again on every run until something does.
        notes.append(f"new major {decision.notify_major} seen; notice only, nothing started")
        print(f"::notice::Ghost major {decision.notify_major} is available; no PR opened")

    token = os.environ.get("RELEASE_WATCHER_TOKEN")
    pr_writes_enabled = bool(token)
    if not token:
        notes.append("cannot open PRs: RELEASE_WATCHER_TOKEN is not set")
    if decision.pr_tag is not None:
        if not token:
            print("::warning::pin is behind, but RELEASE_WATCHER_TOKEN is unset; no PR opened")
        else:
            github = GitHubApi(os.environ["GITHUB_REPOSITORY"], token)
            notes.append(
                reconcile_pr(github, dockerfile_text, os.environ["GITHUB_SHA"], pin, decision)
            )

    # Written only after every step above has succeeded: a failure raises
    # before this line, so the gauge's age keeps growing.
    with open(args.metrics, "w", encoding="utf-8") as handle:
        handle.write(core.render_age_metric(time.time(), pr_writes_enabled))

    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as handle:
            handle.write("### Release watcher\n\n" + "".join(f"- {note}\n" for note in notes))
    for note in notes:
        print(note)
    return 0


if __name__ == "__main__":
    sys.exit(main())

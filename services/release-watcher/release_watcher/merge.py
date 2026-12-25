"""Merge the digest PR the release watcher keeps open, once it is provably only the FROM line.

Every gate below fails closed. A pull request that is simply not ours to merge
(no App configured, another author) is a Skip: a warning, a green run. One that
should have merged and did not (a failed or missing check, a diff that is more
than the FROM line, a timeout, an API refusal) is a Refused or an error: the PR
stays open and the job fails.

The checks gate reads every check on the head, not only the ones a ruleset
requires. No person reads this pull request before it merges, so a red check
that nobody made required must stop it just as a required one does.
"""

import argparse
import os
import re
import sys
import time

from release_watcher import core
from release_watcher.cli import PR_BASE, line_branch
from release_watcher.clients import GitHubApi
from release_watcher.pins import DIST_PREFIX, PINS_PATH, regenerate

DOCKERFILE_PATH = "Dockerfile"
LINE_SCOPE_CHECK = "Digest-only line scope"
LINE_SCOPE_APP = "github-actions"
# The App every workflow run reports through. Its check suite is the run: it
# stays unfinished until the run's last job has ended.
WORKFLOW_APP = "github-actions"
PASSING = ("success", "neutral", "skipped")
SLUG = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]*")
# The one line a bump swaps is the ARG GHOST_BASE line, on both sides. A FROM on
# either side, or any other ARG name, is not that line.
BASE_LINE = re.compile(r"ARG GHOST_BASE=([a-z0-9][a-z0-9._/-]*):([A-Za-z0-9._-]+)@(sha256:[0-9a-f]{64})")
IMAGE = "ghost"
INTERVAL_SECONDS = 30
TIMEOUT_SECONDS = 1800


class Skip(Exception):
    """Not ours to merge; say so and stay green."""


class Refused(RuntimeError):
    """Ours to merge and not safe to: leave the PR open and fail the job."""


def expected_author(env):
    """The one login whose PR may merge, after the three identity cross-checks."""
    slug = (env.get("DIGEST_MACHINE_SLUG") or "").strip()
    if not slug:
        raise Skip("DIGEST_MACHINE_SLUG is not set; the digest merge route is off")
    if SLUG.fullmatch(slug) is None:
        raise Refused(f"DIGEST_MACHINE_SLUG must be the bare App slug; found {slug!r}")
    login = f"{slug}[bot]"
    if (env.get("MINTED_APP_SLUG") or "").lower() != slug.lower():
        raise Refused("the minted token belongs to a different App than DIGEST_MACHINE_SLUG names")
    # The line-scope check reads DIGEST_MACHINE_LOGIN and passes every PR while
    # it is unset or another identity, so merging is refused unless it is ours.
    if (env.get("DIGEST_MACHINE_LOGIN") or "").lower() != login.lower():
        raise Refused(
            f"DIGEST_MACHINE_LOGIN must be {login}; otherwise the {LINE_SCOPE_CHECK} check "
            "would pass this pull request without examining it"
        )
    return login


def is_authored_by(pull, login):
    user = pull.get("user") or {}
    return (user.get("login") or "").lower() == login.lower() and user.get("type") == "Bot"


def _base_line(text):
    match = BASE_LINE.fullmatch(text)
    if match is None:
        raise Refused(f"a changed line is not ARG GHOST_BASE={IMAGE}:<tag>@sha256:<digest>: {text!r}")
    image, tag, digest = match.groups()
    version = core.parse_version(tag)
    if image != IMAGE or version is None:
        raise Refused(f"a changed line is not a stable {IMAGE} tag: {text!r}")
    return tag, digest, version


def verify_digest_only(files, pin):
    """The PR is exactly two modified files: the Dockerfile with its one base line
    swapped on the pinned major, and the pins file the watcher regenerates from it."""
    names = sorted(f.get("filename") or "" for f in files)
    core_names = [n for n in names if not n.startswith(DIST_PREFIX)]
    if core_names != sorted([DOCKERFILE_PATH, PINS_PATH]):
        raise Refused(
            f"the PR must change {DOCKERFILE_PATH} and {PINS_PATH}, and may change only "
            f"{DIST_PREFIX}* beside them; found {names}"
        )
    for f in files:
        if (f.get("filename") or "").startswith(DIST_PREFIX) and f.get("status") != "modified":
            raise Refused(f"{f.get('filename')} must be modified, not {f.get('status')!r}")
    files = [f for f in files if not (f.get("filename") or "").startswith(DIST_PREFIX)]
    pins_file = next(f for f in files if f.get("filename") == PINS_PATH)
    if pins_file.get("status") != "modified":
        raise Refused(f"{PINS_PATH} must be modified, not {pins_file.get('status')!r}")
    changed = next(f for f in files if f.get("filename") == DOCKERFILE_PATH)
    if changed.get("status") != "modified":
        raise Refused(f"{DOCKERFILE_PATH} must be modified, not {changed.get('status')!r}")
    lines = (changed.get("patch") or "").split("\n")
    if not changed.get("patch"):
        raise Refused("the Dockerfile patch is not available; refusing")
    if sum(1 for line in lines if line.startswith("@@")) != 1:
        raise Refused("the Dockerfile must change in exactly one hunk")
    removed = [line[1:] for line in lines if line.startswith("-")]
    added = [line[1:] for line in lines if line.startswith("+")]
    if len(removed) != 1 or len(added) != 1:
        raise Refused("the hunk must replace exactly one line with exactly one line")
    old_tag, old_digest, old_version = _base_line(removed[0])
    _new_tag, _new_digest, new_version = _base_line(added[0])
    if (old_tag, old_digest) != (pin.tag, pin.digest):
        raise Refused("the line the PR replaces is not the pin on main; refusing a stale PR")
    if new_version[0] != pin.version[0] or old_version[0] != pin.version[0]:
        raise Refused("a change of major version is never merged here")


def runs_to_judge(required, runs):
    """Every check run on the head is judged, required or not.

    The rulesets say which checks must be present. They do not say which
    failures may be ignored: a red check nobody made required is still a red
    check on the commit about to be merged with no person looking.
    """
    return list(runs)


def assess_checks(required, runs, suites=()):
    """Return what is still pending; raise Refused on any failure.

    A required check that has not reported is pending. So is a workflow run
    that has not finished, even when every job it has reported so far has
    passed: its later jobs do not exist until the earlier ones end. A workflow
    run that ended badly without reporting a job (a workflow file that would
    not start) is a failure.
    """
    failed, pending = [], []
    reported, unfinished_suites, failed_suites = set(), set(), set()
    for run in runs_to_judge(required, runs):
        name = run.get("name")
        suite = (run.get("check_suite") or {}).get("id")
        reported.add(name)
        if run.get("status") != "completed":
            pending.append(name)
            unfinished_suites.add(suite)
            continue
        conclusion = run.get("conclusion")
        allowed = ("success",) if name == LINE_SCOPE_CHECK else PASSING
        if conclusion not in allowed:
            failed.append(f"{name} ({conclusion})")
            failed_suites.add(suite)
        elif name == LINE_SCOPE_CHECK and (run.get("app") or {}).get("slug") != LINE_SCOPE_APP:
            failed.append(f"{name} (not reported by {LINE_SCOPE_APP})")
    pending.extend(name for name in required if name not in reported)
    between_jobs = 0
    for suite in suites:
        # Only workflow runs: another App may register a suite on every push
        # and never report a check in it, which is not a check to wait for.
        if (suite.get("app") or {}).get("slug") != WORKFLOW_APP:
            continue
        if suite.get("status") != "completed":
            # Named already when one of its jobs is the thing still running.
            between_jobs += suite.get("id") not in unfinished_suites
        elif suite.get("conclusion") not in PASSING and suite.get("id") not in failed_suites:
            failed.append(f"a workflow run that reported no failed job ({suite.get('conclusion')})")
    if between_jobs:
        pending.append(f"{between_jobs} workflow run(s) not finished, with no job running yet")
    if failed:
        raise Refused("checks did not pass: " + ", ".join(failed))
    return pending


def wait_for_checks(github, sha, required, clock, sleep, timeout, interval):
    deadline = clock() + timeout
    while True:
        pending = assess_checks(required, github.check_runs(sha), github.check_suites(sha))
        if not pending:
            return
        if clock() + interval > deadline:
            raise Refused(f"timed out waiting for checks: {', '.join(pending)}")
        print(f"waiting for: {', '.join(pending)}")
        sleep(interval)


def run(github, dockerfile_text, env, clock=time.monotonic, sleep=time.sleep,
        timeout=TIMEOUT_SECONDS, interval=INTERVAL_SECONDS, regenerate=regenerate):
    login = expected_author(env)
    pin = core.read_pin(dockerfile_text)
    pulls = github.list_pulls(line_branch(pin), "open")
    if not pulls:
        return "no open digest PR; nothing to merge"
    if len(pulls) != 1:
        raise Refused(f"{len(pulls)} open PRs on the watcher branch; refusing to choose")
    pull = pulls[0]
    if not is_authored_by(pull, login):
        raise Skip(f"PR {pull.get('number')} is not authored by {login}; not merging it")
    if pull.get("draft") or (pull.get("base") or {}).get("ref") != PR_BASE:
        raise Refused(f"PR {pull.get('number')} is a draft or does not target {PR_BASE}")

    verify_digest_only(github.pull_files(pull["number"]), pin)
    # The pins file must be exactly what the watcher's own script writes for the
    # PR's Dockerfile: a hand edit to it cannot ride along.
    head = pull["head"]["sha"]
    head_dockerfile = github.read_file(DOCKERFILE_PATH, head)
    if regenerate(head_dockerfile) != github.read_file(PINS_PATH, head):
        raise Refused(f"{PINS_PATH} is not the regeneration of the PR's Dockerfile; refusing")

    required = github.required_status_contexts(PR_BASE)
    if LINE_SCOPE_CHECK not in required:
        raise Refused(f"no ruleset on {PR_BASE} requires {LINE_SCOPE_CHECK}; it does not bind")
    wait_for_checks(github, head, required, clock, sleep, timeout, interval)

    result = github.merge_pull(pull["number"], head)
    if not result.get("merged"):
        raise Refused(f"GitHub did not merge PR {pull['number']}: {result.get('message', 'no reason')}")
    return f"merged PR {pull['number']} (squash) at {head}"


def _summary(env, line):
    path = env.get("GITHUB_STEP_SUMMARY")
    if path:
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(f"### Digest merge\n\n- {line}\n")


def main(argv=None):
    parser = argparse.ArgumentParser(prog="release-watcher-merge")
    parser.add_argument("--dockerfile", default=DOCKERFILE_PATH)
    args = parser.parse_args(argv)

    token = os.environ.get("RELEASE_WATCHER_TOKEN")
    if not token:
        print("::warning::no App token; the digest PR is not merged")
        return 0
    with open(args.dockerfile, encoding="utf-8") as handle:
        dockerfile_text = handle.read()
    github = GitHubApi(os.environ["GITHUB_REPOSITORY"], token)
    try:
        outcome = run(github, dockerfile_text, os.environ)
    except Skip as skipped:
        print(f"::warning::{skipped}")
        _summary(os.environ, f"not merged: {skipped}")
        return 0
    except (Refused, RuntimeError) as failure:
        print(f"::error::digest PR left open: {failure}")
        _summary(os.environ, f"left open: {failure}")
        return 1
    print(outcome)
    _summary(os.environ, outcome)
    return 0


if __name__ == "__main__":
    sys.exit(main())

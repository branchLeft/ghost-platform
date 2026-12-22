import contextlib
import io
import json
import os
import tempfile
import unittest
from unittest import mock

from release_watcher import core, merge
from release_watcher.clients import GitHubApi

SLUG = "digest-app"
BOT = "digest-app[bot]"
HEAD = "b" * 40
BRANCH = "release-watcher/ghost-6"
OLD_TAG, NEW_TAG = "6.2.0-alpine", "6.3.1-alpine"
OLD_DIGEST = "sha256:" + "1" * 64
NEW_DIGEST = "sha256:" + "2" * 64
DOCKERFILE = f"# header\nARG GHOST_BASE=ghost:{OLD_TAG}@{OLD_DIGEST}\nFROM ${{GHOST_BASE}}\nRUN echo kept\n"
REQUIRED = ["docker build", "Format and lint", merge.LINE_SCOPE_CHECK]


def patch(old, new):
    return f"@@ -1,3 +1,3 @@\n # header\n-{old}\n+{new}\n RUN echo kept"


OLD_FROM = f"ARG GHOST_BASE=ghost:{OLD_TAG}@{OLD_DIGEST}"
NEW_FROM = f"ARG GHOST_BASE=ghost:{NEW_TAG}@{NEW_DIGEST}"


PINS_PATH = "widgets/pins.json"
HEAD_DOCKERFILE = DOCKERFILE.replace(OLD_FROM, NEW_FROM)
PINS_TEXT = "regenerated pins\n"


def pins_entry(status="modified"):
    return {"filename": PINS_PATH, "status": status, "additions": 1, "deletions": 1,
            "patch": "@@ -1 +1 @@\n-old pins\n+regenerated pins"}


def pins_files():
    return [pins_entry()]


def regenerate_from(text):
    if text != HEAD_DOCKERFILE:
        raise AssertionError("regeneration asked for a Dockerfile other than the head's")
    return PINS_TEXT


def good_files():
    return [{"filename": "Dockerfile", "status": "modified", "additions": 1, "deletions": 1,
             "patch": patch(OLD_FROM, NEW_FROM)}, pins_entry()]


def check(name, conclusion="success", status="completed", app="github-actions", suite=1):
    return {"name": name, "status": status, "conclusion": conclusion, "app": {"slug": app},
            "check_suite": {"id": suite}}


def all_green():
    return [check(name) for name in REQUIRED]


# A check on the head that no ruleset requires.
NOT_REQUIRED = "Broker type check and test"


def suite(status="completed", conclusion="success", app="github-actions", runs=1, number=1):
    return {"id": number, "status": status, "conclusion": conclusion, "app": {"slug": app},
            "latest_check_runs_count": runs}


def silent_app_suite():
    """What an installed App that never reports a check leaves on every push."""
    return suite(status="queued", conclusion=None, app="claude", runs=0, number=99)


def captured(name):
    path = os.path.join(os.path.dirname(__file__), "fixtures", name)
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


class Clock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


class FakeGitHub:
    def __init__(self):
        self.pulls = [{"number": 7, "state": "open", "draft": False,
                       "user": {"login": BOT, "type": "Bot"},
                       "head": {"ref": BRANCH, "sha": HEAD}, "base": {"ref": "main"},
                       "html_url": "https://github.com/branchLeft/ghost-platform/pull/7"}]
        self.files = good_files()
        self.texts = {"Dockerfile": HEAD_DOCKERFILE, PINS_PATH: PINS_TEXT}
        self.required = list(REQUIRED)
        self.polls = [all_green()]
        self.suites = [[suite(), silent_app_suite()]]
        self.merge_calls = []
        self.merge_error = None
        self.merge_result = {"merged": True}

    def list_pulls(self, branch, state):
        return list(self.pulls) if branch == BRANCH and state == "open" else []

    def pull_files(self, number):
        return self.files

    def read_file(self, path, ref):
        assert ref == HEAD
        return self.texts[path]

    def required_status_contexts(self, branch):
        return self.required

    def check_runs(self, sha):
        assert sha == HEAD
        return self.polls.pop(0) if len(self.polls) > 1 else self.polls[0]

    def check_suites(self, sha):
        assert sha == HEAD
        return self.suites.pop(0) if len(self.suites) > 1 else self.suites[0]

    def merge_pull(self, number, sha):
        if self.merge_error:
            raise RuntimeError(self.merge_error)
        self.merge_calls.append((number, sha))
        return self.merge_result


def env(**over):
    base = {"DIGEST_MACHINE_SLUG": SLUG, "DIGEST_MACHINE_LOGIN": BOT, "MINTED_APP_SLUG": SLUG}
    base.update(over)
    return {k: v for k, v in base.items() if v is not None}


class MergeTests(unittest.TestCase):
    def setUp(self):
        self.github = FakeGitHub()
        self.clock = Clock()

    def go(self, environment=None, timeout=300):
        return merge.run(self.github, DOCKERFILE, environment or env(),
                         clock=self.clock, sleep=self.clock.sleep, timeout=timeout, interval=10,
                         regenerate=regenerate_from)

    def test_a_clean_digest_pr_by_the_app_is_squash_merged_at_the_checked_head(self):
        result = self.go()
        self.assertEqual(self.github.merge_calls, [(7, HEAD)])
        self.assertIn("merged", result)

    def test_a_digest_pr_that_re_vendors_its_bundles_merges_when_the_gate_passes(self):
        bundle = {"filename": "widgets/dist/portal.min.js", "status": "modified",
                  "patch": "@@ -1 +1 @@\n-old bundle\n+new bundle"}
        self.github.files = good_files() + [bundle]
        self.go()
        self.assertEqual(self.github.merge_calls, [(7, HEAD)])

    def test_a_bundle_added_or_removed_beside_a_digest_pr_refuses(self):
        for status in ("added", "removed"):
            with self.subTest(status=status):
                self.github.merge_calls.clear()
                self.github.files = good_files() + [{"filename": "widgets/dist/evil.min.js",
                                                     "status": status, "patch": "@@ -0,0 +1 @@\n+x"}]
                with self.assertRaises(merge.Refused):
                    self.go()
                self.assertEqual(self.github.merge_calls, [])

    def test_checks_still_running_are_waited_for(self):
        self.github.polls = [
            [check("docker build", status="in_progress", conclusion=None)] + all_green()[1:],
            all_green(),
        ]
        self.go()
        self.assertEqual(self.github.merge_calls, [(7, HEAD)])
        self.assertGreater(self.clock.now, 0)

    def test_a_required_check_that_never_reports_times_out_without_merging(self):
        self.github.polls = [all_green()[:-1]]
        with self.assertRaisesRegex(merge.Refused, "timed out"):
            self.go(timeout=60)
        self.assertEqual(self.github.merge_calls, [])

    def test_a_failed_required_check_refuses_at_once(self):
        self.github.polls = [[check("docker build", "failure")] + all_green()[1:]]
        with self.assertRaisesRegex(merge.Refused, "docker build"):
            self.go()
        self.assertEqual(self.github.merge_calls, [])
        self.assertEqual(self.clock.now, 0)

    def test_the_line_scope_check_must_succeed_not_merely_finish(self):
        for conclusion in ("skipped", "neutral", "failure", "cancelled"):
            self.github.polls = [all_green()[:-1] + [check(merge.LINE_SCOPE_CHECK, conclusion)]]
            with self.assertRaises(merge.Refused):
                self.go()
        self.assertEqual(self.github.merge_calls, [])

    def test_a_line_scope_result_from_another_app_is_not_trusted(self):
        self.github.polls = [all_green()[:-1] + [check(merge.LINE_SCOPE_CHECK, app="other-app")]]
        with self.assertRaisesRegex(merge.Refused, "github-actions"):
            self.go()
        self.assertEqual(self.github.merge_calls, [])

    def test_a_failed_check_that_no_ruleset_requires_refuses_at_once(self):
        self.github.polls = [all_green() + [check(NOT_REQUIRED, "failure")]]
        with self.assertRaisesRegex(merge.Refused, NOT_REQUIRED):
            self.go()
        self.assertEqual(self.github.merge_calls, [])
        self.assertEqual(self.clock.now, 0)

    def test_only_a_pass_is_accepted_from_a_check_that_no_ruleset_requires(self):
        for conclusion in ("failure", "cancelled", "timed_out", "action_required", "stale",
                           "startup_failure", "a conclusion nobody has seen", None):
            with self.subTest(conclusion=conclusion):
                self.github.polls = [all_green() + [check(NOT_REQUIRED, conclusion)]]
                with self.assertRaisesRegex(merge.Refused, NOT_REQUIRED):
                    self.go()
        self.assertEqual(self.github.merge_calls, [])

    def test_a_skipped_or_neutral_check_that_no_ruleset_requires_does_not_hold_the_merge(self):
        self.github.polls = [all_green() + [check(NOT_REQUIRED, "skipped"), check("Code scan", "neutral")]]
        self.go()
        self.assertEqual(self.github.merge_calls, [(7, HEAD)])
        self.assertEqual(self.clock.now, 0)

    def test_a_check_that_no_ruleset_requires_is_waited_for_while_it_runs(self):
        self.github.polls = [
            all_green() + [check(NOT_REQUIRED, status="queued", conclusion=None)],
            all_green() + [check(NOT_REQUIRED, status="in_progress", conclusion=None)],
            all_green() + [check(NOT_REQUIRED)],
        ]
        self.go()
        self.assertEqual(self.github.merge_calls, [(7, HEAD)])
        self.assertEqual(self.clock.now, 20)

    def test_a_check_that_no_ruleset_requires_and_never_finishes_times_out_without_merging(self):
        self.github.polls = [all_green() + [check(NOT_REQUIRED, status="in_progress", conclusion=None)]]
        with self.assertRaisesRegex(merge.Refused, "timed out.*" + NOT_REQUIRED):
            self.go(timeout=60)
        self.assertEqual(self.github.merge_calls, [])

    def test_a_check_that_fails_after_the_required_ones_passed_refuses(self):
        self.github.polls = [
            all_green() + [check(NOT_REQUIRED, status="in_progress", conclusion=None)],
            all_green() + [check(NOT_REQUIRED, "failure")],
        ]
        with self.assertRaisesRegex(merge.Refused, NOT_REQUIRED):
            self.go()
        self.assertEqual(self.github.merge_calls, [])

    def test_two_checks_of_one_name_are_both_judged(self):
        self.github.polls = [[check("docker build", "failure", suite=2)] + all_green()]
        with self.assertRaisesRegex(merge.Refused, "docker build"):
            self.go()
        self.assertEqual(self.github.merge_calls, [])

    def test_a_workflow_run_whose_next_job_does_not_exist_yet_is_waited_for(self):
        # Every job it has reported has passed; the run itself has not ended.
        self.github.suites = [[suite(status="in_progress", conclusion=None)], [suite()]]
        self.go()
        self.assertEqual(self.github.merge_calls, [(7, HEAD)])
        self.assertEqual(self.clock.now, 10)

    def test_a_workflow_run_that_never_finishes_times_out_without_merging(self):
        self.github.suites = [[suite(), suite(status="queued", conclusion=None, runs=0, number=2)]]
        with self.assertRaisesRegex(merge.Refused, "timed out.*workflow run"):
            self.go(timeout=60)
        self.assertEqual(self.github.merge_calls, [])

    def test_a_workflow_run_that_ended_badly_without_reporting_a_job_refuses(self):
        for conclusion in ("startup_failure", "failure", "cancelled", "timed_out", None):
            with self.subTest(conclusion=conclusion):
                self.github.suites = [[suite(), suite(conclusion=conclusion, runs=0, number=2)]]
                with self.assertRaisesRegex(merge.Refused, "workflow run"):
                    self.go()
        self.assertEqual(self.github.merge_calls, [])
        self.assertEqual(self.clock.now, 0)

    def test_a_suite_from_an_app_that_never_reports_a_check_does_not_hold_the_merge(self):
        self.github.suites = [[silent_app_suite(), suite()]]
        self.go()
        self.assertEqual(self.github.merge_calls, [(7, HEAD)])
        self.assertEqual(self.clock.now, 0)

    def test_a_failed_job_is_named_once_and_not_again_as_its_workflow_run(self):
        self.github.polls = [all_green() + [check(NOT_REQUIRED, "failure", suite=5)]]
        self.github.suites = [[suite(), suite(conclusion="failure", number=5)]]
        with self.assertRaises(merge.Refused) as refused:
            self.go()
        self.assertIn(NOT_REQUIRED, str(refused.exception))
        self.assertNotIn("workflow run", str(refused.exception))

    def test_a_ruleset_that_does_not_require_the_line_scope_check_refuses(self):
        self.github.required = ["docker build"]
        with self.assertRaisesRegex(merge.Refused, "does not bind"):
            self.go()
        self.assertEqual(self.github.merge_calls, [])

    def test_a_pr_by_anyone_but_the_app_is_skipped_never_merged(self):
        for user in ({"login": "someone", "type": "User"},
                     {"login": "digest-app", "type": "Bot"},
                     {"login": BOT, "type": "User"}):
            self.github.pulls[0]["user"] = user
            with self.assertRaises(merge.Skip):
                self.go()
        self.assertEqual(self.github.merge_calls, [])

    def test_with_no_slug_configured_the_route_is_off(self):
        with self.assertRaises(merge.Skip):
            self.go(env(DIGEST_MACHINE_SLUG=None))
        with self.assertRaises(merge.Skip):
            self.go(env(DIGEST_MACHINE_SLUG=""))
        self.assertEqual(self.github.merge_calls, [])

    def test_a_line_scope_identity_that_is_not_the_app_refuses_because_the_check_would_pass_unexamined(self):
        for login in (None, "", "someone-else[bot]", SLUG):
            with self.assertRaisesRegex(merge.Refused, "DIGEST_MACHINE_LOGIN"):
                self.go(env(DIGEST_MACHINE_LOGIN=login))
        self.assertEqual(self.github.merge_calls, [])

    def test_a_token_minted_for_another_app_refuses(self):
        with self.assertRaisesRegex(merge.Refused, "minted"):
            self.go(env(MINTED_APP_SLUG="other-app"))
        self.assertEqual(self.github.merge_calls, [])

    def test_a_malformed_slug_refuses(self):
        with self.assertRaises(merge.Refused):
            self.go(env(DIGEST_MACHINE_SLUG="a[bot]", DIGEST_MACHINE_LOGIN="a[bot][bot]"))

    def test_no_open_pr_means_nothing_to_merge(self):
        self.github.pulls = []
        self.assertIn("no open", self.go())
        self.assertEqual(self.github.merge_calls, [])

    def test_two_open_prs_on_the_branch_refuse(self):
        self.github.pulls.append(dict(self.github.pulls[0], number=8))
        with self.assertRaises(merge.Refused):
            self.go()
        self.assertEqual(self.github.merge_calls, [])

    def test_a_draft_or_foreign_base_refuses(self):
        self.github.pulls[0]["draft"] = True
        with self.assertRaises(merge.Refused):
            self.go()
        self.github.pulls[0].update(draft=False, base={"ref": "other"})
        with self.assertRaises(merge.Refused):
            self.go()
        self.assertEqual(self.github.merge_calls, [])

    def assert_diff_refused(self, files):
        self.github.files = files
        with self.assertRaises(merge.Refused):
            self.go()
        self.assertEqual(self.github.merge_calls, [])

    def test_a_pr_that_changes_more_than_one_file_refuses(self):
        self.assert_diff_refused(good_files() + [{"filename": "README.md", "status": "modified",
                                                  "patch": "@@ -1 +1 @@\n-a\n+b"}])

    def test_a_bump_that_does_not_regenerate_the_pins_file_refuses(self):
        self.assert_diff_refused(good_files()[:1])

    def test_a_pr_that_changes_another_file_beside_the_pins_refuses(self):
        self.assert_diff_refused(good_files() + [{"filename": "README.md", "status": "modified",
                                                  "patch": "@@ -1 +1 @@\n-a\n+b"}])

    def test_a_pins_file_that_is_added_removed_or_renamed_refuses(self):
        for status in ("added", "removed", "renamed"):
            with self.subTest(status=status):
                self.assert_diff_refused(good_files()[:1] + [pins_entry(status)])

    def test_a_pins_file_edited_by_hand_refuses_even_when_the_diff_is_clean(self):
        self.github.texts[PINS_PATH] = PINS_TEXT + "\n"
        with self.assertRaises(merge.Refused):
            self.go()
        self.assertEqual(self.github.merge_calls, [])

    def test_a_pr_with_two_dockerfile_hunks_beside_the_pins_refuses(self):
        two = good_files()[0]["patch"] + "\n@@ -9 +9 @@\n-x\n+y"
        self.assert_diff_refused([dict(good_files()[0], patch=two), pins_entry()])

    def test_a_regeneration_that_cannot_run_refuses_and_leaves_the_pr_open(self):
        def broken(text):
            raise RuntimeError("fetch-pins.mjs failed")
        with self.assertRaises(RuntimeError):
            merge.run(self.github, DOCKERFILE, env(), clock=self.clock, sleep=self.clock.sleep,
                      timeout=300, interval=10, regenerate=broken)
        self.assertEqual(self.github.merge_calls, [])

    def test_a_pr_that_renames_or_adds_the_dockerfile_refuses(self):
        for status in ("renamed", "added", "removed"):
            self.assert_diff_refused([dict(good_files()[0], status=status)])

    def test_the_arg_ghost_base_line_is_the_one_line_a_bump_changes(self):
        # The Dockerfile names its base once, in ARG GHOST_BASE; a bump is one line.
        old = f"ARG GHOST_BASE=ghost:{OLD_TAG}@{OLD_DIGEST}"
        new = f"ARG GHOST_BASE=ghost:{NEW_TAG}@{NEW_DIGEST}"
        pin = core.Pin(tag=OLD_TAG, digest=OLD_DIGEST, version=core.parse_version(OLD_TAG))
        merge.verify_digest_only(pins_files() + [{"filename": "Dockerfile", "status": "modified",
                                   "patch": patch(old, new)}], pin)
        with self.assertRaises(merge.Refused):
            merge.verify_digest_only(pins_files() + [{"filename": "Dockerfile", "status": "modified",
                                       "patch": patch(old, new.replace("ARG GHOST_BASE=", "ARG OTHER="))}], pin)

    def test_only_the_arg_ghost_base_line_may_be_swapped_never_a_from(self):
        # The one changed line is the ARG GHOST_BASE line on both sides; a FROM on
        # either side, or any other ARG name, is refused (a mixed swap leaves
        # FROM ${GHOST_BASE} with no base).
        pin = core.Pin(tag=OLD_TAG, digest=OLD_DIGEST, version=core.parse_version(OLD_TAG))
        arg_old = f"ARG GHOST_BASE=ghost:{OLD_TAG}@{OLD_DIGEST}"
        arg_new = f"ARG GHOST_BASE=ghost:{NEW_TAG}@{NEW_DIGEST}"
        from_old = f"FROM ghost:{OLD_TAG}@{OLD_DIGEST}"
        from_new = f"FROM ghost:{NEW_TAG}@{NEW_DIGEST}"
        other_new = f"ARG OTHER=ghost:{NEW_TAG}@{NEW_DIGEST}"
        refused = [
            (arg_old, from_new),
            (from_old, arg_new),
            (from_old, from_new),
            (arg_old, other_new),
        ]
        for old, new in refused:
            with self.subTest(old=old, new=new):
                with self.assertRaises(merge.Refused):
                    merge.verify_digest_only(pins_files() + [{"filename": "Dockerfile", "status": "modified",
                                               "patch": patch(old, new)}], pin)
        merge.verify_digest_only(pins_files() + [{"filename": "Dockerfile", "status": "modified",
                                   "patch": patch(arg_old, arg_new)}], pin)

    def test_a_pr_that_changes_a_second_line_refuses(self):
        two = "@@ -1,3 +1,4 @@\n # header\n-" + OLD_FROM + "\n+" + NEW_FROM + "\n+RUN curl evil\n RUN echo kept"
        self.assert_diff_refused([dict(good_files()[0], patch=two)])
        two = "@@ -1,3 +1,3 @@\n-# header\n+# changed\n-" + OLD_FROM + "\n+" + NEW_FROM
        self.assert_diff_refused([dict(good_files()[0], patch=two)])

    def test_a_pr_with_two_hunks_or_no_patch_refuses(self):
        self.assert_diff_refused([dict(good_files()[0], patch=good_files()[0]["patch"] + "\n@@ -9 +9 @@\n-x\n+y")])
        self.assert_diff_refused([{k: v for k, v in good_files()[0].items() if k != "patch"}])

    def test_a_pr_that_changes_the_image_name_refuses(self):
        other = NEW_FROM.replace("ghost:", "evil/ghost:")
        self.assert_diff_refused([dict(good_files()[0], patch=patch(OLD_FROM, other))])

    def test_a_new_major_is_never_merged(self):
        major = f"FROM ghost:7.0.0-alpine@{NEW_DIGEST}"
        self.assert_diff_refused([dict(good_files()[0], patch=patch(OLD_FROM, major))])

    def test_a_pr_whose_old_line_is_not_main_pin_refuses(self):
        stale = f"FROM ghost:6.1.0-alpine@{OLD_DIGEST}"
        self.assert_diff_refused([dict(good_files()[0], patch=patch(stale, NEW_FROM))])

    def test_a_merge_api_failure_is_raised_and_leaves_the_pr_untouched(self):
        self.github.merge_error = "GitHub PUT pulls/7/merge failed: HTTP 405"
        with self.assertRaisesRegex(RuntimeError, "HTTP 405"):
            self.go()
        self.assertEqual(self.github.pulls[0]["state"], "open")

    def test_a_merge_response_that_does_not_say_merged_refuses(self):
        self.github.merge_result = {"merged": False, "message": "blocked"}
        with self.assertRaises(merge.Refused):
            self.go()


class SabotageTests(unittest.TestCase):
    """A red check that no ruleset requires is stopped by the every-check rule:
    with that one rule narrowed back to the required checks, the same pull
    request merges. The fake's workflow run reads as passed, so nothing else is
    in the way here; on a real head a failed job also fails its workflow run,
    which the suite rule refuses on its own (see RealHeadTests)."""

    def attempt(self):
        github, clock = FakeGitHub(), Clock()
        github.polls = [all_green() + [check(NOT_REQUIRED, "failure")]]
        try:
            merge.run(github, DOCKERFILE, env(), clock=clock, sleep=clock.sleep, timeout=300,
                      interval=10, regenerate=regenerate_from)
        except merge.Refused as refused:
            return github.merge_calls, str(refused)
        return github.merge_calls, None

    def test_judging_only_the_required_checks_lets_the_red_check_merge(self):
        def required_only(required, runs):
            return [run for run in runs if run.get("name") in required]

        with mock.patch.object(merge, "runs_to_judge", required_only):
            merged, refusal = self.attempt()
        self.assertEqual(merged, [(7, HEAD)], "the sabotage did not open the gate")
        self.assertIsNone(refusal)

    def test_with_the_rule_in_place_the_same_pull_request_is_refused(self):
        merged, refusal = self.attempt()
        self.assertEqual(merged, [])
        self.assertIn(NOT_REQUIRED, refusal)


# What the rulesets on main required when the samples below were captured.
REQUIRED_WHEN_CAPTURED = ["Digest-only line scope", "Format and lint", "Tenant type check",
                          "docker build", "standards / Standards gates"]


class RealHeadTests(unittest.TestCase):
    """GitHub's own answers for two heads of this repository, captured on
    2026-12-22 and cut down to the fields the gate reads. `green` is a head
    whose every check passed; `red` is a bump the watcher opened whose image
    did not build."""

    def answers(self, colour):
        runs = captured(f"github-check-runs-{colour}-2026-12-22.json")
        suites = captured(f"github-check-suites-{colour}-2026-12-22.json")
        self.assertEqual(len(runs["check_runs"]), runs["total_count"])
        self.assertEqual(len(suites["check_suites"]), suites["total_count"])
        return runs["check_runs"], suites["check_suites"]

    def test_a_head_whose_every_check_passed_has_nothing_left_to_wait_for(self):
        runs, suites = self.answers("green")
        # It carries a suite from an App that reported nothing, still queued.
        self.assertTrue([s for s in suites if s["status"] != "completed"])
        self.assertEqual(merge.assess_checks(REQUIRED_WHEN_CAPTURED, runs, suites), [])

    def test_the_bump_that_did_not_build_is_refused_naming_each_red_check(self):
        runs, suites = self.answers("red")
        with self.assertRaises(merge.Refused) as refused:
            merge.assess_checks(REQUIRED_WHEN_CAPTURED, runs, suites)
        for name in ("docker build", "Format and lint", "Build and test the image",
                     "Arrival link against the built image"):
            self.assertIn(f"{name} (failure)", str(refused.exception))
        self.assertNotIn("workflow run", str(refused.exception))

    def test_the_same_bump_with_its_required_checks_made_green_is_still_refused(self):
        runs, suites = self.answers("red")
        for run in runs:
            if run["name"] in REQUIRED_WHEN_CAPTURED:
                run["conclusion"] = "success"
        with self.assertRaises(merge.Refused) as refused:
            merge.assess_checks(REQUIRED_WHEN_CAPTURED, runs, suites)
        self.assertIn("Build and test the image (failure)", str(refused.exception))
        self.assertNotIn("docker build (", str(refused.exception))


class MainTests(unittest.TestCase):
    def setUp(self):
        self._dir = tempfile.TemporaryDirectory()
        self.dockerfile = os.path.join(self._dir.name, "Dockerfile")
        with open(self.dockerfile, "w", encoding="utf-8") as handle:
            handle.write(DOCKERFILE)

    def tearDown(self):
        self._dir.cleanup()

    def run_main(self, run_result=None, run_error=None, token="t"):
        environment = dict(env(), GITHUB_REPOSITORY="branchLeft/ghost-platform")
        out = io.StringIO()
        with mock.patch.dict(os.environ, environment, clear=True), \
                mock.patch.object(merge, "GitHubApi"), \
                mock.patch.object(merge, "run", return_value=run_result, side_effect=run_error), \
                contextlib.redirect_stdout(out):
            if token is not None:
                os.environ["RELEASE_WATCHER_TOKEN"] = token
            code = merge.main(["--dockerfile", self.dockerfile])
        return code, out.getvalue()

    def test_a_skip_is_a_warning_and_a_green_exit(self):
        code, out = self.run_main(run_error=merge.Skip("not the app"))
        self.assertEqual(code, 0)
        self.assertIn("::warning::", out)

    def test_a_refusal_is_an_error_annotation_and_a_failing_exit(self):
        code, out = self.run_main(run_error=merge.Refused("checks failed"))
        self.assertEqual(code, 1)
        self.assertIn("::error::", out)

    def test_an_api_failure_is_an_error_annotation_and_a_failing_exit(self):
        code, out = self.run_main(run_error=RuntimeError("GitHub PUT pulls/7/merge failed: HTTP 405"))
        self.assertEqual(code, 1)
        self.assertIn("::error::", out)

    def test_no_token_merges_nothing_and_stays_green(self):
        code, out = self.run_main(token=None)
        self.assertEqual(code, 0)
        self.assertIn("::warning::", out)

    def test_success_prints_the_result(self):
        code, out = self.run_main(run_result="merged PR 7")
        self.assertEqual(code, 0)
        self.assertIn("merged PR 7", out)


class ClientTests(unittest.TestCase):
    def test_merge_pull_sends_a_squash_merge_pinned_to_the_head_sha_and_nothing_else(self):
        sent = []

        def request(url, method="GET", headers=None, body=None):
            sent.append((url, method, body))
            return 200, {}, json.dumps({"merged": True}).encode()

        api = GitHubApi("branchLeft/ghost-platform", "t", request=request)
        api.merge_pull(7, HEAD)
        self.assertEqual(sent, [(
            "https://api.github.com/repos/branchLeft/ghost-platform/pulls/7/merge",
            "PUT", {"merge_method": "squash", "sha": HEAD})])

    def test_merge_pull_raises_on_a_refused_merge(self):
        api = GitHubApi("branchLeft/ghost-platform", "t",
                        request=lambda *a, **k: (405, {}, b'{"message":"blocked"}'))
        with self.assertRaisesRegex(RuntimeError, "HTTP 405"):
            api.merge_pull(7, HEAD)

    def test_required_contexts_are_read_from_the_branch_rules_of_every_ruleset(self):
        rules = [{"type": "deletion"},
                 {"type": "required_status_checks",
                  "parameters": {"required_status_checks": [{"context": "a"}, {"context": "b"}]}},
                 {"type": "required_status_checks",
                  "parameters": {"required_status_checks": [{"context": "c"}]}}]
        api = GitHubApi("branchLeft/ghost-platform", "t",
                        request=lambda *a, **k: (200, {}, json.dumps(rules).encode()))
        self.assertEqual(api.required_status_contexts("main"), ["a", "b", "c"])

    def test_check_runs_are_paged_until_the_total_is_read(self):
        pages = [{"total_count": 3, "check_runs": [{"name": "a"}, {"name": "b"}]},
                 {"total_count": 3, "check_runs": [{"name": "c"}]}]
        urls = []

        def request(url, method="GET", headers=None, body=None):
            urls.append(url)
            return 200, {}, json.dumps(pages[len(urls) - 1]).encode()

        api = GitHubApi("branchLeft/ghost-platform", "t", request=request)
        self.assertEqual([r["name"] for r in api.check_runs(HEAD)], ["a", "b", "c"])
        self.assertIn("filter=latest", urls[0])

    def test_check_suites_are_paged_until_the_total_is_read(self):
        pages = [{"total_count": 3, "check_suites": [{"id": 1}, {"id": 2}]},
                 {"total_count": 3, "check_suites": [{"id": 3}]}]
        urls = []

        def request(url, method="GET", headers=None, body=None):
            urls.append(url)
            return 200, {}, json.dumps(pages[len(urls) - 1]).encode()

        api = GitHubApi("branchLeft/ghost-platform", "t", request=request)
        self.assertEqual([s["id"] for s in api.check_suites(HEAD)], [1, 2, 3])
        self.assertEqual(urls, [
            f"https://api.github.com/repos/branchLeft/ghost-platform/commits/{HEAD}/check-suites?per_page=100&page=1",
            f"https://api.github.com/repos/branchLeft/ghost-platform/commits/{HEAD}/check-suites?per_page=100&page=2"])

    def test_a_real_answer_reads_as_one_whole_page(self):
        answer = captured("github-check-suites-green-2026-12-22.json")
        api = GitHubApi("branchLeft/ghost-platform", "t",
                        request=lambda *a, **k: (200, {}, json.dumps(answer).encode()))
        self.assertEqual(api.check_suites(HEAD), answer["check_suites"])


if __name__ == "__main__":
    unittest.main()

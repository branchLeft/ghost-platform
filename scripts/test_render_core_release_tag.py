"""Unit tests for render_core_release_tag.py. The GitHub calls are replaced by fakes."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import render_core_release_tag as release_tag
from render_core_release_tag import ReleaseError, decide, plan

SHA = "a" * 40
OTHER = "b" * 40
RELEASE_PULL = {
    "head": {"ref": "changeset-release/render-core", "repo": {"full_name": "branchLeft/ghost-platform"}},
    "base": {"ref": "main", "repo": {"full_name": "branchLeft/ghost-platform"}},
    "merged_at": "2026-12-20T10:00:00Z",
    "merge_commit_sha": SHA,
}
ORDINARY_PULL = {
    "head": {"ref": "some-feature", "repo": {"full_name": "branchLeft/ghost-platform"}},
    "base": {"ref": "main", "repo": {"full_name": "branchLeft/ghost-platform"}},
    "merged_at": "2026-12-20T10:00:00Z",
    "merge_commit_sha": SHA,
}
APP_TAGGER = {"name": "branchleft-release[bot]", "email": "1+branchleft-release[bot]@users.noreply.github.com"}


class DecideTest(unittest.TestCase):
    def test_release_merge_cuts_the_package_tag(self) -> None:
        self.assertEqual(decide([RELEASE_PULL], SHA, "0.12.0", False, 0).tag, "render-core-v0.12.0")

    def test_ordinary_merge_cuts_nothing(self) -> None:
        self.assertFalse(decide([RELEASE_PULL], OTHER, "0.12.0", False, 0).cut)
        self.assertFalse(decide([], SHA, "0.12.0", False, 0).cut)

    def test_ordinary_pull_request_merge_cuts_nothing_even_with_untagged_version(self) -> None:
        # The first run after this workflow merges: package.json says 0.12.0, no tag exists,
        # and the merge is an ordinary pull request. Nothing is cut.
        self.assertFalse(decide([ORDINARY_PULL], SHA, "0.12.0", False, 0).cut)

    def test_fork_branch_with_the_release_name_does_not_count(self) -> None:
        fork = json.loads(json.dumps(RELEASE_PULL))
        fork["head"]["repo"]["full_name"] = "someone/ghost-platform"
        self.assertFalse(decide([fork], SHA, "0.12.0", False, 0).cut)

    def test_unmerged_pull_request_does_not_count(self) -> None:
        unmerged = dict(RELEASE_PULL, merged_at=None)
        self.assertFalse(decide([unmerged], SHA, "0.12.0", False, 0).cut)

    def test_pending_changesets_refuse(self) -> None:
        with self.assertRaisesRegex(ReleaseError, "pending"):
            decide([RELEASE_PULL], SHA, "0.12.0", False, 1)

    def test_existing_tag_refuses(self) -> None:
        with self.assertRaisesRegex(ReleaseError, "already exists"):
            decide([RELEASE_PULL], SHA, "0.12.0", True, 0)

    def test_non_plain_version_refuses(self) -> None:
        with self.assertRaisesRegex(ReleaseError, "not plain"):
            decide([RELEASE_PULL], SHA, "0.12.0-rc.1", False, 0)


class PlanTest(unittest.TestCase):
    """plan() reads the real manifest layout; an ordinary merge must not even read the version."""

    def _root(self, version: str) -> Path:
        directory = Path(tempfile.mkdtemp())
        (directory / "render-core").mkdir(parents=True)
        (directory / "render-core/package.json").write_text(json.dumps({"version": version}))
        return directory

    def test_ordinary_merge_of_main_at_0_12_0_cuts_nothing(self) -> None:
        root = self._root("0.12.0")
        with mock.patch.object(release_tag, "pulls_for", return_value=[ORDINARY_PULL]), \
             mock.patch.object(release_tag, "tag_exists", side_effect=AssertionError("must not look up a tag")):
            self.assertFalse(plan("branchLeft/ghost-platform", SHA, root).cut)

    def test_release_merge_at_0_12_0_cuts_render_core_v0_12_0(self) -> None:
        root = self._root("0.12.0")
        with mock.patch.object(release_tag, "pulls_for", return_value=[RELEASE_PULL]), \
             mock.patch.object(release_tag, "tag_exists", return_value=False):
            self.assertEqual(plan("branchLeft/ghost-platform", SHA, root).tag, "render-core-v0.12.0")


class CutTest(unittest.TestCase):
    def _root(self, version: str) -> Path:
        directory = Path(tempfile.mkdtemp())
        (directory / "render-core").mkdir(parents=True)
        (directory / "render-core/package.json").write_text(json.dumps({"version": version}))
        return directory

    def _run(self, *, head: str = SHA, tag: str = "render-core-v0.12.0", version: str = "0.12.0",
             tagger: dict[str, str] = APP_TAGGER, calls: list[tuple[str, str]] | None = None) -> None:
        calls = calls if calls is not None else []

        def fake_api(method: str, endpoint: str, fields: dict[str, str]) -> object:
            calls.append((method, endpoint))
            if endpoint.endswith("/pulls"):
                return [RELEASE_PULL]
            if endpoint.endswith("/git/tags") and method == "POST":
                return {"sha": "t" * 40}
            if endpoint.endswith("/git/tags/" + "t" * 40):
                return {"tagger": tagger}
            if endpoint.endswith("/git/refs") and method == "POST":
                return {}
            raise AssertionError(endpoint)

        root = self._root(version)
        with mock.patch.object(release_tag, "checkout_head", return_value=head), \
             mock.patch.object(release_tag, "tag_exists", return_value=False), \
             mock.patch.object(release_tag, "gh_api", side_effect=fake_api):
            release_tag.cut("branchLeft/ghost-platform", SHA, tag, root)

    def test_cut_creates_tag_and_ref_once(self) -> None:
        calls: list[tuple[str, str]] = []
        self._run(calls=calls)
        self.assertIn(("POST", "repos/branchLeft/ghost-platform/git/refs"), calls)

    def test_tag_that_disagrees_with_package_json_refuses(self) -> None:
        calls: list[tuple[str, str]] = []
        with self.assertRaisesRegex(ReleaseError, "not the tag package.json names"):
            self._run(tag="render-core-v0.12.1", calls=calls)
        self.assertNotIn(("POST", "repos/branchLeft/ghost-platform/git/tags"), calls)

    def test_checkout_not_at_sha_refuses(self) -> None:
        with self.assertRaisesRegex(ReleaseError, "checkout HEAD"):
            self._run(head=OTHER)

    def test_non_app_tagger_creates_no_ref(self) -> None:
        calls: list[tuple[str, str]] = []
        with self.assertRaisesRegex(ReleaseError, "tagger is not"):
            self._run(tagger={"name": "someone", "email": "x@example.com"}, calls=calls)
        self.assertNotIn(("POST", "repos/branchLeft/ghost-platform/git/refs"), calls)


WORKFLOW = Path(__file__).resolve().parents[1] / ".github/workflows/render-core-release.yml"


class WorkflowConcurrencyTest(unittest.TestCase):
    """A newer push must never cancel a pending cut-tag run, so the tag cut is never lost."""

    def _workflow(self) -> dict[str, object]:
        import yaml

        loaded = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
        self.assertIsInstance(loaded, dict)
        return loaded

    def test_workflow_level_group_is_per_run_not_shared(self) -> None:
        group = str(self._workflow()["concurrency"]["group"])
        self.assertIn("github.run_id", group)
        self.assertNotIn("render-core-release-pr", group)

    def test_cut_tag_is_per_sha_and_never_cancelled(self) -> None:
        cut = self._workflow()["jobs"]["cut-tag"]["concurrency"]
        self.assertIn("github.sha", str(cut["group"]))
        self.assertIs(cut["cancel-in-progress"], False)

    def test_release_pr_job_has_its_own_group_that_is_never_cancelled(self) -> None:
        release = self._workflow()["jobs"]["release-pr"]["concurrency"]
        self.assertEqual(release["group"], "render-core-release-pr")
        self.assertIs(release["cancel-in-progress"], False)

    def test_no_job_shares_a_group_with_cut_tag(self) -> None:
        jobs = self._workflow()["jobs"]
        self.assertNotEqual(jobs["release-pr"]["concurrency"]["group"], jobs["cut-tag"]["concurrency"]["group"])


if __name__ == "__main__":
    unittest.main()

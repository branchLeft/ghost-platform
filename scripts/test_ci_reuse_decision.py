"""The reuse decision fails closed: it reuses only a tree that already passed the image job."""

from __future__ import annotations

import unittest
from typing import Any

from ci_reuse_decision import (
    GATE_JOB,
    IMAGE_JOB,
    Candidate,
    collect,
    decide,
    main,
)

SHA = "a" * 40
HEAD = "b" * 40
BASE = "c" * 40
TREE = "1" * 40
OTHER_TREE = "2" * 40
GOOD_JOBS = ((IMAGE_JOB, "success"), (GATE_JOB, "success"))


def candidate(
    *,
    tree: str = TREE,
    ancestor: bool = True,
    run: str = "success",
    jobs: tuple[tuple[str, str], ...] = GOOD_JOBS,
) -> Candidate:
    return Candidate(head_tree=tree, base_is_ancestor=ancestor, run_conclusion=run, job_conclusions=jobs)


class DecideTable(unittest.TestCase):
    def test_every_case(self) -> None:
        cases: list[tuple[str, str, list[Candidate], str]] = [
            ("same tree, image job and gate passed", TREE, [candidate()], "reuse"),
            ("one good candidate among bad ones", TREE, [candidate(run="failure"), candidate()], "reuse"),
            ("no candidate", TREE, [], "run"),
            ("different tree", TREE, [candidate(tree=OTHER_TREE)], "run"),
            ("empty pushed tree", "", [candidate(tree="")], "run"),
            ("base is not an ancestor of the head", TREE, [candidate(ancestor=False)], "run"),
            ("run failed", TREE, [candidate(run="failure")], "run"),
            ("run cancelled", TREE, [candidate(run="cancelled")], "run"),
            ("image job skipped", TREE, [candidate(jobs=((IMAGE_JOB, "skipped"), (GATE_JOB, "success")))], "run"),
            ("image job failed", TREE, [candidate(jobs=((IMAGE_JOB, "failure"), (GATE_JOB, "success")))], "run"),
            ("gate failed", TREE, [candidate(jobs=((IMAGE_JOB, "success"), (GATE_JOB, "failure")))], "run"),
            ("image job missing", TREE, [candidate(jobs=((GATE_JOB, "success"),))], "run"),
            ("gate missing", TREE, [candidate(jobs=((IMAGE_JOB, "success"),))], "run"),
            ("no jobs", TREE, [candidate(jobs=())], "run"),
        ]
        for name, push_tree, candidates, expected in cases:
            with self.subTest(case=name):
                self.assertEqual(expected, decide(push_tree, candidates))


def fake_api(
    *,
    pull: dict[str, Any] | None = None,
    head_tree: str = TREE,
    compare_status: str = "ahead",
    conclusion: str = "success",
    job_results: tuple[tuple[str, str], ...] = GOOD_JOBS,
    run_head_sha: str = HEAD,
    run_pulls: list[dict[str, Any]] | None = None,
    parents: list[dict[str, str]] | None = None,
) -> Any:
    """A GitHub API double answering the paths ``collect`` reads."""
    merged = {"number": 7, "merged_at": "2026-11-28T10:00:00Z", "merge_commit_sha": SHA, "head": {"sha": HEAD}}
    pulls = [merged if pull is None else pull]
    # GitHub leaves a run's pull_requests empty once its pull request is merged.
    pull_requests = [] if run_pulls is None else run_pulls
    pushed_parents = [{"sha": BASE}] if parents is None else parents

    def api(path: str) -> Any:
        if path == f"repos/o/r/git/commits/{SHA}":
            return {"tree": {"sha": TREE}, "parents": pushed_parents}
        if path == f"repos/o/r/git/commits/{HEAD}":
            return {"tree": {"sha": head_tree}}
        if path.startswith(f"repos/o/r/commits/{SHA}/pulls"):
            return pulls
        if path.startswith("repos/o/r/actions/workflows/build.yml/runs"):
            return {
                "workflow_runs": [
                    {"id": 99, "head_sha": run_head_sha, "conclusion": conclusion, "pull_requests": pull_requests}
                ]
            }
        if path == f"repos/o/r/compare/{BASE}...{HEAD}":
            return {"status": compare_status}
        if path.startswith("repos/o/r/actions/runs/99/jobs"):
            return {"jobs": [{"name": name, "conclusion": result} for name, result in job_results]}
        raise AssertionError(f"unexpected API path {path}")

    return api


def outcome(api: Any) -> str:
    push_tree, candidates = collect("o/r", SHA, api)
    return decide(push_tree, candidates)


class CollectTable(unittest.TestCase):
    def test_merged_pull_request_that_passed_is_reused(self) -> None:
        self.assertEqual("reuse", outcome(fake_api()))

    def test_head_tree_differs_from_pushed_tree(self) -> None:
        self.assertEqual("run", outcome(fake_api(head_tree=OTHER_TREE)))

    def test_pull_request_not_merged(self) -> None:
        unmerged = {"number": 7, "merged_at": None, "merge_commit_sha": SHA, "head": {"sha": HEAD}}
        self.assertEqual("run", outcome(fake_api(pull=unmerged)))

    def test_pushed_commit_is_not_the_merge_commit(self) -> None:
        other = {"number": 7, "merged_at": "x", "merge_commit_sha": "d" * 40, "head": {"sha": HEAD}}
        self.assertEqual("run", outcome(fake_api(pull=other)))

    def test_base_diverged_from_head(self) -> None:
        self.assertEqual("run", outcome(fake_api(compare_status="diverged")))

    def test_merged_run_with_empty_pull_requests_is_reused(self) -> None:
        # The shape GitHub returns for a merged pull request's run.
        self.assertEqual("reuse", outcome(fake_api(run_pulls=[])))

    def test_run_pull_requests_list_is_never_read(self) -> None:
        wrong = [{"number": 8, "base": {"sha": "f" * 40}}]
        self.assertEqual("reuse", outcome(fake_api(run_pulls=wrong)))

    def test_pushed_commit_without_a_parent(self) -> None:
        self.assertEqual("run", outcome(fake_api(parents=[])))

    def test_run_on_another_head(self) -> None:
        self.assertEqual("run", outcome(fake_api(run_head_sha="e" * 40)))

    def test_image_job_skipped_in_the_pull_request_run(self) -> None:
        skipped = ((IMAGE_JOB, "skipped"), (GATE_JOB, "success"))
        self.assertEqual("run", outcome(fake_api(job_results=skipped)))

    def test_failed_run(self) -> None:
        self.assertEqual("run", outcome(fake_api(conclusion="failure")))


class MainFailsClosed(unittest.TestCase):
    def test_unreadable_api_prints_run_and_exits_zero(self) -> None:
        import contextlib
        import io
        from unittest import mock

        out = io.StringIO()
        with (
            mock.patch("ci_reuse_decision.gh_api", side_effect=RuntimeError("no network")),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(io.StringIO()),
        ):
            code = main(["x", "--repo", "o/r", "--sha", SHA])
        self.assertEqual(0, code)
        self.assertEqual("run\n", out.getvalue())


if __name__ == "__main__":
    unittest.main()

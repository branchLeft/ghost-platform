"""The promotion trigger's input derivation: a Ghost pin change since the last processed commit, and nothing else, is a release.

Run: python3 -m unittest discover -s scripts -p 'test_derive_promotion_inputs.py'
"""

from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from typing import Any, List, Mapping, Optional, Tuple
from unittest import mock

import derive_promotion_inputs as derive

SHA = "a" * 40
IMAGE = "ghcr.io/example/tenant"
DIGEST = "sha256:" + "b" * 64
PIN_OLD = "FROM ghost:6.77.0-alpine@sha256:" + "1" * 64
PIN_NEW = "FROM ghost:6.78.0-alpine@sha256:" + "2" * 64
PIN_NEW_OTHER_DIGEST = "FROM ghost:6.78.0-alpine@sha256:" + "3" * 64


def dockerfile(pin: str) -> str:
    return f"# header\n{pin}\nRUN true\n"


BASE = "c" * 40
REPO = "example/platform"
WORKFLOW = "promote-candidate-trigger.yml"
PUSH_WORKFLOW = "registry-push.yml"


def reader(head: str, parent: str, baseline: str = "") -> derive.ReadFile:
    """The Dockerfile at the head, at its parent and, when given, at the baseline commit."""

    def read(revision: str, path: str) -> str:
        if path != "Dockerfile":
            raise derive.DeriveError("unexpected path")
        if revision == BASE:
            if not baseline:
                raise derive.DeriveError("no baseline commit in this world")
            return baseline
        return head if not revision.endswith("^") else parent

    return read


def run(run_id: int, sha: str, **overrides: Any) -> Mapping[str, Any]:
    return {"id": run_id, "display_title": f"Trigger candidate promotion for {sha}", **overrides}


def job(conclusion: str, name: str = "trigger") -> Mapping[str, Any]:
    return {"name": name, "conclusion": conclusion}


class World:
    """The public reads: the registry's token and manifest head, and the run history."""

    def __init__(
        self,
        digest: str = DIGEST,
        token_status: int = 200,
        head_status: int = 200,
        runs: Optional[List[Mapping[str, Any]]] = None,
        jobs: Optional[Mapping[int, List[Mapping[str, Any]]]] = None,
        api_status: int = 200,
        api_body: Optional[bytes] = None,
        push_runs: Optional[List[Mapping[str, Any]]] = None,
        history_status: Optional[int] = None,
    ) -> None:
        self.digest = digest
        self.token_status = token_status
        self.head_status = head_status
        self.runs = runs if runs is not None else []
        self.jobs = jobs if jobs is not None else {}
        self.api_status = api_status
        # The trigger's own run history; it follows api_status unless a test splits the two.
        self.history_status = api_status if history_status is None else history_status
        self.api_body = api_body
        self.push_runs = push_runs if push_runs is not None else [{"head_sha": SHA, "head_branch": "main"}]
        self.urls: List[str] = []

    def __call__(self, method: str, url: str, headers: Mapping[str, str]) -> Tuple[int, Mapping[str, str], bytes]:
        self.urls.append(url)
        if url.startswith("https://api.github.com/"):
            assert headers["Authorization"] == "Bearer tok"
            if self.api_body is not None:
                return self.api_status, {}, self.api_body
            if f"/workflows/{PUSH_WORKFLOW}/runs?" in url:
                assert f"head_sha={SHA}&branch=main&event=push&status=success" in url, url
                return self.api_status, {}, json.dumps({"workflow_runs": self.push_runs}).encode()
            if "/runs?" in url:
                assert f"/workflows/{WORKFLOW}/runs?status=success" in url, url
                return self.history_status, {}, json.dumps({"workflow_runs": self.runs}).encode()
            run_id = int(url.split("/runs/")[1].split("/")[0])
            return self.history_status, {}, json.dumps({"jobs": self.jobs.get(run_id, [])}).encode()
        if "/token" in url:
            return self.token_status, {}, b'{"token":"t0k"}'
        assert method == "HEAD" and url.endswith(f"/manifests/{SHA}"), url
        assert headers["Authorization"] == "Bearer t0k"
        return self.head_status, {"docker-content-digest": self.digest}, b""


class PinTests(unittest.TestCase):
    def test_reads_the_plain_release_tag(self) -> None:
        self.assertEqual(derive.ghost_pin(dockerfile(PIN_NEW)), "v6.78.0")

    def test_refuses_no_pin_two_pins_and_an_unpinned_reference(self) -> None:
        for bad in [
            "RUN true\n",
            f"{PIN_OLD}\n{PIN_NEW}\n",
            "FROM ghost:6.78.0-alpine\n",
            "FROM ghost:latest@sha256:" + "1" * 64 + "\n",
            "FROM ghost:6.78.0-alpine@sha256:" + "1" * 64 + " AS base\n",
        ]:
            with self.subTest(bad=bad), self.assertRaises(derive.DeriveError):
                derive.ghost_pin(bad)


class DeriveTests(unittest.TestCase):
    def test_a_changed_pin_is_a_release(self) -> None:
        self.assertEqual(derive.derive(dockerfile(PIN_NEW), dockerfile(PIN_OLD)), ("v6.77.0", "v6.78.0"))

    def test_the_same_pin_is_not_a_release_even_when_the_digest_moved(self) -> None:
        self.assertIsNone(derive.derive(dockerfile(PIN_NEW), dockerfile(PIN_NEW_OTHER_DIGEST)))

    def test_an_unreadable_pin_on_either_side_raises_rather_than_skipping(self) -> None:
        with self.assertRaises(derive.DeriveError):
            derive.derive("nothing\n", dockerfile(PIN_OLD))
        with self.assertRaises(derive.DeriveError):
            derive.derive(dockerfile(PIN_NEW), "nothing\n")


class RegistryTests(unittest.TestCase):
    def test_reads_the_digest_of_the_commits_tag(self) -> None:
        self.assertEqual(derive.registry_digest(IMAGE, SHA, World()), DIGEST)

    def test_refuses_a_malformed_or_missing_digest_and_a_failed_read(self) -> None:
        for world in [World(digest="sha256:abc"), World(digest=""), World(head_status=404), World(token_status=401)]:
            with self.subTest(), self.assertRaises(derive.DeriveError):
                derive.registry_digest(IMAGE, SHA, world)

    def test_refuses_an_image_that_is_not_on_ghcr(self) -> None:
        with self.assertRaises(derive.DeriveError):
            derive.registry_digest("example.com/o/n", SHA, World())


class LastProcessedTests(unittest.TestCase):
    def last(self, world: World, token: str = "tok") -> Optional[str]:
        return derive.last_processed_sha(REPO, WORKFLOW, token, world)

    def test_none_when_the_trigger_has_never_succeeded(self) -> None:
        self.assertIsNone(self.last(World()))

    def test_the_newest_run_whose_trigger_job_succeeded_names_the_baseline(self) -> None:
        world = World(
            runs=[run(3, "3" * 40), run(2, "2" * 40)],
            jobs={3: [job("success")], 2: [job("success")]},
        )
        self.assertEqual(self.last(world), "3" * 40)

    def test_a_run_whose_trigger_job_was_skipped_or_failed_is_not_a_baseline(self) -> None:
        # A run can read as successful while its job was skipped (a push run that was cancelled).
        world = World(
            runs=[run(3, "3" * 40), run(2, "2" * 40), run(1, "1" * 40)],
            jobs={3: [job("skipped")], 2: [job("cancelled")], 1: [job("success")]},
        )
        self.assertEqual(self.last(world), "1" * 40)

    def test_a_job_of_another_name_does_not_count(self) -> None:
        world = World(runs=[run(1, "1" * 40)], jobs={1: [job("success", name="other")]})
        with self.assertRaises(derive.DeriveError):
            self.last(world)

    def test_no_usable_run_among_the_newest_raises_rather_than_reading_as_none(self) -> None:
        world = World(runs=[run(1, "1" * 40)], jobs={1: [job("skipped")]})
        with self.assertRaises(derive.DeriveError):
            self.last(world)

    def test_an_unreadable_history_raises_and_is_never_read_as_nothing_processed(self) -> None:
        good = World(runs=[run(1, "1" * 40)], jobs={1: [job("success")]})
        for world in [
            World(api_status=403),
            World(api_body=b"not json"),
            World(api_body=b"[]"),
            World(api_body=b'{"workflow_runs": {}}'),
            World(runs=[run(1, "1" * 40, display_title="Push tenant image")], jobs={1: [job("success")]}),
            World(runs=[run(1, "A" * 40)], jobs={1: [job("success")]}),
            World(runs=[{"id": "x", "display_title": "t"}]),
        ]:
            with self.subTest(), self.assertRaises(derive.DeriveError):
                self.last(world)
        self.assertEqual(self.last(good), "1" * 40)

    def test_refuses_a_missing_token_and_a_malformed_repository_or_file(self) -> None:
        with self.assertRaises(derive.DeriveError):
            self.last(World(), token="")
        for repo, workflow in [("not a repo", WORKFLOW), (REPO, "../x.yml"), (REPO, "x.txt")]:
            with self.subTest(repo=repo, workflow=workflow), self.assertRaises(derive.DeriveError):
                derive.last_processed_sha(repo, workflow, "tok", World())


class PushSucceededTests(unittest.TestCase):
    def check(self, world: World, token: str = "tok", sha: str = SHA) -> None:
        derive.push_succeeded(REPO, PUSH_WORKFLOW, sha, token, world)

    def test_passes_when_a_successful_push_run_on_main_built_the_commit(self) -> None:
        self.check(World())

    def test_refuses_a_commit_with_no_successful_push_run(self) -> None:
        # Still running, failed, cancelled and never started all list nothing under status=success.
        with self.assertRaises(derive.DeriveError):
            self.check(World(push_runs=[]))

    def test_refuses_a_run_of_another_commit_or_branch_even_if_the_listing_returns_it(self) -> None:
        other: List[List[Mapping[str, Any]]] = [
            [{"head_sha": "d" * 40, "head_branch": "main"}],
            [{"head_sha": SHA, "head_branch": "feature"}],
        ]
        for runs in other:
            with self.subTest(runs=runs), self.assertRaises(derive.DeriveError):
                self.check(World(push_runs=runs))

    def test_refuses_an_unreadable_listing_a_missing_token_and_malformed_names(self) -> None:
        for world, token in [(World(api_status=500), "tok"), (World(api_body=b"nope"), "tok"), (World(api_body=b"{}"), "tok"), (World(), "")]:
            with self.subTest(status=world.api_status, token=token), self.assertRaises(derive.DeriveError):
                self.check(world, token)
        for repo, workflow, sha in [("not a repo", PUSH_WORKFLOW, SHA), (REPO, "../x.yml", SHA), (REPO, PUSH_WORKFLOW, "main")]:
            with self.subTest(repo=repo, workflow=workflow, sha=sha), self.assertRaises(derive.DeriveError):
                derive.push_succeeded(repo, workflow, sha, "tok", World())


class OutputTests(unittest.TestCase):
    def go(self, head: str, parent: str, world: World, baseline: Optional[str] = None, base_pin: str = "") -> Mapping[str, str]:
        return derive.outputs(SHA, IMAGE, reader(head, parent, base_pin), world, baseline)

    def test_a_changed_pin_names_digest_version_and_from_version(self) -> None:
        self.assertEqual(
            self.go(dockerfile(PIN_NEW), dockerfile(PIN_OLD), World()),
            {"promote": "true", "image-digest": DIGEST, "version": "v6.78.0", "from-version": "v6.77.0"},
        )

    def test_the_same_pin_is_not_a_release_and_reads_no_registry(self) -> None:
        world = World()
        self.assertEqual(self.go(dockerfile(PIN_NEW), dockerfile(PIN_NEW_OTHER_DIGEST), world), {"promote": "false"})
        self.assertEqual(world.urls, [])

    def test_a_downgrade_is_still_a_changed_pin(self) -> None:
        got = self.go(dockerfile(PIN_OLD), dockerfile(PIN_NEW), World())
        self.assertEqual((got["version"], got["from-version"]), ("v6.77.0", "v6.78.0"))

    def test_a_pin_change_whose_push_run_was_dropped_is_promoted_by_the_next_commit(self) -> None:
        # The commit that moved the pin never reached the trigger (its push run was cancelled or
        # failed), so its child sees the new pin in both itself and its parent. Against the parent
        # that is no change and the release is lost; against the last processed commit it is one.
        head, parent, base = dockerfile(PIN_NEW), dockerfile(PIN_NEW), dockerfile(PIN_OLD)
        self.assertEqual(self.go(head, parent, World()), {"promote": "false"})
        self.assertEqual(
            self.go(head, parent, World(), baseline=BASE, base_pin=base),
            {"promote": "true", "image-digest": DIGEST, "version": "v6.78.0", "from-version": "v6.77.0"},
        )

    def test_the_pin_already_processed_is_not_promoted_again(self) -> None:
        got = self.go(dockerfile(PIN_NEW), dockerfile(PIN_NEW), World(), baseline=BASE, base_pin=dockerfile(PIN_NEW))
        self.assertEqual(got, {"promote": "false"})

    def test_refuses_a_commit_or_baseline_that_is_not_a_full_sha(self) -> None:
        read = reader(dockerfile(PIN_NEW), dockerfile(PIN_OLD))
        for bad in ["main", "A" * 40, "a" * 39, SHA + "\n"]:
            with self.subTest(sha=bad), self.assertRaises(derive.DeriveError):
                derive.outputs(bad, IMAGE, read, World(), None)
            with self.subTest(baseline=bad), self.assertRaises(derive.DeriveError):
                derive.outputs(SHA, IMAGE, read, World(), bad)


class CliTests(unittest.TestCase):
    def run_main(self, head: str, parent: str, world: World, baseline_pin: str = "", token: str = "tok") -> Tuple[int, str]:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "out"
            with mock.patch.dict(os.environ, {"GH_TOKEN": token}):
                code = derive.main(
                    [
                        "--sha", SHA, "--image", IMAGE, "--repo", REPO, "--workflow", WORKFLOW,
                        "--push-workflow", PUSH_WORKFLOW, "--output", str(out),
                    ],
                    reader(head, parent, baseline_pin),
                    world,
                )
            return code, out.read_text(encoding="utf-8") if out.exists() else ""

    def test_writes_github_output_lines_against_the_parent_when_nothing_was_processed(self) -> None:
        code, text = self.run_main(dockerfile(PIN_NEW), dockerfile(PIN_OLD), World())
        self.assertEqual(code, 0)
        self.assertEqual(
            text, f"promote=true\nimage-digest={DIGEST}\nversion=v6.78.0\nfrom-version=v6.77.0\n"
        )

    def test_the_baseline_is_the_last_processed_commit_not_the_parent(self) -> None:
        world = World(runs=[run(7, BASE)], jobs={7: [job("success")]})
        code, text = self.run_main(dockerfile(PIN_NEW), dockerfile(PIN_NEW), world, baseline_pin=dockerfile(PIN_OLD))
        self.assertEqual(code, 0)
        self.assertIn("promote=true\n", text)
        self.assertIn("from-version=v6.77.0\n", text)

    def test_no_release_writes_promote_false(self) -> None:
        code, text = self.run_main(dockerfile(PIN_NEW), dockerfile(PIN_NEW), World())
        self.assertEqual((code, text), (0, "promote=false\n"))

    def test_a_failure_exits_one_and_writes_nothing(self) -> None:
        code, text = self.run_main(dockerfile(PIN_NEW), dockerfile(PIN_OLD), World(head_status=404))
        self.assertEqual((code, text), (1, ""))

    def test_an_unreadable_pin_exits_one_and_writes_nothing(self) -> None:
        code, text = self.run_main("nothing\n", dockerfile(PIN_OLD), World())
        self.assertEqual((code, text), (1, ""))

    def test_an_unreadable_run_history_exits_one_and_writes_nothing(self) -> None:
        code, text = self.run_main(dockerfile(PIN_NEW), dockerfile(PIN_OLD), World(history_status=500))
        self.assertEqual((code, text), (1, ""))

    def test_a_commit_with_no_successful_push_run_exits_one_and_writes_nothing(self) -> None:
        # A pin change at the head whose image has not been pushed green is a red run, not a skip.
        code, text = self.run_main(dockerfile(PIN_NEW), dockerfile(PIN_OLD), World(push_runs=[]))
        self.assertEqual((code, text), (1, ""))

    def test_no_token_exits_one_and_writes_nothing(self) -> None:
        code, text = self.run_main(dockerfile(PIN_NEW), dockerfile(PIN_OLD), World(), token="")
        self.assertEqual((code, text), (1, ""))


if __name__ == "__main__":
    unittest.main()

"""Tests for the provisioning-controller release tools: the gate, the version maths and the tag guard.

Run from this directory: python3 -m unittest -v test_release
The gate test drives release_gate.py against a throwaway git repository.
"""

from __future__ import annotations

import contextlib
import io
import subprocess
import tempfile
import unittest
from pathlib import Path

import release_fragments as frag
import release_gate as gate
import release_next as nxt
import release_tag as tag

GOOD = "---\nbump: minor\n---\nAdd a thing.\n"


class FragmentTest(unittest.TestCase):
    def test_a_well_formed_fragment_parses(self) -> None:
        parsed = frag.parse_fragment(".release/a.md", GOOD)
        self.assertEqual((parsed.bump, parsed.summary), ("minor", "Add a thing."))

    def test_each_bump_level_parses(self) -> None:
        for level in frag.BUMPS:
            self.assertEqual(frag.parse_fragment("p", f"---\nbump: {level}\n---\nx\n").bump, level)

    def test_malformed_fragments_are_refused(self) -> None:
        bad = {
            "no front matter": "bump: minor\nAdd.\n",
            "unclosed front matter": "---\nbump: minor\nAdd.\n",
            "unknown level": "---\nbump: huge\n---\nAdd.\n",
            "extra key": "---\nbump: minor\nx: y\n---\nAdd.\n",
            "no summary": "---\nbump: minor\n---\n\n",
            "empty file": "",
        }
        for label, text in bad.items():
            with self.subTest(label), self.assertRaises(frag.FragmentError):
                frag.parse_fragment(".release/a.md", text)

    def test_only_direct_non_readme_markdown_is_a_fragment(self) -> None:
        self.assertTrue(frag.is_fragment_path(".release/brave-cats.md"))
        self.assertFalse(frag.is_fragment_path(".release/README.md"))
        self.assertFalse(frag.is_fragment_path(".release/sub/a.md"))
        self.assertFalse(frag.is_fragment_path("src/a.md"))


class ShippedPathTest(unittest.TestCase):
    def test_what_the_bundle_is_built_from_ships(self) -> None:
        for path in (
            "src/controllerHost.ts",
            "src/generated/client.gen.ts",
            "openapi.yaml",
            "package.json",
            "pnpm-lock.yaml",
            "tsconfig.build.json",
            "release/bin/provisioning-controller",
            "release/pack_bundle.py",
        ):
            with self.subTest(path):
                self.assertTrue(frag.is_shipped_path(path))

    def test_what_does_not_ship_needs_no_fragment(self) -> None:
        for path in (
            "README.md",
            ".release/a.md",
            "mock/server.ts",
            "contract/specAgreement.test.ts",
            "sabotage/no_credential_sabotage.py",
            "src/order.test.ts",
            "release/test_pack_bundle.py",
            "release/release_next.py",
        ):
            with self.subTest(path):
                self.assertFalse(frag.is_shipped_path(path))


class GateTest(unittest.TestCase):
    def test_no_shipped_path_touched_passes(self) -> None:
        self.assertEqual(gate.problems(["README.md"], {}), [])

    def test_shipped_path_without_fragment_fails(self) -> None:
        found = gate.problems(["src/order.ts"], {})
        self.assertEqual(len(found), 1)
        self.assertIn("src/order.ts", found[0])

    def test_shipped_path_with_fragment_passes(self) -> None:
        self.assertEqual(gate.problems(["src/order.ts"], {".release/a.md": GOOD}), [])

    def test_bump_none_is_the_opt_out(self) -> None:
        added = {".release/a.md": "---\nbump: none\n---\nComment only.\n"}
        self.assertEqual(gate.problems(["src/order.ts"], added), [])

    def test_a_malformed_fragment_does_not_count_and_is_named(self) -> None:
        found = gate.problems(["src/order.ts"], {".release/a.md": "no front matter"})
        self.assertEqual(len(found), 2)
        self.assertIn(".release/a.md", found[0])

    def test_a_malformed_fragment_fails_even_with_no_shipped_change(self) -> None:
        self.assertEqual(len(gate.problems(["README.md"], {".release/a.md": "x"})), 1)


class GitGateTest(unittest.TestCase):
    """The gate command against a real repository: red without a fragment, green with one."""

    def _git(self, root: Path, *args: str) -> str:
        return subprocess.run(
            ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", *args],
            cwd=root, check=True, capture_output=True, text=True,
        ).stdout.strip()

    def test_the_command_fails_then_passes_with_a_fragment(self) -> None:
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch)
            self._git(root, "init", "-q", "-b", "main")
            pkg = root / gate.PACKAGE
            (pkg / "src").mkdir(parents=True)
            (pkg / "src" / "order.ts").write_text("export const a = 1;\n")
            self._git(root, "add", "-A")
            self._git(root, "commit", "-qm", "base")
            base = self._git(root, "rev-parse", "HEAD")

            (pkg / "src" / "order.ts").write_text("export const a = 2;\n")
            self._git(root, "commit", "-qam", "change shipped code")
            with contextlib.redirect_stderr(io.StringIO()) as red:
                self.assertEqual(gate.run_in(root, ["--base", base]), 1)
            self.assertIn("no release fragment added", red.getvalue())

            (pkg / ".release").mkdir()
            (pkg / ".release" / "fix-order.md").write_text("---\nbump: patch\n---\nFix the order.\n")
            self._git(root, "add", "-A")
            self._git(root, "commit", "-qm", "add fragment")
            with contextlib.redirect_stdout(io.StringIO()) as green:
                self.assertEqual(gate.run_in(root, ["--base", base]), 0)
            self.assertIn("release gate: ok", green.getvalue())


class VersionTest(unittest.TestCase):
    def test_latest_is_numeric_and_ignores_other_tags(self) -> None:
        tags = [
            "provisioning-controller-v0.1.9",
            "provisioning-controller-v0.1.10",
            "provisioning-controller-v0.1.4",
            "broker-v9.9.9",
            "provisioning-controller-vbogus",
        ]
        self.assertEqual(nxt.latest_version(tags), "v0.1.10")

    def test_no_version_tag_means_none(self) -> None:
        self.assertIsNone(nxt.latest_version(["broker-v1.0.0"]))

    def test_each_bump_moves_the_right_part(self) -> None:
        self.assertEqual(nxt.next_version("v0.1.4", "patch"), "v0.1.5")
        self.assertEqual(nxt.next_version("v0.1.4", "minor"), "v0.2.0")
        self.assertEqual(nxt.next_version("v0.1.4", "major"), "v1.0.0")
        self.assertEqual(nxt.next_version(None, "patch"), "v0.0.1")

    def test_the_first_release_after_v0_1_4_comes_from_the_fragments(self) -> None:
        patch = nxt.plan(["provisioning-controller-v0.1.4"], [frag.Fragment(".release/a.md", "patch", "Fix.")])
        assert patch is not None
        self.assertEqual(patch.version, "v0.1.5")

    def test_the_highest_pending_bump_wins(self) -> None:
        pending = [
            frag.Fragment(".release/a.md", "patch", "p"),
            frag.Fragment(".release/b.md", "minor", "n"),
        ]
        release = nxt.plan(["provisioning-controller-v0.1.4"], pending)
        assert release is not None
        self.assertEqual((release.version, release.bump), ("v0.2.0", "minor"))

    def test_only_none_fragments_release_nothing(self) -> None:
        self.assertIsNone(nxt.plan(["provisioning-controller-v0.1.4"], [frag.Fragment(".release/a.md", "none", "x")]))
        self.assertIsNone(nxt.plan([], []))

    def test_changelog_entry_groups_by_bump(self) -> None:
        release = nxt.plan(
            ["provisioning-controller-v0.1.4"],
            [frag.Fragment(".release/a.md", "patch", "Fix."), frag.Fragment(".release/b.md", "minor", "Add.")],
        )
        assert release is not None
        text = nxt.changelog_entry(release)
        self.assertTrue(text.startswith("## v0.2.0\n"))
        self.assertLess(text.index("### Minor"), text.index("### Patch"))


class TagTest(unittest.TestCase):
    def test_a_release_subject_names_its_version(self) -> None:
        self.assertEqual(tag.version_in_subject("Release provisioning-controller-v0.1.5"), "v0.1.5")
        self.assertEqual(tag.version_in_subject("Release provisioning-controller-v0.1.5 (#1520)"), "v0.1.5")
        self.assertIsNone(tag.version_in_subject("Release v0.1.5"))
        self.assertIsNone(tag.version_in_subject("Release provisioning-controller-v0.1"))

    def test_pending_stops_at_the_newest_tagged_release(self) -> None:
        log = {"c3": "## v0.1.6\n", "c2": "## v0.1.5\n", "c1": "## v0.1.4\n"}
        commits = [
            ("c3", "Release provisioning-controller-v0.1.6 (#3)"),
            ("c2", "Release provisioning-controller-v0.1.5 (#2)"),
            ("c1", "Release provisioning-controller-v0.1.4 (#1)"),
        ]
        found = tag.pending_releases(commits, lambda sha: log[sha], ["provisioning-controller-v0.1.4"])
        self.assertEqual(found, [("v0.1.5", "c2"), ("v0.1.6", "c3")])

    def test_a_release_commit_without_its_heading_is_not_pending(self) -> None:
        found = tag.pending_releases([("c2", "Release provisioning-controller-v0.1.5")], lambda sha: "", [])
        self.assertEqual(found, [])

    def test_guard_allows_only_a_main_commit_from_the_release_pull_request(self) -> None:
        title = ["Release provisioning-controller-v0.1.5"]
        self.assertIsNone(tag.guard("v0.1.5", tag_exists=False, on_main=True, pull_titles=title))

    def test_guard_refuses_an_existing_tag(self) -> None:
        reason = tag.guard("v0.1.5", tag_exists=True, on_main=True, pull_titles=["Release provisioning-controller-v0.1.5"])
        assert reason is not None
        self.assertIn("already exists", reason)

    def test_guard_refuses_a_commit_not_on_main(self) -> None:
        reason = tag.guard("v0.1.5", tag_exists=False, on_main=False, pull_titles=["Release provisioning-controller-v0.1.5"])
        assert reason is not None
        self.assertIn("not on origin/main", reason)

    def test_guard_refuses_a_version_the_release_pull_request_does_not_name(self) -> None:
        reason = tag.guard("v0.1.5", tag_exists=False, on_main=True, pull_titles=["Release provisioning-controller-v0.1.6"])
        assert reason is not None
        self.assertIn("no merged release pull request", reason)


def _pull(**overrides: object) -> dict[str, object]:
    """A merged release pull request, as the commits/{sha}/pulls endpoint returns it, with overrides."""
    pull: dict[str, object] = {
        "title": "Release provisioning-controller-v0.1.5",
        "merged_at": "2026-12-19T10:00:00Z",
        "merge_commit_sha": "c2",
        "user": {"login": "branchleft-release[bot]"},
        "head": {"ref": "release/provisioning-controller", "repo": {"full_name": "branchLeft/ghost-platform"}},
        "base": {"ref": "main", "repo": {"full_name": "branchLeft/ghost-platform"}},
    }
    pull.update(overrides)
    return pull


class ReleasePullRequestTest(unittest.TestCase):
    REPO = "branchLeft/ghost-platform"

    def test_a_release_app_pull_request_from_this_repository_names_the_release(self) -> None:
        self.assertEqual(tag.release_titles([_pull()], self.REPO, "c2"), ["Release provisioning-controller-v0.1.5"])

    def test_a_fork_branch_with_the_same_name_does_not_count(self) -> None:
        fork = _pull(head={"ref": "release/provisioning-controller", "repo": {"full_name": "someone/ghost-platform"}})
        self.assertEqual(tag.release_titles([fork], self.REPO, "c2"), [])

    def test_a_pull_request_by_another_author_does_not_count(self) -> None:
        other = _pull(user={"login": "someone-else"})
        self.assertEqual(tag.release_titles([other], self.REPO, "c2"), [])

    def test_an_unmerged_or_other_commit_does_not_count(self) -> None:
        self.assertEqual(tag.release_titles([_pull(merged_at=None)], self.REPO, "c2"), [])
        self.assertEqual(tag.release_titles([_pull()], self.REPO, "c9"), [])


class OpenerTest(unittest.TestCase):
    def test_a_merged_untagged_release_blocks_a_new_release_pull_request(self) -> None:
        reason = tag.opening_blocked([("v0.1.5", "c2")])
        assert reason is not None
        self.assertIn("v0.1.5", reason)
        self.assertIn("not tagged yet", reason)

    def test_nothing_pending_lets_the_release_pull_request_open(self) -> None:
        self.assertIsNone(tag.opening_blocked([]))


if __name__ == "__main__":
    unittest.main()

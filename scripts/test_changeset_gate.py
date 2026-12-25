"""Tests for changeset_gate.py. Run: python3 -m unittest scripts/test_changeset_gate.py"""

from __future__ import annotations

import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from collections.abc import Callable
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import changeset_gate as gate  # noqa: E402

RELEASED = {
    "infra/tenant": "@branchleft/ghost-platform-tenant",
    "services/ring-controller": "@branchleft/ghost-platform-ring-controller",
}
TENANT_SOURCE = "infra/tenant/naming.ts"
TENANT_CHANGESET = "infra/tenant/.changeset/brave-cats.md"


class MissingChangesetTest(unittest.TestCase):
    def test_no_released_package_touched_passes(self) -> None:
        changed = ["docs/x.md", "scripts/changeset_gate.py"]
        self.assertIsNone(gate.missing_changeset_message(changed, [], RELEASED))

    def test_released_package_without_changeset_fails(self) -> None:
        message = gate.missing_changeset_message([TENANT_SOURCE], [], RELEASED)
        self.assertIsNotNone(message)
        self.assertIn("@branchleft/ghost-platform-tenant", message or "")

    def test_released_package_with_added_changeset_passes(self) -> None:
        changed = [TENANT_SOURCE, TENANT_CHANGESET]
        self.assertIsNone(gate.missing_changeset_message(changed, [TENANT_CHANGESET], RELEASED))

    def test_changeset_in_another_package_does_not_count(self) -> None:
        changed = [TENANT_SOURCE, "services/ring-controller/.changeset/x.md"]
        added = ["services/ring-controller/.changeset/x.md"]
        message = gate.missing_changeset_message(changed, added, RELEASED)
        self.assertIsNotNone(message)
        self.assertIn("infra/tenant/.changeset/", message or "")

    def test_empty_changeset_marker_passes(self) -> None:
        changed = ["infra/tenant/README.md", "infra/tenant/.changeset/quiet-owls.md"]
        added = ["infra/tenant/.changeset/quiet-owls.md"]
        self.assertIsNone(gate.missing_changeset_message(changed, added, RELEASED))

    def test_changeset_readme_does_not_count(self) -> None:
        changed = [TENANT_SOURCE, "infra/tenant/.changeset/README.md"]
        added = ["infra/tenant/.changeset/README.md"]
        self.assertIsNotNone(gate.missing_changeset_message(changed, added, RELEASED))

    def test_existing_changeset_not_added_in_diff_does_not_count(self) -> None:
        self.assertIsNotNone(gate.missing_changeset_message([TENANT_SOURCE], [], RELEASED))

    def test_sibling_directory_is_not_the_package(self) -> None:
        changed = ["infra/tenant-extra/src/a.ts", "infra/tenantx"]
        self.assertIsNone(gate.missing_changeset_message(changed, [], RELEASED))

    def test_package_directory_itself_is_not_a_file_under_it(self) -> None:
        self.assertIsNone(gate.missing_changeset_message(["infra/tenant"], [], RELEASED))

    def test_nested_markdown_under_changeset_dir_does_not_count(self) -> None:
        self.assertFalse(gate.is_changeset("infra/tenant/.changeset/sub/a.md", "infra/tenant"))
        self.assertTrue(gate.is_changeset(TENANT_CHANGESET, "infra/tenant"))


def _always(_: str) -> bool:
    return True


RELEASE_DIFF = [
    ("M", "infra/tenant/package.json"),
    ("A", "infra/tenant/CHANGELOG.md"),
    ("M", "services/ring-controller/package.json"),
    ("D", "infra/tenant/.changeset/brave-cats.md"),
]
RELEASE_HEAD = "changeset-release/tenant"


class ReleasePullRequestTest(unittest.TestCase):
    def release(
        self,
        head: str | None = RELEASE_HEAD,
        author: str | None = gate.RELEASE_AUTHOR,
        changes: list[tuple[str, str]] | None = None,
        version_only: Callable[[str], bool] = _always,
    ) -> bool:
        diff = RELEASE_DIFF if changes is None else changes
        return gate.is_release_pull_request(head, author, diff, RELEASED, version_only)

    def test_genuine_release_pull_request_is_exempt(self) -> None:
        self.assertTrue(self.release())

    def test_same_diff_from_another_branch_is_not_exempt(self) -> None:
        self.assertFalse(self.release(head="feature/bump"))
        self.assertFalse(self.release(head=None))

    def test_same_diff_from_another_author_is_not_exempt(self) -> None:
        self.assertFalse(self.release(author="octocat"))
        self.assertFalse(self.release(author="branchleft-agent[bot]"))
        self.assertFalse(self.release(author=None))

    def test_source_file_is_not_exempt(self) -> None:
        extra = [*RELEASE_DIFF, ("M", TENANT_SOURCE)]
        self.assertFalse(self.release(changes=extra))

    def test_file_outside_released_packages_is_not_exempt(self) -> None:
        self.assertFalse(self.release(changes=[*RELEASE_DIFF, ("M", "scripts/x.py")]))

    def test_manifest_change_beyond_version_is_not_exempt(self) -> None:
        self.assertFalse(self.release(version_only=lambda _: False))

    def test_added_or_deleted_manifest_is_not_exempt(self) -> None:
        for status in ("A", "D"):
            changes = [(status, "infra/tenant/package.json"), *RELEASE_DIFF]
            self.assertFalse(self.release(changes=changes))

    def test_nested_package_file_is_not_exempt(self) -> None:
        self.assertFalse(self.release(changes=[("M", "infra/tenant/sub/package.json")]))

    def test_added_changeset_is_not_exempt(self) -> None:
        self.assertFalse(self.release(changes=[*RELEASE_DIFF, ("A", "infra/tenant/.changeset/new.md")]))

    def test_empty_diff_is_not_exempt(self) -> None:
        self.assertFalse(self.release(changes=[]))

    def test_symlinked_changelog_is_not_exempt(self) -> None:
        self.assertFalse(
            gate.is_release_pull_request(
                RELEASE_HEAD,
                gate.RELEASE_AUTHOR,
                RELEASE_DIFF,
                RELEASED,
                _always,
                frozenset({"infra/tenant/CHANGELOG.md"}),
            )
        )


class OnlyVersionDiffersTest(unittest.TestCase):
    def test_version_bump_only(self) -> None:
        before = json.dumps({"name": "a", "version": "9.0.0", "x": [1]})
        after = json.dumps({"name": "a", "version": "9.1.0", "x": [1]})
        self.assertTrue(gate.only_version_differs(before, after))

    def test_other_field_changed(self) -> None:
        before = json.dumps({"name": "a", "version": "9.0.0", "scripts": {}})
        after = json.dumps({"name": "a", "version": "9.0.1", "scripts": {"postinstall": "x"}})
        self.assertFalse(gate.only_version_differs(before, after))

    def test_version_must_be_plain_semver(self) -> None:
        before = json.dumps({"version": "9.0.0"})
        for bad in ("latest", "file:../x", "1.2", 3, "1.0.0\n"):
            self.assertFalse(gate.only_version_differs(before, json.dumps({"version": bad})))

    def test_unparseable_is_refused(self) -> None:
        self.assertFalse(gate.only_version_differs("{", "{}"))
        self.assertFalse(gate.only_version_differs("[]", "[]"))


class ReleasedPackageDirsTest(unittest.TestCase):
    def test_maps_only_public_publish_config_packages(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            manifests = {
                "package.json": {"name": "root", "private": True},
                "infra/tenant/package.json": {
                    "name": "@b/tenant",
                    "publishConfig": {"registry": "x"},
                },
                "services/app/package.json": {"name": "@b/app", "private": True},
                "services/app/node_modules/dep/package.json": {
                    "name": "dep",
                    "publishConfig": {"registry": "x"},
                },
                "services/plain/package.json": {"name": "@b/plain"},
            }
            for rel, data in manifests.items():
                (root / rel).parent.mkdir(parents=True, exist_ok=True)
                (root / rel).write_text(json.dumps(data), encoding="utf-8")
            self.assertEqual(gate.released_package_dirs(root), {"infra/tenant": "@b/tenant"})


class MainEndToEndTest(unittest.TestCase):
    """Runs main() against a real repository: the CI path the unit tests do not reach."""

    GIT_ENV = {
        "GIT_AUTHOR_NAME": "t",
        "GIT_AUTHOR_EMAIL": "t@example.invalid",
        "GIT_COMMITTER_NAME": "t",
        "GIT_COMMITTER_EMAIL": "t@example.invalid",
    }

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.git("init", "-q", "-b", "main")
        self.write("infra/tenant/package.json", {"name": "@b/t", "version": "9.0.0", "publishConfig": {}})
        self.write_text("infra/tenant/.changeset/old.md", "---\n---\nold\n")
        self.write_text("infra/tenant/.changeset/README.md", "readme\n")
        self.commit("base")
        self.git("checkout", "-q", "-b", "feature")

    def git(self, *args: str) -> None:
        subprocess.run(
            ["git", *args], cwd=self.root, check=True, capture_output=True,
            env={**os.environ, **self.GIT_ENV},
        )

    def write_text(self, rel: str, text: str) -> None:
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def write(self, rel: str, data: dict[str, object]) -> None:
        self.write_text(rel, json.dumps(data))

    def commit(self, message: str) -> None:
        self.git("add", "-A")
        self.git("commit", "-q", "-m", message)

    def run_gate(self, head: str | None = None, author: str | None = None) -> int:
        args = ["--base", "main"]
        if head is not None:
            args += ["--head-ref", head]
        if author is not None:
            args += ["--author", author]
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(
            io.StringIO()
        ):
            return gate.main(args, root=self.root)

    def test_source_change_without_changeset_fails(self) -> None:
        self.write_text("infra/tenant/naming.ts", "x\n")
        self.commit("change")
        self.assertEqual(self.run_gate("feature", "octocat"), 1)

    def test_added_changeset_passes(self) -> None:
        self.write_text("infra/tenant/naming.ts", "x\n")
        self.write_text("infra/tenant/.changeset/new.md", "---\n---\nnew\n")
        self.commit("change")
        self.assertEqual(self.run_gate("feature", "octocat"), 0)

    def test_release_pull_request_passes_only_with_release_identity(self) -> None:
        self.write("infra/tenant/package.json", {"name": "@b/t", "version": "9.1.0", "publishConfig": {}})
        self.write_text("infra/tenant/CHANGELOG.md", "# changes\n")
        (self.root / "infra/tenant/.changeset/old.md").unlink()
        self.commit("chore: version packages")
        self.assertEqual(self.run_gate("changeset-release/tenant", gate.RELEASE_AUTHOR), 0)
        self.assertEqual(self.run_gate("changeset-release/tenant", "branchleft-agent[bot]"), 1)
        self.assertEqual(self.run_gate("feature", gate.RELEASE_AUTHOR), 1)

    def test_non_ascii_package_path_needs_a_changeset(self) -> None:
        self.write_text("infra/tenant/é.ts", "x\n")
        self.commit("change")
        self.assertEqual(self.run_gate("feature", "octocat"), 1)


if __name__ == "__main__":
    unittest.main()

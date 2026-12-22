"""Tests for image_pull_table: fixtures red then green, and the real tree.

Run by infra-provisioning-scripts-ci.yml (job "test", the step that runs
`python3 -m unittest discover -s scripts -p 'test_*.py'`, from the working
directory infra/provisioning), which picks up every test_*.py in this folder.
"""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

import image_pull_table as table

DIGEST = "sha256:" + "a" * 64


def write(root: Path, rel: str, text: str) -> None:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text, encoding="utf-8")


class PullSiteFixtureTests(unittest.TestCase):
    def test_unnamed_site_is_red_then_named_is_green(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(
                root,
                "deploy/stack.yml",
                f"image: ghcr.io/branchleft/demo-edge@{DIGEST}\n",
            )
            red = table.check({table.REPO_GHOST: root}, rows=())
            self.assertFalse(red.ok, "an unnamed pull site must fail the check")
            self.assertEqual(len(red.unnamed), 1)
            self.assertIn("deploy/stack.yml:1", "\n".join(red.lines()))

            row = table.Row(
                table.REPO_GHOST,
                "deploy/stack.yml",
                "demo-edge",
                table.ROUTE_HOST_PULL,
                table.CRED_READ_KEY,
                "fixture",
            )
            green = table.check({table.REPO_GHOST: root}, rows=(row,))
            self.assertTrue(green.ok, "\n".join(green.lines()))

    def test_stale_row_is_red_then_removed_is_green(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root, "other.txt", "nothing to see\n")
            row = table.Row(
                table.REPO_GHOST,
                "gone/x.yml",
                "mail-collector",
                table.ROUTE_HOST_PULL,
                table.CRED_READ_KEY,
                "fixture",
            )
            red = table.check({table.REPO_GHOST: root}, rows=(row,))
            self.assertFalse(red.ok, "a row with no use must fail the check")
            self.assertEqual(red.stale, (row,))
            self.assertIn("STALE ghost-platform:gone/x.yml", "\n".join(red.lines()))

            green = table.check({table.REPO_GHOST: root}, rows=())
            self.assertTrue(green.ok, "\n".join(green.lines()))

    def test_several_names_and_file_kinds_are_counted(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            uses = {
                "a/job.sh": "docker pull ghcr.io/branchleft/drain-sidecar@" + DIGEST,
                "b/config.json": '{"image": "ghcr.io/branchleft/portal-apps"}',
                "c/role.j2": "IMAGE=ghcr.io/branchleft/db-recovery\n",
                "d/driver.ts": "const I = 'ghcr.io/branchleft/mail-collector';\n",
                "e/unit.service": "Environment=ghcr.io/branchleft/demo-edge\n",
                "f/example.env.example": "X=ghcr.io/branchleft/portal-apps:v1\n",
            }
            for rel, text in uses.items():
                write(root, rel, text + "\n")
            report = table.check({table.REPO_GHOST: root}, rows=())
            found = {(s.path, s.name) for s in report.sites}
            expected = {
                ("a/job.sh", "drain-sidecar"),
                ("b/config.json", "portal-apps"),
                ("c/role.j2", "db-recovery"),
                ("d/driver.ts", "mail-collector"),
                ("e/unit.service", "demo-edge"),
                ("f/example.env.example", "portal-apps"),
            }
            self.assertEqual(found, expected)

    def test_not_counted_kinds_give_no_site(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            quiet = {
                "docs/readme.md": "ghcr.io/branchleft/portal-apps\n",
                "x/test_probe.py": "IMG = 'ghcr.io/branchleft/demo-edge'\n",
                "x/tests/fixture.yml": "image: ghcr.io/branchleft/demo-edge\n",
                "x/molecule/s/molecule.yml": "image: ghcr.io/branchleft/mail-collector\n",
                "x/a.test.ts": "const I = 'ghcr.io/branchleft/portal-apps';\n",
                "x/run.sh": "# docker pull ghcr.io/branchleft/db-recovery\n",
                "x/notes.js": "const I = 'ghcr.io/branchleft/drain-sidecar';\n",
                ".image-scan-exemptions.json": '{"image": "ghcr.io/branchleft/db-recovery"}\n',
                "x/mirror.yml": "image: ghcr.io/branchleft/mailgun-shim\n",
            }
            for rel, text in quiet.items():
                write(root, rel, text)
            report = table.check({table.REPO_GHOST: root}, rows=())
            self.assertEqual(report.sites, ())
            self.assertTrue(report.ok)


class RealTreeTests(unittest.TestCase):
    def test_ghost_platform_tree_has_a_row_for_every_use(self) -> None:
        root = table.default_ghost_root()
        report = table.check({table.REPO_GHOST: root})
        self.assertEqual(report.unnamed, (), "\n".join(report.lines()))
        self.assertEqual(report.stale, (), "\n".join(report.lines()))

    def test_other_repositories_are_reported_as_not_scanned(self) -> None:
        report = table.check({table.REPO_GHOST: table.default_ghost_root()})
        self.assertEqual(report.not_scanned, (table.REPO_SHARED, table.REPO_WORKFLOWS))
        text = "\n".join(report.lines())
        self.assertIn("not scanned: shared-infra", text)
        self.assertIn("not scanned: github-workflows", text)


class TableShapeTests(unittest.TestCase):
    def test_rows_use_known_names_routes_and_credentials(self) -> None:
        for row in table.ROWS:
            self.assertIn(row.name, table.DERIVED_NAMES)
            self.assertIn(row.repo, table.ALL_REPOS)
            self.assertIn(row.route, table.ROUTES)
            self.assertIn(row.credential, table.CREDENTIALS)
            self.assertFalse(row.path.startswith("/"), row.path)
            self.assertNotIn("..", row.path.split("/"))

    def test_no_duplicate_rows(self) -> None:
        keys = [(r.repo, r.path, r.name) for r in table.ROWS]
        self.assertEqual(len(keys), len(set(keys)))


if __name__ == "__main__":
    unittest.main()

"""Tests for image_pull_table: fixtures, the real tree, and the other trees.

Run by infra-provisioning-scripts-ci.yml, step "Run provisioning scripts'
unit tests", from infra/provisioning. The shared-infra and github-workflows
tests are skipped unless their tree variable is set for the run.
"""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path

import image_pull_table as table

DIGEST = "sha256:" + "a" * 64


def write(root: Path, rel: str, text: str) -> None:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(text, encoding="utf-8")


def site_pairs(report: table.Report) -> set[tuple[str, str]]:
    return {(s.path, s.name) for s in report.sites}


def host_pull_row(name: str = "portal-apps", path: str = "deploy/x.yml") -> table.Row:
    return table.Row(
        table.REPO_GHOST,
        path,
        name,
        table.ROUTE_HOST_PULL,
        table.CRED_REGISTRY_KEY,
        "fixture",
        pull_site=table.PullSite(table.REPO_GHOST, path),
    )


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
                table.ROUTE_NOT_PULL,
                table.CRED_NOT_APPLICABLE,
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
                table.ROUTE_NOT_PULL,
                table.CRED_NOT_APPLICABLE,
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
            self.assertEqual(
                site_pairs(report),
                {
                    ("a/job.sh", "drain-sidecar"),
                    ("b/config.json", "portal-apps"),
                    ("c/role.j2", "db-recovery"),
                    ("d/driver.ts", "mail-collector"),
                    ("e/unit.service", "demo-edge"),
                    ("f/example.env.example", "portal-apps"),
                },
            )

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
                "x/plain-notes": "image: ghcr.io/branchleft/demo-edge\n",
            }
            for rel, text in quiet.items():
                write(root, rel, text)
            report = table.check({table.REPO_GHOST: root}, rows=())
            self.assertEqual(report.sites, ())
            self.assertTrue(report.ok)

    def test_double_dash_and_html_comment_lines_are_uses(self) -> None:
        # Red without the narrowed comment rule: these two lines were skipped.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root, "run/flags.sh", "  --image ghcr.io/branchleft/mail-collector\n")
            write(root, "run/page.j2", "<!-- ghcr.io/branchleft/demo-edge -->\n")
            report = table.check({table.REPO_GHOST: root}, rows=())
            self.assertEqual(
                site_pairs(report),
                {("run/flags.sh", "mail-collector"), ("run/page.j2", "demo-edge")},
            )

    def test_dockerfile_env_and_shebang_files_are_counted(self) -> None:
        # Red without the file-kind rules: none of these four files was read.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root, "img/Dockerfile", "FROM ghcr.io/branchleft/db-recovery:v1\n")
            write(
                root,
                "img/Dockerfile.prod",
                "COPY --from=ghcr.io/branchleft/drain-sidecar /x /y\n",
            )
            write(root, "env/.env.prod", "IMAGE=ghcr.io/branchleft/demo-edge\n")
            write(
                root,
                "bin/tool",
                "#!/bin/sh\ndocker pull ghcr.io/branchleft/mail-collector\n",
            )
            write(root, "bin/notes", "docker pull ghcr.io/branchleft/portal-apps\n")
            report = table.check({table.REPO_GHOST: root}, rows=())
            self.assertEqual(
                site_pairs(report),
                {
                    ("img/Dockerfile", "db-recovery"),
                    ("img/Dockerfile.prod", "drain-sidecar"),
                    ("env/.env.prod", "demo-edge"),
                    ("bin/tool", "mail-collector"),
                },
            )

    def test_names_match_without_regard_to_case(self) -> None:
        # Red without case-insensitive matching: this line matched nothing.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(
                root,
                "up/job.yml",
                "image: GHCR.IO/BranchLeft/Portal-Apps@" + DIGEST + "\n",
            )
            report = table.check({table.REPO_GHOST: root}, rows=())
            self.assertEqual(site_pairs(report), {("up/job.yml", "portal-apps")})


class DeclaredRowTests(unittest.TestCase):
    def _release_tree(self, root: Path) -> None:
        write(
            root,
            "rr/release.yml",
            'case "$name" in\n  portal-apps) workflow=x.yml ;;\nesac\n'
            'sh verify.sh "ghcr.io/branchleft/$name@$digest"\n',
        )

    def _declared(self, path: str = "rr/release.yml") -> table.Row:
        return table.Row(
            table.REPO_GHOST,
            path,
            "portal-apps",
            table.ROUTE_CI_READ,
            table.CRED_RUN_TOKEN,
            "fixture",
            declared=True,
            how="built from a variable",
            step="fixture step",
            pull_site=table.PullSite(table.REPO_GHOST, path),
        )

    def test_declared_row_is_green_without_a_literal_use(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self._release_tree(root)
            row = self._declared()
            report = table.check({table.REPO_GHOST: root}, rows=(row,))
            self.assertTrue(report.ok, "\n".join(report.lines()))
            self.assertEqual(report.sites, ())

    def test_declared_row_is_red_when_file_is_missing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            row = self._declared("rr/gone.yml")
            report = table.check({table.REPO_GHOST: Path(tmp)}, rows=(row,))
            self.assertEqual(report.stale, (row,))

    def test_declared_row_is_red_when_bare_name_is_not_a_whole_word(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root, "rr/release.yml", "name=portal-apps-extra\n")
            row = self._declared()
            report = table.check({table.REPO_GHOST: root}, rows=(row,))
            self.assertEqual(report.stale, (row,))

    def test_declared_row_does_not_answer_a_literal_use(self) -> None:
        # Red without the literal-only lookup: the declared row alone hid this use.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(
                root,
                "rr/release.yml",
                f"image: ghcr.io/branchleft/portal-apps@{DIGEST}\n",
            )
            declared_only = check_with(root, (self._declared(),))
            self.assertEqual(
                site_pairs_of(declared_only), {("rr/release.yml", "portal-apps")}
            )
            self.assertEqual(
                len(declared_only.unnamed), 1, "\n".join(declared_only.lines())
            )
            literal = table.Row(
                table.REPO_GHOST,
                "rr/release.yml",
                "portal-apps",
                table.ROUTE_CI_READ,
                table.CRED_RUN_TOKEN,
                "fixture",
                pull_site=table.PullSite(table.REPO_GHOST, "rr/release.yml"),
            )
            green = check_with(root, (self._declared(), literal))
            self.assertTrue(green.ok, "\n".join(green.lines()))


def check_with(root: Path, rows: tuple[table.Row, ...]) -> table.Report:
    return table.check({table.REPO_GHOST: root}, rows=rows)


def site_pairs_of(report: table.Report) -> set[tuple[str, str]]:
    return site_pairs(report)


class PullRowRuleTests(unittest.TestCase):
    def test_pull_route_without_a_pull_site_is_red_then_given_is_green(self) -> None:
        bare = table.Row(
            table.REPO_GHOST,
            "deploy/x.yml",
            "portal-apps",
            table.ROUTE_HOST_PULL,
            table.CRED_REGISTRY_KEY,
            "fixture",
        )
        problems = table.table_problems((bare,), (), complete=False)
        self.assertIn("needs a pull_site", "\n".join(problems))
        self.assertEqual(
            table.table_problems((host_pull_row(),), (), complete=False), ()
        )

    def test_named_only_row_with_a_credential_is_red_then_not_applicable_is_green(
        self,
    ) -> None:
        row = table.Row(
            table.REPO_GHOST,
            "deploy/x.yml",
            "portal-apps",
            table.ROUTE_NOT_PULL,
            table.CRED_RUN_TOKEN,
            "fixture",
        )
        problems = table.table_problems((row,), (), complete=False)
        self.assertIn(
            "named only, so its credential must be 'not applicable'",
            "\n".join(problems),
        )
        fixed = table.Row(
            table.REPO_GHOST,
            "deploy/x.yml",
            "portal-apps",
            table.ROUTE_NOT_PULL,
            table.CRED_NOT_APPLICABLE,
            "fixture",
        )
        self.assertEqual(table.table_problems((fixed,), (), complete=False), ())

    def test_pull_route_with_not_applicable_credential_is_red(self) -> None:
        row = table.Row(
            table.REPO_GHOST,
            "deploy/x.yml",
            "portal-apps",
            table.ROUTE_CI_PULL,
            table.CRED_NOT_APPLICABLE,
            "fixture",
            pull_site=table.PullSite(table.REPO_GHOST, "deploy/x.yml"),
        )
        problems = table.table_problems((row,), (), complete=False)
        self.assertIn("needs the credential its pull sends", "\n".join(problems))

    def test_named_only_row_with_a_pull_site_is_red(self) -> None:
        row = table.Row(
            table.REPO_GHOST,
            "deploy/x.yml",
            "portal-apps",
            table.ROUTE_NOT_PULL,
            table.CRED_NOT_APPLICABLE,
            "fixture",
            pull_site=table.PullSite(table.REPO_GHOST, "deploy/x.yml"),
        )
        problems = table.table_problems((row,), (), complete=False)
        self.assertIn("named only, so it names no pull site", "\n".join(problems))

    def test_pull_site_file_missing_from_its_tree_is_red_then_present_is_green(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root, "deploy/x.yml", "image: portal-apps\n")
            row = table.Row(
                table.REPO_GHOST,
                "deploy/x.yml",
                "portal-apps",
                table.ROUTE_HOST_PULL,
                table.CRED_REGISTRY_KEY,
                "fixture",
                pull_site=table.PullSite(table.REPO_GHOST, "deploy/pull.sh"),
            )
            red = table.check({table.REPO_GHOST: root}, rows=(row,))
            self.assertEqual(red.missing_sites, (row,))
            self.assertIn(
                "MISSING PULL SITE ghost-platform:deploy/pull.sh",
                "\n".join(red.lines()),
            )
            write(root, "deploy/pull.sh", "docker pull x\n")
            green = table.check({table.REPO_GHOST: root}, rows=(row,))
            self.assertEqual(green.missing_sites, ())


class CompletenessTests(unittest.TestCase):
    def test_image_with_no_recorded_pull_is_red_then_recorded_is_green(self) -> None:
        rows = tuple(
            host_pull_row(name) for name in table.DERIVED_NAMES if name != "demo-edge"
        )
        red = table.table_problems(rows, (), complete=True)
        self.assertEqual(
            red, ("demo-edge: no row or unchecked entry records a pull of it",)
        )
        pull = table.UncheckedPull(
            "demo-edge",
            "a fixture reader",
            table.ROUTE_PERSON_PULL,
            table.CRED_PERSON,
            "fixture",
        )
        self.assertEqual(table.table_problems(rows, (pull,), complete=True), ())

    def test_unchecked_entry_must_be_a_pull_with_a_credential(self) -> None:
        bad = table.UncheckedPull(
            "demo-edge",
            "a fixture",
            table.ROUTE_NOT_PULL,
            table.CRED_NOT_APPLICABLE,
            "fixture",
        )
        problems = "\n".join(table.table_problems((), (bad,), complete=False))
        self.assertIn("route must be a pull route", problems)
        self.assertIn("credential must name the credential its pull sends", problems)


def declared_row(step: str) -> table.Row:
    return table.Row(
        table.REPO_GHOST,
        "deploy/x.yml",
        "portal-apps",
        table.ROUTE_CI_READ,
        table.CRED_ANON,
        "fixture",
        declared=True,
        how="fixture",
        step=step,
        pull_site=table.PullSite(table.REPO_GHOST, "deploy/x.yml"),
    )


class ReadRuleTests(unittest.TestCase):
    def test_declared_rows_need_their_own_step(self) -> None:
        # Red without the duplicate-step rule: two rows with one key and step passed.
        twin = declared_row("same")
        other = declared_row("different")
        red = table.table_problems((twin, twin), (), complete=False)
        self.assertIn("share the step 'same'", "\n".join(red))
        green = table.table_problems((twin, other), (), complete=False)
        self.assertEqual(green, ())

    def test_unchecked_entry_must_name_a_derived_image(self) -> None:
        # Red without the image-name rule: a non-derived name passed unchecked.
        pull = table.UncheckedPull(
            "ghost-tenant",
            "a fixture reader",
            table.ROUTE_PERSON_PULL,
            table.CRED_PERSON,
            "fixture",
        )
        problems = "\n".join(table.table_problems((), (pull,), complete=False))
        self.assertIn("not one of the five derived images", problems)

    def test_complete_check_names_each_image_with_no_pull(self) -> None:
        # Red without the completeness rule: check(complete=True) reported no gap.
        with tempfile.TemporaryDirectory() as tmp:
            report = table.check(
                {table.REPO_GHOST: Path(tmp)}, rows=(), unchecked=(), complete=True
            )
            for name in table.DERIVED_NAMES:
                self.assertIn(
                    f"TABLE {name}: no row or unchecked entry records a pull of it",
                    report.lines(),
                )
            self.assertFalse(report.ok)


class OtherTreeEnvironmentTests(unittest.TestCase):
    def test_variable_set_adds_the_tree_to_the_scan(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            trees = table.trees_from_environment(
                {table.SHARED_TREE_ENV: tmp}, Path("/unused")
            )
            self.assertEqual(trees[table.REPO_SHARED], Path(tmp))
            self.assertNotIn(table.REPO_WORKFLOWS, trees)

    def test_variable_unset_leaves_the_tree_out(self) -> None:
        trees = table.trees_from_environment({}, Path("/unused"))
        self.assertEqual(set(trees), {table.REPO_GHOST})
        report = table.check(trees)
        self.assertIn(
            f"not scanned: {table.REPO_SHARED} (no tree given)", report.lines()
        )

    def test_shared_infra_rows_are_held_when_its_tree_is_given(self) -> None:
        raw = os.environ.get(table.SHARED_TREE_ENV, "")
        if not raw:
            self.skipTest(
                f"{table.SHARED_TREE_ENV} not set: shared-infra rows were not checked in this run"
            )
        report = table.check({table.REPO_SHARED: Path(raw)})
        self.assertEqual(report.unnamed, (), "\n".join(report.lines()))
        self.assertEqual(report.stale, (), "\n".join(report.lines()))
        self.assertEqual(report.missing_sites, (), "\n".join(report.lines()))

    def test_github_workflows_rows_are_held_when_its_tree_is_given(self) -> None:
        raw = os.environ.get(table.WORKFLOWS_TREE_ENV, "")
        if not raw:
            self.skipTest(
                f"{table.WORKFLOWS_TREE_ENV} not set: github-workflows rows were not checked in this run"
            )
        report = table.check({table.REPO_WORKFLOWS: Path(raw)})
        self.assertEqual(report.unnamed, (), "\n".join(report.lines()))
        self.assertEqual(report.stale, (), "\n".join(report.lines()))
        self.assertEqual(report.missing_sites, (), "\n".join(report.lines()))


class RealTreeTests(unittest.TestCase):
    def test_ghost_platform_tree_has_a_row_for_every_use(self) -> None:
        report = table.check(
            {table.REPO_GHOST: table.default_ghost_root()}, complete=True
        )
        self.assertEqual(report.unnamed, (), "\n".join(report.lines()))
        self.assertEqual(report.stale, (), "\n".join(report.lines()))
        self.assertEqual(report.missing_sites, (), "\n".join(report.lines()))
        self.assertEqual(report.table_errors, (), "\n".join(report.lines()))


class TableShapeTests(unittest.TestCase):
    def test_rows_use_known_names_routes_and_credentials(self) -> None:
        for row in table.ROWS:
            self.assertIn(row.name, table.DERIVED_NAMES)
            self.assertIn(row.repo, table.ALL_REPOS)
            self.assertIn(row.route, table.ROUTES)
            self.assertIn(row.credential, table.CREDENTIALS)
            self.assertFalse(row.path.startswith("/"), row.path)
            self.assertNotIn("..", row.path.split("/"))

    def test_no_duplicate_literal_rows(self) -> None:
        keys = [(r.repo, r.path, r.name) for r in table.ROWS if not r.declared]
        self.assertEqual(len(keys), len(set(keys)))


if __name__ == "__main__":
    unittest.main()

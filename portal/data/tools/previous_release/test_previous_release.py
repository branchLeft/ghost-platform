"""Tests for previous_release.py: the rule that names the previous release, and the verdict it gives."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from typing import Any

import previous_release as pr

DIGEST = "sha256:" + "a" * 64
OTHER_DIGEST = "sha256:" + "b" * 64
SHA = "1" * 40


def version(name: str, tags: list[str]) -> dict[str, Any]:
    return {"name": name, "metadata": {"container": {"tags": tags}}}


class DigestOfTests(unittest.TestCase):
    def test_returns_the_digest_of_a_pinned_reference(self) -> None:
        self.assertEqual(pr.digest_of("ghcr.io/branchleft/portal-apps@" + DIGEST), DIGEST)

    def test_refuses_a_tag_in_place_of_a_digest(self) -> None:
        with self.assertRaises(pr.CheckError):
            pr.digest_of("ghcr.io/branchleft/portal-apps:latest")


class ResolvePreviousShaTests(unittest.TestCase):
    def test_names_the_one_commit_tag_on_the_pinned_digest(self) -> None:
        versions = [version(OTHER_DIGEST, ["2" * 40]), version(DIGEST, [SHA])]
        self.assertEqual(pr.resolve_previous_sha(DIGEST, versions), SHA)

    def test_ignores_non_commit_tags(self) -> None:
        versions = [version(DIGEST, ["sha256-abc.sig", SHA])]
        self.assertEqual(pr.resolve_previous_sha(DIGEST, versions), SHA)

    def test_refuses_a_digest_with_no_commit_tag(self) -> None:
        with self.assertRaises(pr.CheckError):
            pr.resolve_previous_sha(DIGEST, [version(DIGEST, [])])

    def test_refuses_a_digest_with_two_commit_tags(self) -> None:
        with self.assertRaises(pr.CheckError):
            pr.resolve_previous_sha(DIGEST, [version(DIGEST, [SHA, "2" * 40])])

    def test_refuses_a_digest_the_registry_does_not_list(self) -> None:
        with self.assertRaises(pr.CheckError):
            pr.resolve_previous_sha(DIGEST, [version(OTHER_DIGEST, [SHA])])

    def test_refuses_a_malformed_pinned_digest(self) -> None:
        with self.assertRaises(pr.CheckError):
            pr.resolve_previous_sha("sha256:xyz", [version("sha256:xyz", [SHA])])


class LivePinTests(unittest.TestCase):
    PIN = "ghcr.io/branchleft/portal-apps@" + DIGEST

    def test_reads_the_one_control_plane_app_image_line(self) -> None:
        text = "other: x\ncontrol_plane_app_image: '" + self.PIN + "'\n"
        self.assertEqual(pr.live_pin_from_owner_vars(text), self.PIN)

    def test_reads_an_unquoted_value(self) -> None:
        text = "control_plane_app_image: " + self.PIN + "\n"
        self.assertEqual(pr.live_pin_from_owner_vars(text), self.PIN)

    def test_refuses_a_file_with_no_such_line(self) -> None:
        with self.assertRaises(pr.CheckError):
            pr.live_pin_from_owner_vars("control_plane_db_apps_image: 'x'\n")

    def test_refuses_a_file_naming_the_key_twice(self) -> None:
        text = "control_plane_app_image: " + self.PIN + "\ncontrol_plane_app_image: " + self.PIN + "\n"
        with self.assertRaises(pr.CheckError):
            pr.live_pin_from_owner_vars(text)

    def test_an_unreadable_source_fails_closed(self) -> None:
        with self.assertRaises(pr.CheckError):
            pr.fetch_live_pin("file:///nonexistent/ops1.yml")


class FailedTestsTests(unittest.TestCase):
    def test_names_each_failed_assertion_with_its_file(self) -> None:
        report = {
            "testResults": [
                {
                    "name": "/tree/test/billing.test.ts",
                    "status": "failed",
                    "assertionResults": [
                        {"status": "passed", "fullName": "billing ok"},
                        {"status": "failed", "fullName": "billing refuses a second row"},
                    ],
                }
            ]
        }
        self.assertEqual(
            pr.failed_tests(report),
            ["/tree/test/billing.test.ts > billing refuses a second row"],
        )

    def test_names_a_suite_that_failed_before_its_tests_ran(self) -> None:
        report = {
            "testResults": [
                {"name": "/tree/test/fixture.test.ts", "status": "failed", "assertionResults": []},
            ]
        }
        self.assertEqual(
            pr.failed_tests(report),
            ["/tree/test/fixture.test.ts > (suite failed before its tests ran)"],
        )

    def test_a_green_report_names_nothing(self) -> None:
        report = {"testResults": [{"name": "x", "status": "passed", "assertionResults": []}]}
        self.assertEqual(pr.failed_tests(report), [])


class VerdictTests(unittest.TestCase):
    def _report(self, work: Path, report: dict[str, Any]) -> Path:
        path = work / "report.json"
        path.write_text(json.dumps(report), encoding="utf-8")
        return path

    def test_green_when_vitest_passed_and_nothing_failed(self) -> None:
        with tempfile.TemporaryDirectory() as work:
            path = self._report(Path(work), {"testResults": []})
            self.assertEqual(pr.verdict(0, path), (pr.EXIT_GREEN, []))

    def test_red_names_the_failed_test(self) -> None:
        with tempfile.TemporaryDirectory() as work:
            path = self._report(
                Path(work),
                {
                    "testResults": [
                        {
                            "name": "t.ts",
                            "status": "failed",
                            "assertionResults": [{"status": "failed", "fullName": "reads a column"}],
                        }
                    ]
                },
            )
            code, failures = pr.verdict(1, path)
            self.assertEqual(code, pr.EXIT_RED)
            self.assertEqual(failures, ["t.ts > reads a column"])

    def test_no_report_is_an_error_never_a_green(self) -> None:
        with tempfile.TemporaryDirectory() as work:
            with self.assertRaises(pr.CheckError):
                pr.verdict(0, Path(work) / "missing.json")

    def test_a_nonzero_exit_with_no_named_failure_is_an_error(self) -> None:
        with tempfile.TemporaryDirectory() as work:
            path = self._report(Path(work), {"testResults": []})
            with self.assertRaises(pr.CheckError):
                pr.verdict(1, path)


class GiveHeadSchemaTests(unittest.TestCase):
    def test_replaces_the_previous_migrations_with_the_head_folder(self) -> None:
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            old = root / "old" / "drizzle" / "meta"
            old.mkdir(parents=True)
            (old / "_journal.json").write_text("{}", encoding="utf-8")
            (root / "old" / "drizzle" / "0001_old.sql").write_text("-- old", encoding="utf-8")
            head = root / "head"
            (head / "meta").mkdir(parents=True)
            (head / "meta" / "_journal.json").write_text('{"head": true}', encoding="utf-8")
            (head / "0002_new.sql").write_text("-- new", encoding="utf-8")

            pr.give_head_schema(root / "old", head)

            self.assertFalse((root / "old" / "drizzle" / "0001_old.sql").exists())
            self.assertTrue((root / "old" / "drizzle" / "0002_new.sql").exists())
            self.assertEqual(
                (root / "old" / "drizzle" / "meta" / "_journal.json").read_text(encoding="utf-8"),
                '{"head": true}',
            )

    def test_refuses_a_head_folder_with_no_journal(self) -> None:
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            (root / "old" / "drizzle").mkdir(parents=True)
            (root / "head").mkdir()
            with self.assertRaises(pr.CheckError):
                pr.give_head_schema(root / "old", root / "head")


if __name__ == "__main__":
    unittest.main()

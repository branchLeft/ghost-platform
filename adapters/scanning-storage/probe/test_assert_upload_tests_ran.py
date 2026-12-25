"""Tests for assert_upload_tests_ran.py, with no Docker.

Run from this folder: python3 -m unittest test_assert_upload_tests_ran
"""

from __future__ import annotations

import io
import re
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from xml.sax.saxutils import escape

import assert_upload_tests_ran as m

SUITE_FILE = (
    Path(__file__).resolve().parent.parent
    / "test"
    / "image"
    / "storage-contract.image.test.mjs"
)
TITLES = m.UPLOAD_TEST_TITLES


def case_xml(title: str, child: str = "") -> str:
    return f'<testcase name="{escape(title)}" classname="x">{child}</testcase>'


def report_xml(cases: list[str]) -> str:
    body = "".join(cases)
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        f'<testsuites><testsuite name="f">{body}</testsuite></testsuites>\n'
    )


def passing_cases() -> list[str]:
    return [case_xml(title) for title in TITLES]


def run_on_text(text: str) -> tuple[int, str, str]:
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / "report.xml"
        path.write_text(text, encoding="utf-8")
        return run_on_path(path)


def run_on_path(path: Path) -> tuple[int, str, str]:
    out = io.StringIO()
    err = io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        code = m.main(["assert_upload_tests_ran.py", str(path)])
    return code, out.getvalue(), err.getvalue()


class GuardExitCodes(unittest.TestCase):
    def test_all_pass_exits_zero_and_prints_one_line(self) -> None:
        code, out, err = run_on_text(report_xml(passing_cases()))
        self.assertEqual(0, code)
        self.assertEqual(f"upload tests ran and passed: {len(TITLES)}\n", out)
        self.assertEqual("", err)

    def test_nested_suite_counts(self) -> None:
        cases = passing_cases()
        nested = '<testsuite name="inner">' + cases[-1] + "</testsuite>"
        text = report_xml(cases[:-1]).replace("</testsuites>", nested + "</testsuites>")
        code, _, _ = run_on_text(text)
        self.assertEqual(0, code)

    def test_one_failed_exits_one_and_names_it(self) -> None:
        cases = passing_cases()
        cases[0] = case_xml(TITLES[0], '<failure message="boom"/>')
        code, _, err = run_on_text(report_xml(cases))
        self.assertEqual(1, code)
        self.assertIn(TITLES[0], err)
        self.assertIn("is failed", err)

    def test_one_errored_exits_one(self) -> None:
        cases = passing_cases()
        cases[1] = case_xml(TITLES[1], '<error message="boom"/>')
        code, _, err = run_on_text(report_xml(cases))
        self.assertEqual(1, code)
        self.assertIn(TITLES[1], err)

    def test_one_skipped_exits_one_and_names_it(self) -> None:
        cases = passing_cases()
        cases[2] = case_xml(TITLES[2], '<skipped type="skipped" message="true"/>')
        code, _, err = run_on_text(report_xml(cases))
        self.assertEqual(1, code)
        self.assertIn(TITLES[2], err)
        self.assertIn("is skipped", err)

    def test_one_todo_exits_one_and_names_it(self) -> None:
        cases = passing_cases()
        cases[3] = case_xml(TITLES[3], '<skipped type="todo" message="true"/>')
        code, _, err = run_on_text(report_xml(cases))
        self.assertEqual(1, code)
        self.assertIn(TITLES[3], err)
        self.assertIn("is todo", err)

    def test_one_missing_exits_one_and_names_it(self) -> None:
        cases = passing_cases()
        del cases[4]
        code, _, err = run_on_text(report_xml(cases))
        self.assertEqual(1, code)
        self.assertIn(TITLES[4], err)
        self.assertIn("is missing", err)

    def test_one_twice_exits_one_and_names_it(self) -> None:
        cases = passing_cases()
        cases.append(case_xml(TITLES[5]))
        code, _, err = run_on_text(report_xml(cases))
        self.assertEqual(1, code)
        self.assertIn(TITLES[5], err)
        self.assertIn("occurs 2 times", err)

    def test_empty_report_exits_two(self) -> None:
        code, _, err = run_on_text("")
        self.assertEqual(2, code)
        self.assertIn("is empty", err)

    def test_missing_file_exits_two(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            code, _, err = run_on_path(Path(folder) / "absent.xml")
        self.assertEqual(2, code)
        self.assertIn("cannot read", err)

    def test_not_xml_exits_two(self) -> None:
        code, _, err = run_on_text("this is not xml <<<")
        self.assertEqual(2, code)
        self.assertIn("is not XML", err)


class ConstantMatchesSuite(unittest.TestCase):
    def test_constant_and_suite_agree(self) -> None:
        text = SUITE_FILE.read_text(encoding="utf-8")
        suite_titles = set(re.findall(r"\bit\(\s*'([^'\\\n]*)'", text))
        required = set(TITLES)
        self.assertEqual(len(TITLES), len(required), "a title is listed twice")
        self.assertEqual(set(), required - suite_titles, "listed but not in the suite")
        self.assertIn(m.UNGUARDED_TITLE, suite_titles)
        unlisted = suite_titles - required - {m.UNGUARDED_TITLE}
        self.assertEqual(set(), unlisted, "in the suite but not listed")


if __name__ == "__main__":
    unittest.main()

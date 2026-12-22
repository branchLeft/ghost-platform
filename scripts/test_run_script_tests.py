"""Unit tests for run_script_tests: a file in which no test passes fails the run and is named."""

from __future__ import annotations

import io
import pathlib
import tempfile
import unittest

from run_script_tests import run_folder

PASSING = "import unittest\n\nclass T(unittest.TestCase):\n    def test_ok(self):\n        self.assertTrue(True)\n"


class RunScriptTestsTests(unittest.TestCase):
    def run_in(self, files: dict[str, str]) -> tuple[list[str], str]:
        with tempfile.TemporaryDirectory() as tmp:
            folder = pathlib.Path(tmp)
            for name, text in files.items():
                (folder / name).write_text(text, encoding="utf-8")
            out = io.StringIO()
            bad_files = run_folder(folder, out)
        return bad_files, out.getvalue()

    def assert_named_and_the_rest_run(self, text: str, problem: str) -> None:
        """The bad file sorts first, so the good one after it shows the run went on."""
        bad_files, out = self.run_in({"test_a_bad.py": text, "test_b_good.py": PASSING})
        self.assertEqual(len(bad_files), 1, bad_files)
        self.assertTrue(bad_files[0].startswith(f"test_a_bad.py: {problem}"), bad_files)
        self.assertIn("test_b_good.py: 1 tests", out)

    def test_passing_files_give_no_problem_and_print_counts(self) -> None:
        bad_files, out = self.run_in({"test_a.py": PASSING})
        self.assertEqual(bad_files, [])
        self.assertIn("test_a.py: 1 tests", out)

    def test_a_folder_with_no_test_file_is_a_problem(self) -> None:
        bad_files, _ = self.run_in({})
        self.assertEqual(len(bad_files), 1)
        self.assertTrue(bad_files[0].endswith("no test found"), bad_files)

    def test_a_file_that_collects_no_test_is_named(self) -> None:
        self.assert_named_and_the_rest_run("X = 1\n", "collects no test")

    def test_a_failing_test_is_named(self) -> None:
        self.assert_named_and_the_rest_run(PASSING.replace("assertTrue(True)", "assertTrue(False)"), "1 failing")

    def test_a_file_that_cannot_be_imported_is_named(self) -> None:
        self.assert_named_and_the_rest_run("import no_such_module_here\n", "cannot be loaded")

    def test_a_file_that_raises_while_loading_is_named(self) -> None:
        self.assert_named_and_the_rest_run("raise ValueError('x')\n", "cannot be loaded")

    def test_a_file_that_exits_zero_while_loading_is_named(self) -> None:
        self.assert_named_and_the_rest_run("import sys\nsys.exit(0)\n", "cannot be loaded")

    def test_a_file_that_exits_zero_in_its_set_up_is_named(self) -> None:
        text = PASSING + "\n    @classmethod\n    def setUpClass(cls):\n        raise SystemExit(0)\n"
        self.assert_named_and_the_rest_run(text, "exits before its tests finish")

    def test_a_file_whose_tests_are_all_skipped_is_named(self) -> None:
        self.assert_named_and_the_rest_run(PASSING.replace("class T", "@unittest.skip('off')\nclass T"), "no test passed")


if __name__ == "__main__":
    unittest.main()

"""Unit tests for run_script_tests: an empty, unimportable or failing file fails the run and is named."""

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
            failures = run_folder(folder, out)
        return failures, out.getvalue()

    def test_all_passing_files_give_no_failures_and_print_counts(self) -> None:
        failures, out = self.run_in({"test_a.py": PASSING})
        self.assertEqual(failures, [])
        self.assertIn("test_a.py: 1 tests", out)

    def test_a_file_that_collects_no_test_is_named(self) -> None:
        failures, _ = self.run_in({"test_empty.py": "X = 1\n", "test_a.py": PASSING})
        self.assertEqual(failures, ["test_empty.py: collects no test"])

    def test_a_file_that_cannot_be_imported_is_named_and_the_rest_run(self) -> None:
        failures, out = self.run_in({"test_broken.py": "import no_such_module_here\n", "test_a.py": PASSING})
        self.assertEqual(len(failures), 1)
        self.assertTrue(failures[0].startswith("test_broken.py: cannot import"))
        self.assertIn("test_a.py: 1 tests", out)

    def test_a_failing_test_is_named(self) -> None:
        failing = PASSING.replace("assertTrue(True)", "assertTrue(False)")
        failures, _ = self.run_in({"test_bad.py": failing})
        self.assertEqual(failures, ["test_bad.py: 1 failing"])


if __name__ == "__main__":
    unittest.main()

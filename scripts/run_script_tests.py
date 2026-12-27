"""Run every scripts/test_*.py and fail on any file in which no test passes.

unittest discover skips a file that collects nothing without a word, so a test
file can sit unrun. This runs each file, prints its test count, and names every
file that fails, holds no test, skips every test, exits early or cannot be
loaded. Exit 1 if any file is named.
"""

from __future__ import annotations

import importlib.util
import pathlib
import sys
import unittest
from typing import TextIO

SCRIPTS = pathlib.Path(__file__).resolve().parent


class CountingResult(unittest.TextTestResult):
    """Counts the tests that passed, so a file whose tests all skipped is told apart."""

    passed: int = 0

    def addSuccess(self, test: unittest.TestCase) -> None:
        super().addSuccess(test)
        self.passed += 1


def load_suite(path: pathlib.Path) -> unittest.TestSuite:
    spec = importlib.util.spec_from_file_location(path.stem, path)
    if spec is None or spec.loader is None:
        raise ImportError("no import spec")
    module = importlib.util.module_from_spec(spec)
    sys.modules[path.stem] = module
    spec.loader.exec_module(module)
    return unittest.defaultTestLoader.loadTestsFromModule(module)


def run_suite(suite: unittest.TestSuite, out: TextIO) -> str | None:
    """Run one file's tests; return what is wrong with it, or None."""
    if suite.countTestCases() == 0:
        return "collects no test"
    try:
        result = unittest.TextTestRunner(stream=out, verbosity=0, resultclass=CountingResult).run(suite)
    except SystemExit as exc:  # a test that exits must not end the whole run
        return f"exits before its tests finish ({exc!r})"
    if not result.wasSuccessful():
        bad = len(result.failures) + len(result.errors) + len(result.unexpectedSuccesses)
        return f"{bad} failing"
    if not isinstance(result, CountingResult) or result.passed == 0:
        return "no test passed: every one was skipped"
    return None


def run_folder(folder: pathlib.Path, out: TextIO) -> list[str]:
    """Run each test_*.py in folder; return one line per bad file."""
    sys.path.insert(0, str(folder))
    bad_files: list[str] = []
    total = 0
    for path in sorted(folder.glob("test_*.py")):
        try:
            suite = load_suite(path)
        except (Exception, SystemExit) as exc:  # named here, then the rest run
            bad_files.append(f"{path.name}: cannot be loaded ({exc!r})")
            continue
        count = suite.countTestCases()
        out.write(f"{path.name}: {count} tests\n")
        total += count
        problem = run_suite(suite, out)
        if problem is not None:
            bad_files.append(f"{path.name}: {problem}")
    if total == 0:
        bad_files.append(f"{folder.name}: no test found")
    out.write(f"{total} tests in all; {len(bad_files)} problem(s)\n")
    return bad_files


def main() -> int:
    bad_files = run_folder(SCRIPTS, sys.stdout)
    for line in bad_files:
        print(f"FAILED {line}")
    return 1 if bad_files else 0


if __name__ == "__main__":
    raise SystemExit(main())

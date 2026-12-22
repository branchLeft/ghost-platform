"""Run every scripts/test_*.py and fail on any file that collects no test or cannot be imported.

unittest discover skips a file that collects nothing without a word, so a test
file can sit unrun. This runs each file, prints its test count, and names every
file that is empty, unimportable or failing. Exit 1 if any file failed.
"""

from __future__ import annotations

import importlib.util
import pathlib
import sys
import unittest
from typing import TextIO

SCRIPTS = pathlib.Path(__file__).resolve().parent


def load_suite(path: pathlib.Path) -> unittest.TestSuite:
    spec = importlib.util.spec_from_file_location(path.stem, path)
    if spec is None or spec.loader is None:
        raise ImportError("no import spec")
    module = importlib.util.module_from_spec(spec)
    sys.modules[path.stem] = module
    spec.loader.exec_module(module)
    return unittest.defaultTestLoader.loadTestsFromModule(module)


def run_folder(folder: pathlib.Path, out: TextIO) -> list[str]:
    """Run each test_*.py in folder; return one line per failing file."""
    sys.path.insert(0, str(folder))
    failures: list[str] = []
    total = 0
    for path in sorted(folder.glob("test_*.py")):
        try:
            suite = load_suite(path)
        except (ImportError, SyntaxError) as exc:  # named here, then the rest run
            failures.append(f"{path.name}: cannot import ({exc!r})")
            continue
        count = suite.countTestCases()
        out.write(f"{path.name}: {count} tests\n")
        if count == 0:
            failures.append(f"{path.name}: collects no test")
            continue
        total += count
        result = unittest.TextTestRunner(stream=out, verbosity=0).run(suite)
        if not result.wasSuccessful():
            failures.append(f"{path.name}: {len(result.failures) + len(result.errors)} failing")
    out.write(f"{total} tests run; {len(failures)} file(s) failed\n")
    return failures


def main() -> int:
    failures = run_folder(SCRIPTS, sys.stdout)
    for line in failures:
        print(f"FAILED {line}")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())

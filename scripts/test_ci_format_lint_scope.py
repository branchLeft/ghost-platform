"""The format and lint skip decision fails closed: every case in the table."""

from __future__ import annotations

import unittest

from ci_format_lint_scope import decide, parse


def diff(*records: tuple[str, str]) -> bytes:
    """Build the ``--name-status -z`` output the workflow feeds the script."""
    return "".join(f"{status}\0{path}\0" for status, path in records).encode("utf-8")


# (name, diff, expected). A skip needs every path to be one the format and lint
# steps never read. Run is the answer for anything else.
TABLE: list[tuple[str, bytes, str]] = [
    ("docs markdown", diff(("M", "docs/a.md")), "skip"),
    ("nested markdown", diff(("A", "docs/x/y/z.md")), "skip"),
    ("root README", diff(("M", "README.md")), "skip"),
    ("docs png", diff(("A", "docs/img.png")), "skip"),
    ("docs txt", diff(("M", "docs/notes.txt")), "skip"),
    ("svg", diff(("M", "assets/logo.svg")), "skip"),
    ("licence", diff(("M", "LICENSE")), "skip"),
    ("nested licence", diff(("M", "vendor/x/LICENSE")), "skip"),
    ("typescript", diff(("M", "services/broker/x.ts")), "run"),
    ("javascript", diff(("M", "adapters/sso/src/x.js")), "run"),
    ("mjs", diff(("M", "widgets/verify-pins.test.mjs")), "run"),
    ("json config", diff(("M", "tsconfig.json")), "run"),
    ("prettier ignore file", diff(("M", ".prettierignore")), "run"),
    ("root package.json", diff(("M", "package.json")), "run"),
    ("lockfile", diff(("M", "pnpm-lock.yaml")), "run"),
    ("workflow file", diff(("M", ".github/workflows/repo-tooling-ci.yml")), "run"),
    ("python", diff(("M", "scripts/ci_format_lint_scope.py")), "run"),
    ("markdown uppercase extension", diff(("M", "docs/A.MD")), "run"),
    ("markdown inside a name", diff(("M", "docs/a.md.ts")), "run"),
    ("markdown renamed to ts (old side deleted)", diff(("D", "docs/a.md"), ("A", "docs/a.ts")), "run"),
    ("typescript deleted", diff(("D", "services/x.ts")), "run"),
    ("markdown deleted", diff(("D", "docs/a.md")), "run"),
    ("markdown type change", diff(("T", "docs/a.md")), "run"),
    ("non-ASCII markdown name", diff(("A", "docs/é.md")), "run"),
    ("empty diff", b"", "run"),
    ("one skippable path among a run path", diff(("M", "docs/a.md"), ("M", "services/x.ts")), "run"),
    ("odd record count", b"M\0docs/a.md\0M\0", "run"),
    ("bytes that are not UTF-8", b"M\0docs/\xff.md\0", "run"),
]


class FormatLintScopeTable(unittest.TestCase):
    def test_every_case(self) -> None:
        for name, data, expected in TABLE:
            with self.subTest(case=name):
                self.assertEqual(expected, decide(parse(data)))


class ParseTests(unittest.TestCase):
    def test_pairs_status_and_path(self) -> None:
        self.assertEqual([("M", "a"), ("D", "b")], parse(b"M\0a\0D\0b\0"))

    def test_empty_input_has_no_records(self) -> None:
        self.assertEqual([], parse(b""))

    def test_odd_count_does_not_parse(self) -> None:
        self.assertIsNone(parse(b"M\0a\0M\0"))


if __name__ == "__main__":
    unittest.main()

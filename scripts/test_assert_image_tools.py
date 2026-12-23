"""Tests for assert_image_tools.py. Run: python3 -m unittest discover -s scripts -p 'test_assert_image_tools.py'"""

from __future__ import annotations

import unittest
from collections.abc import Sequence

import assert_image_tools as check


def clean_output(typescript: int = 1) -> str:
    lines = [f"absent {path}" for path in check.ABSENT_PATHS]
    lines.append(f"typescript-dirs {typescript}")
    return "\n".join(lines) + "\n"


class Judge(unittest.TestCase):
    def test_a_clean_image_with_typescript_kept_gives_no_problems(self) -> None:
        state = check.parse_probe(clean_output())
        self.assertEqual(check.judge(state), [])

    def test_each_removed_path_still_present_is_named(self) -> None:
        for path in check.ABSENT_PATHS:
            with self.subTest(path=path):
                output = clean_output().replace(f"absent {path}", f"present {path}")
                problems = check.judge(check.parse_probe(output))
                self.assertEqual(problems, [f"still in the image: {path}"])

    def test_no_typescript_directory_is_a_problem(self) -> None:
        problems = check.judge(check.parse_probe(clean_output(typescript=0)))
        self.assertEqual(
            problems,
            ["no kept TypeScript package directory under the Ghost versions folder"],
        )


class Parse(unittest.TestCase):
    def test_empty_output_is_unusable_not_a_pass(self) -> None:
        with self.assertRaises(check.UsageError):
            check.parse_probe("")

    def test_a_missing_path_line_is_unusable(self) -> None:
        lines = clean_output().splitlines()[1:]
        with self.assertRaises(check.UsageError):
            check.parse_probe("\n".join(lines))

    def test_a_missing_count_is_unusable(self) -> None:
        lines = clean_output().splitlines()[:-1]
        with self.assertRaises(check.UsageError):
            check.parse_probe("\n".join(lines))

    def test_a_repeated_path_line_is_unusable(self) -> None:
        output = clean_output() + f"absent {check.ABSENT_PATHS[0]}\n"
        with self.assertRaises(check.UsageError):
            check.parse_probe(output)

    def test_a_stray_line_is_unusable(self) -> None:
        with self.assertRaises(check.UsageError):
            check.parse_probe(clean_output() + "warning: something\n")

    def test_a_non_numeric_count_is_unusable(self) -> None:
        output = clean_output().replace("typescript-dirs 1", "typescript-dirs many")
        with self.assertRaises(check.UsageError):
            check.parse_probe(output)


class Probe(unittest.TestCase):
    def test_one_docker_run_with_the_shell_probe(self) -> None:
        seen: list[Sequence[str]] = []

        def fake(argv: Sequence[str]) -> str:
            seen.append(argv)
            return clean_output()

        check.probe("img:ci", fake)
        self.assertEqual(len(seen), 1)
        argv = list(seen[0])
        self.assertEqual(argv[:6], ["docker", "run", "--rm", "--entrypoint", "sh", "img:ci"])
        self.assertEqual(argv[6], "-c")
        self.assertIn("/var/lib/ghost/.pnpm-store", argv[7])


class Exit(unittest.TestCase):
    def test_clean_exits_0(self) -> None:
        self.assertEqual(check.main(["--image", "img:ci"], lambda argv: clean_output()), 0)

    def test_a_problem_exits_1(self) -> None:
        output = clean_output().replace("absent /usr/local/bin/npm", "present /usr/local/bin/npm")
        self.assertEqual(check.main(["--image", "img:ci"], lambda argv: output), 1)

    def test_empty_output_exits_2(self) -> None:
        self.assertEqual(check.main(["--image", "img:ci"], lambda argv: ""), 2)

    def test_a_failed_docker_run_exits_2(self) -> None:
        def failing(argv: Sequence[str]) -> str:
            raise check.UsageError("docker run failed")

        self.assertEqual(check.main(["--image", "img:ci"], failing), 2)


if __name__ == "__main__":
    unittest.main()

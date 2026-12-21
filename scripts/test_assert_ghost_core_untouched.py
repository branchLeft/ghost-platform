"""Tests for assert_ghost_core_untouched.py. Run: python3 -m unittest discover -s scripts -p 'test_assert_ghost_core_untouched.py'"""

from __future__ import annotations

import tempfile
import unittest
from collections.abc import Sequence
from pathlib import Path

import assert_ghost_core_untouched as check

H1 = "1" * 64
H2 = "2" * 64
H3 = "3" * 64
BASE = {
    "server/models/settings.js": H1,
    "server/services/themes/theme-storage.js": H2,
    "built/admin/index.html": H3,
}
SHA_OUT = f"{H1}  ./server/models/settings.js\n{H2}  ./server/services/themes/theme-storage.js\n"


class Judge(unittest.TestCase):
    def test_identical_trees_give_no_problems(self) -> None:
        self.assertEqual(check.judge(BASE, dict(BASE)), [])

    def test_a_changed_file_is_named(self) -> None:
        built = dict(BASE, **{"server/models/settings.js": "4" * 64})
        problems = check.judge(BASE, built)
        self.assertEqual(problems, ["changed in core: server/models/settings.js"])

    def test_a_removed_file_is_named(self) -> None:
        built = {k: v for k, v in BASE.items() if k != "built/admin/index.html"}
        self.assertEqual(check.judge(BASE, built), ["removed from core: built/admin/index.html"])

    def test_an_added_file_outside_the_prefixes_is_named(self) -> None:
        built = dict(BASE, **{"server/services/themes/theme-storage.upstream.js": "5" * 64})
        self.assertEqual(
            check.judge(BASE, built),
            ["added outside the allowed prefixes: server/services/themes/theme-storage.upstream.js"],
        )

    def test_an_added_file_under_each_allowed_prefix_gives_no_problem(self) -> None:
        for prefix in check.ALLOWED_ADDITION_PREFIXES:
            with self.subTest(prefix=prefix):
                built = dict(BASE, **{prefix + "new.js": "6" * 64})
                self.assertEqual(check.judge(BASE, built), [])

    def test_a_prefix_look_alike_is_not_allowed(self) -> None:
        built = dict(BASE, **{"server/adapters/ssoevil/x.js": "7" * 64})
        self.assertEqual(len(check.judge(BASE, built)), 1)


class Parse(unittest.TestCase):
    def test_sha256sum_lines_become_core_relative_paths(self) -> None:
        self.assertEqual(
            check.parse_sha256sum(SHA_OUT),
            {"server/models/settings.js": H1, "server/services/themes/theme-storage.js": H2},
        )

    def test_a_path_with_a_space_is_kept_whole(self) -> None:
        self.assertEqual(check.parse_sha256sum(f"{H1}  ./a b/c.js\n"), {"a b/c.js": H1})

    def test_a_line_that_is_not_a_hash_is_skipped(self) -> None:
        self.assertEqual(check.parse_sha256sum("sha256sum: warning\n"), {})


class HashCore(unittest.TestCase):
    def test_docker_is_run_with_the_core_root_and_no_writes(self) -> None:
        seen: list[Sequence[str]] = []

        def fake(argv: Sequence[str]) -> str:
            seen.append(argv)
            return SHA_OUT

        self.assertEqual(check.hash_core("img:ci", fake), check.parse_sha256sum(SHA_OUT))
        argv = list(seen[0])
        self.assertEqual(argv[:6], ["docker", "run", "--rm", "--entrypoint", "sh", "img:ci"])
        self.assertIn(check.CORE_ROOT, argv[-1])

    def test_an_empty_tree_is_unusable_not_a_pass(self) -> None:
        with self.assertRaises(check.UsageError):
            check.hash_core("img:ci", lambda argv: "")


class ReadBase(unittest.TestCase):
    def test_the_base_is_the_arg_default(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "Dockerfile"
            path.write_text("# c\nARG GHOST_BASE=ghost:6.78.0-alpine@sha256:abc\nFROM x\n")
            self.assertEqual(check.read_base_image(path), "ghost:6.78.0-alpine@sha256:abc")

    def test_a_dockerfile_without_the_arg_is_unusable(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "Dockerfile"
            path.write_text("FROM x\n")
            with self.assertRaises(check.UsageError):
                check.read_base_image(path)


class Exit(unittest.TestCase):
    def test_a_missing_dockerfile_exits_2(self) -> None:
        self.assertEqual(
            check.main(["--base-from-dockerfile", "/nonexistent/Dockerfile", "--image", "x"]),
            check.EXIT_USAGE,
        )


if __name__ == "__main__":
    unittest.main()

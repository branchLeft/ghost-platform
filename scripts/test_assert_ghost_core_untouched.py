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
F = check.Entry
BASE = {
    "server/models/settings.js": F("file", "644", H1),
    "server/services/themes/theme-storage.js": F("file", "644", H2),
    "built/admin/index.html": F("file", "644", H3),
    "server/services/themes": F("dir", "755", ""),
    "server/current-link": F("link", "777", "server/models"),
}


def with_entry(path: str, entry: check.Entry) -> dict[str, check.Entry]:
    return dict(BASE, **{path: entry})


def listing(lines: Sequence[str]) -> str:
    return "\n".join(lines) + "\n"


class Judge(unittest.TestCase):
    def test_identical_trees_give_no_problems(self) -> None:
        self.assertEqual(check.judge(BASE, dict(BASE)), [])

    def test_a_changed_file_is_named(self) -> None:
        built = with_entry("server/models/settings.js", F("file", "644", "4" * 64))
        self.assertEqual(check.judge(BASE, built), ["changed in core: server/models/settings.js"])

    def test_a_removed_entry_is_named(self) -> None:
        built = {k: v for k, v in BASE.items() if k != "built/admin/index.html"}
        self.assertEqual(check.judge(BASE, built), ["removed from core: built/admin/index.html"])

    def test_an_added_file_outside_the_prefixes_is_named(self) -> None:
        built = with_entry("server/services/themes/extra.js", F("file", "644", "5" * 64))
        self.assertEqual(
            check.judge(BASE, built),
            ["added outside the allowed prefixes: server/services/themes/extra.js (file)"],
        )

    def test_an_added_file_under_each_allowed_prefix_gives_no_problem(self) -> None:
        for prefix in check.ALLOWED_ADDITION_PREFIXES:
            with self.subTest(prefix=prefix):
                built = with_entry(prefix + "new.js", F("file", "644", "6" * 64))
                self.assertEqual(check.judge(BASE, built), [])

    def test_a_prefix_look_alike_is_not_allowed(self) -> None:
        built = with_entry("server/adapters/ssoevil/x.js", F("file", "644", "7" * 64))
        self.assertEqual(len(check.judge(BASE, built)), 1)

    # The allowed directory itself: `path + "/"` must equal a prefix.
    KALOTYP = "built/admin/assets/kalotyp"

    def test_the_added_allowed_directory_with_a_file_inside_gives_no_problem(self) -> None:
        built = with_entry(self.KALOTYP, F("dir", "755", ""))
        built[self.KALOTYP + "/app.js"] = F("file", "644", "8" * 64)
        self.assertEqual(check.judge(BASE, built), [])

    def test_an_added_file_at_the_allowed_directory_path_is_refused(self) -> None:
        built = with_entry(self.KALOTYP, F("file", "644", "8" * 64))
        self.assertEqual(
            check.judge(BASE, built),
            [f"added outside the allowed prefixes: {self.KALOTYP} (file)"],
        )

    def test_an_added_link_at_the_allowed_directory_path_is_refused(self) -> None:
        built = with_entry(self.KALOTYP, F("link", "777", "/var/lib/ghost/content"))
        self.assertEqual(
            check.judge(BASE, built),
            [f"added outside the allowed prefixes: {self.KALOTYP} (link)"],
        )

    def test_a_look_alike_directory_is_refused(self) -> None:
        built = with_entry(self.KALOTYP + "-x", F("dir", "755", ""))
        self.assertEqual(
            check.judge(BASE, built),
            [f"added outside the allowed prefixes: {self.KALOTYP}-x (dir)"],
        )

    def test_a_parent_of_an_allowed_directory_is_refused(self) -> None:
        built = with_entry("built/admin/assets", F("dir", "755", ""))
        self.assertEqual(
            check.judge(BASE, built),
            ["added outside the allowed prefixes: built/admin/assets (dir)"],
        )

    # Links: added, removed, re-pointed.
    def test_an_added_link_outside_the_prefixes_is_named(self) -> None:
        built = with_entry(
            "server/services/themes/node_modules", F("link", "777", "/var/lib/ghost/content")
        )
        self.assertEqual(
            check.judge(BASE, built),
            ["added outside the allowed prefixes: server/services/themes/node_modules (link)"],
        )

    def test_an_added_link_inside_an_allowed_prefix_is_named(self) -> None:
        built = with_entry(
            "server/adapters/sso/alias", F("link", "777", "/var/lib/ghost/content")
        )
        self.assertEqual(
            check.judge(BASE, built),
            ["added an entry of kind link in an allowed place: server/adapters/sso/alias"],
        )

    def test_a_removed_link_is_named(self) -> None:
        built = {k: v for k, v in BASE.items() if k != "server/current-link"}
        self.assertEqual(check.judge(BASE, built), ["removed from core: server/current-link"])

    def test_a_re_pointed_link_is_named(self) -> None:
        built = with_entry("server/current-link", F("link", "777", "/var/lib/ghost/content"))
        self.assertEqual(
            check.judge(BASE, built),
            ["changed in core: server/current-link (link target server/models -> /var/lib/ghost/content)"],
        )

    # A file turned into a link, and back.
    def test_a_file_turned_into_a_link_is_named(self) -> None:
        built = with_entry("built/admin/index.html", F("link", "777", "/etc/hostname"))
        self.assertEqual(
            check.judge(BASE, built),
            ["changed in core: built/admin/index.html (file -> link)"],
        )

    def test_a_link_turned_into_a_file_is_named(self) -> None:
        built = with_entry("server/current-link", F("file", "777", H1))
        self.assertEqual(
            check.judge(BASE, built),
            ["changed in core: server/current-link (link -> file)"],
        )

    # Other file types.
    def test_an_added_other_file_type_is_named(self) -> None:
        built = with_entry("server/adapters/storage/fifo", F("other", "644", ""))
        self.assertEqual(
            check.judge(BASE, built),
            ["added an entry of kind other in an allowed place: server/adapters/storage/fifo"],
        )

    # Modes: a file and a directory.
    def test_a_changed_file_mode_is_named(self) -> None:
        built = with_entry("built/admin/index.html", F("file", "666", H3))
        self.assertEqual(
            check.judge(BASE, built),
            ["changed in core: built/admin/index.html (mode 644 -> 666)"],
        )

    def test_a_changed_directory_mode_is_named(self) -> None:
        built = with_entry("server/services/themes", F("dir", "777", ""))
        self.assertEqual(
            check.judge(BASE, built),
            ["changed in core: server/services/themes (mode 755 -> 777)"],
        )


class Parse(unittest.TestCase):
    def test_each_line_kind_is_read(self) -> None:
        output = listing(
            [
                f"file\t644\t{H1}\t./server/models/settings.js",
                "link\t777\t./server/current-link\tserver/models",
                "dir\t755\t./server/services/themes",
                "other\t644\t./server/fifo",
            ]
        )
        self.assertEqual(
            check.parse_listing(output),
            {
                "server/models/settings.js": F("file", "644", H1),
                "server/current-link": F("link", "777", "server/models"),
                "server/services/themes": F("dir", "755", ""),
                "server/fifo": F("other", "644", ""),
            },
        )

    def test_a_path_with_a_space_is_kept_whole(self) -> None:
        output = f"file\t644\t{H1}\t./a b/c.js\n"
        self.assertEqual(check.parse_listing(output), {"a b/c.js": F("file", "644", H1)})

    def test_a_link_target_with_a_space_is_kept_whole(self) -> None:
        output = "link\t777\t./l\tdir with space/x\n"
        self.assertEqual(check.parse_listing(output), {"l": F("link", "777", "dir with space/x")})

    def test_an_unknown_kind_is_unusable_not_skipped(self) -> None:
        with self.assertRaises(check.UsageError):
            check.parse_listing(f"file\t644\t{H1}\t./a.js\nsocket\t644\t./s\n")

    def test_a_sha256sum_warning_line_is_unusable_not_skipped(self) -> None:
        with self.assertRaises(check.UsageError):
            check.parse_listing("sha256sum: warning\n")

    def test_a_bad_digest_is_unusable(self) -> None:
        with self.assertRaises(check.UsageError):
            check.parse_listing("file\t644\tnot-a-digest\t./a.js\n")

    def test_a_non_octal_mode_is_unusable(self) -> None:
        with self.assertRaises(check.UsageError):
            check.parse_listing(f"file\t64x\t{H1}\t./a.js\n")

    def test_a_wrong_field_count_is_unusable(self) -> None:
        with self.assertRaises(check.UsageError):
            check.parse_listing("dir\t755\t./a\textra\n")
        with self.assertRaises(check.UsageError):
            check.parse_listing("link\t777\t./a\n")

    def test_an_empty_link_target_is_unusable(self) -> None:
        with self.assertRaises(check.UsageError):
            check.parse_listing("link\t777\t./a\t\n")

    def test_a_repeated_path_is_unusable(self) -> None:
        with self.assertRaises(check.UsageError):
            check.parse_listing("dir\t755\t./a\ndir\t755\t./a\n")

    def test_an_empty_listing_is_unusable(self) -> None:
        with self.assertRaises(check.UsageError):
            check.parse_listing("")


class ListCore(unittest.TestCase):
    def test_one_docker_run_with_the_core_listing(self) -> None:
        seen: list[Sequence[str]] = []

        def fake(argv: Sequence[str]) -> str:
            seen.append(argv)
            return f"file\t644\t{H1}\t./a.js\n"

        self.assertEqual(check.list_core("img:ci", fake), {"a.js": F("file", "644", H1)})
        argv = list(seen[0])
        self.assertEqual(argv[:6], ["docker", "run", "--rm", "--entrypoint", "sh", "img:ci"])
        self.assertIn(check.CORE_ROOT, argv[-1])
        self.assertIn("readlink", argv[-1])

    def test_an_empty_listing_is_unusable_not_a_pass(self) -> None:
        with self.assertRaises(check.UsageError):
            check.list_core("img:ci", lambda argv: "")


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
    def _dockerfile(self, tmp: str) -> str:
        path = Path(tmp) / "Dockerfile"
        path.write_text("ARG GHOST_BASE=ghost:x\nFROM x\n")
        return str(path)

    def test_a_missing_dockerfile_exits_2(self) -> None:
        self.assertEqual(
            check.main(["--base-from-dockerfile", "/nonexistent/Dockerfile", "--image", "x"]),
            check.EXIT_USAGE,
        )

    def test_identical_listings_exit_0(self) -> None:
        listing_text = f"file\t644\t{H1}\t./a.js\n"
        with tempfile.TemporaryDirectory() as tmp:
            code = check.main(
                ["--base-from-dockerfile", self._dockerfile(tmp), "--image", "img:ci"],
                lambda argv: listing_text,
            )
        self.assertEqual(code, check.EXIT_OK)

    def test_a_changed_listing_exits_1(self) -> None:
        base_text = f"file\t644\t{H1}\t./a.js\n"
        built_text = f"file\t644\t{H2}\t./a.js\n"
        outputs = iter([base_text, built_text])
        with tempfile.TemporaryDirectory() as tmp:
            code = check.main(
                ["--base-from-dockerfile", self._dockerfile(tmp), "--image", "img:ci"],
                lambda argv: next(outputs),
            )
        self.assertEqual(code, check.EXIT_PROBLEM)

    def test_an_unparseable_listing_exits_2(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            code = check.main(
                ["--base-from-dockerfile", self._dockerfile(tmp), "--image", "img:ci"],
                lambda argv: "sha256sum: warning\n",
            )
        self.assertEqual(code, check.EXIT_USAGE)


if __name__ == "__main__":
    unittest.main()

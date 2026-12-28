"""Tests for prove_core_untouched.py. Run: python3 -m unittest discover -s scripts -p 'test_prove_core_untouched.py'"""

from __future__ import annotations

import contextlib
import io
import tempfile
import unittest
from collections.abc import Sequence
from pathlib import Path

import assert_ghost_core_untouched as check
import prove_core_untouched as prove

H1 = "1" * 64
H2 = "2" * 64
H3 = "3" * 64
BASE_IMAGE = "ghost:base"
BASE_LISTING = (
    f"dir\t755\t./server/adapters\n"
    f"file\t644\t{H1}\t./server/services/themes/theme-storage.js\n"
    f"file\t644\t{H2}\t./server/services/themes/storage.js\n"
    f"file\t644\t{H3}\t./server/services/themes/validate.js\n"
)


H5 = "5" * 64
THEMES_BASE_LISTING = f"file\t644\t{H5}\t./casper/default.hbs\n"


def tampered_themes_listing(dockerfile: str) -> str:
    """The shipped-themes listing after the throwaway Dockerfile's tampering."""
    lines = THEMES_BASE_LISTING
    if "casper/default.hbs" in dockerfile:
        lines = lines.replace(H5, "6" * 64)
    return lines


def tampered_listing(dockerfile: str) -> str:
    """The listing of the image the throwaway Dockerfile makes, as the real tampering would leave it."""
    lines = BASE_LISTING
    if "theme-storage.js" in dockerfile:
        lines = lines.replace(H1, "4" * 64)
    if "planted.js" in dockerfile:
        lines += "dir\t755\t./server/adapters/sso\n"
        lines += "link\t777\t./server/adapters/sso/planted.js\t/etc/hostname\n"
    if "chmod 0777" in dockerfile:
        lines = lines.replace("644\t" + H2, "777\t" + H2)
    if "rm " in dockerfile:
        lines = lines.replace(f"file\t644\t{H3}\t./server/services/themes/validate.js\n", "")
    return lines


class Fake:
    """A docker stand-in: records builds and removals, and answers the check's listings."""

    def __init__(self, tamper: bool = True) -> None:
        self.tamper = tamper
        self.dockerfiles: dict[str, str] = {}
        self.removed: list[str] = []
        self.build_error = False

    def __call__(self, argv: Sequence[str], stdin_text: str | None) -> str:
        if argv[:3] == ["docker", "build", "--tag"]:
            if self.build_error:
                raise prove.UsageError("docker build failed: simulated")
            assert stdin_text is not None
            self.dockerfiles[argv[3]] = stdin_text
            return ""
        if argv[:3] == ["docker", "image", "rm"]:
            self.removed.append(argv[-1])
            return ""
        image = argv[5]
        is_themes = check.THEMES_ROOT in argv[-1]
        if image == BASE_IMAGE or not self.tamper:
            return THEMES_BASE_LISTING if is_themes else BASE_LISTING
        if is_themes:
            return tampered_themes_listing(self.dockerfiles[image])
        return tampered_listing(self.dockerfiles[image])


def run_main(fake: Fake) -> tuple[int, str, str]:
    with tempfile.TemporaryDirectory() as tmp:
        dockerfile = Path(tmp) / "Dockerfile"
        dockerfile.write_text(f"ARG GHOST_BASE={BASE_IMAGE}\nFROM x\n", encoding="utf-8")
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = prove.main(
                ["--base-from-dockerfile", str(dockerfile), "--image", "ghost-platform:ci"],
                run=fake,
            )
    return code, out.getvalue(), err.getvalue()


class Proof(unittest.TestCase):
    def test_every_case_is_refused_and_named(self) -> None:
        fake = Fake()
        code, out, err = run_main(fake)
        self.assertEqual(code, prove.EXIT_OK, err)
        for case in prove.CASES:
            self.assertIn(f"refused as it should be: {case.name}", out)
        self.assertEqual(len(out.splitlines()), len(prove.CASES))

    def test_the_throwaway_image_is_from_the_image_with_root_and_one_run(self) -> None:
        fake = Fake()
        run_main(fake)
        for text in fake.dockerfiles.values():
            self.assertTrue(text.startswith("FROM ghost-platform:ci\nUSER root\nRUN "), text)
            self.assertEqual(text.count("RUN "), 1)

    def test_a_check_that_passes_a_tampered_core_fails_the_proof(self) -> None:
        code, out, err = run_main(Fake(tamper=False))
        self.assertEqual(code, prove.EXIT_PROBLEM)
        self.assertIn("NOT refused as it should be", err)
        self.assertNotIn("refused as it should be", out)

    def test_a_build_failure_is_unusable_input(self) -> None:
        fake = Fake()
        fake.build_error = True
        code, _, err = run_main(fake)
        self.assertEqual(code, prove.EXIT_USAGE)
        self.assertIn("unusable input", err)

    def test_every_throwaway_tag_is_removed(self) -> None:
        fake = Fake()
        run_main(fake)
        self.assertEqual(sorted(fake.removed), sorted(fake.dockerfiles))
        self.assertEqual(len(fake.removed), len(prove.CASES))

    def test_each_case_names_a_path_the_check_reports(self) -> None:
        for case in prove.CASES:
            with self.subTest(case=case.name):
                self.assertIn(case.expected_path, case.name + case.run_line)


if __name__ == "__main__":
    unittest.main()

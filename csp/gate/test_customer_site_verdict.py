"""Tests for the customer-site verdict, customer_site_verdict.py.

Run: python3 -m unittest discover -s csp/gate -p 'test_customer_site_verdict.py' -v
Captures are plain dicts shaped like csp/proof/capture-customer-site.ts prints. The
expected checks are read from a manifest written to a temporary directory.
"""

from __future__ import annotations

import importlib.util
import io
import json
import sys
import tempfile
import unittest
from collections.abc import Mapping
from contextlib import redirect_stdout
from pathlib import Path
from types import ModuleType

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))  # the verdict imports magic_link_verdict from its directory
SOURCE = HERE / "customer_site_verdict.py"


def load(path: Path, name: str) -> ModuleType:
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise ImportError(path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


verdict = load(SOURCE, "customer_site_verdict_under_test")
THEMES = ["casper", "source"]
EXPECTED = ["theme:casper", "theme:source", "comments", "admin-editor", "private-site"]


def check(name: str, ok: bool = True, violations: list[dict[str, str]] | None = None) -> dict[str, object]:
    return {
        "name": name,
        "ok": ok,
        "evidence": f"evidence for {name}",
        "violations": violations or [],
    }


def capture(*checks: dict[str, object], **extra: object) -> dict[str, object]:
    run: dict[str, object] = {
        "label": "customer-site",
        "checks": list(checks),
        "foreignRequests": [],
        "thirdPartyImages": [],
        "error": None,
    }
    run.update(extra)
    return run


def holding() -> dict[str, object]:
    return capture(*(check(name) for name in EXPECTED))


def write_manifest(directory: Path, themes: list[str]) -> Path:
    path = directory / "manifest.json"
    path.write_text(json.dumps({"schema": 1, "themes": [{"name": t} for t in themes]}))
    return path


class ExpectedChecks(unittest.TestCase):
    def test_one_check_per_theme_the_manifest_lists_then_the_three(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            names = verdict.expected_checks(write_manifest(Path(directory), THEMES))
        self.assertEqual(names, EXPECTED)

    def test_the_repository_manifest_names_every_shipped_theme(self) -> None:
        names = verdict.expected_checks(verdict.MANIFEST_PATH)
        self.assertIn("theme:source", names)
        self.assertIn("theme:casper", names)
        self.assertEqual(names[-3:], ["comments", "admin-editor", "private-site"])

    def test_a_manifest_that_is_unreadable_or_names_no_theme_is_refused(self) -> None:
        bad_files: dict[str, str] = {"not JSON": "{", "no themes": '{"themes": []}'}
        for name, text in bad_files.items():
            with self.subTest(case=name), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "manifest.json"
                path.write_text(text)
                with self.assertRaises(verdict.ManifestError):
                    verdict.expected_checks(path)
        with self.assertRaises(verdict.ManifestError):
            verdict.expected_checks(Path("/nonexistent/manifest.json"))


class Judgement(unittest.TestCase):
    def failures(self, run: Mapping[str, object]) -> list[str]:
        return verdict.judge(run, EXPECTED)

    def test_every_check_held_with_no_violation_is_green(self) -> None:
        self.assertEqual(self.failures(holding()), [])

    def test_a_skipped_theme_is_red_and_named(self) -> None:
        run = capture(*(check(name) for name in EXPECTED if name != "theme:source"))
        failures = self.failures(run)
        self.assertTrue(any("theme:source did not run" in f for f in failures), failures)

    def test_a_missing_comments_or_editor_or_private_check_is_red(self) -> None:
        for name in ("comments", "admin-editor", "private-site"):
            with self.subTest(missing=name):
                run = capture(*(check(n) for n in EXPECTED if n != name))
                self.assertTrue(any(f"{name} did not run" in f for f in self.failures(run)))

    def test_a_check_that_is_not_ok_is_red_with_its_evidence(self) -> None:
        run = capture(*(check(n, ok=(n != "private-site")) for n in EXPECTED))
        failures = self.failures(run)
        self.assertEqual(len(failures), 1)
        self.assertIn("check private-site failed: evidence for private-site", failures[0])

    def test_a_violation_inside_a_check_that_says_ok_is_still_red(self) -> None:
        violation = {
            "directive": "style-src-elem",
            "blockedURI": "inline",
            "disposition": "enforce",
            "documentURI": "http://localhost:4331/",
            "frame": "http://localhost:4331/",
        }
        run = capture(
            check("theme:casper", violations=[violation]),
            *(check(n) for n in EXPECTED if n != "theme:casper"),
        )
        failures = self.failures(run)
        self.assertEqual(len(failures), 1)
        self.assertIn("1 content-policy violation(s)", failures[0])
        self.assertIn("style-src-elem blocked inline", failures[0])

    def test_a_foreign_request_from_a_site_page_is_red(self) -> None:
        failures = self.failures(holding() | {"foreignRequests": ["script https://cdn.example.test"]})
        self.assertEqual(len(failures), 1)
        self.assertIn("off the tenant's origin", failures[0])

    def test_a_third_party_image_is_a_note_not_a_failure(self) -> None:
        run = holding() | {"thirdPartyImages": ["https://static.example.test/a.png"]}
        self.assertEqual(self.failures(run), [])
        self.assertEqual(len(verdict.notes(run)), 1)

    def test_a_script_violation_in_the_admin_editor_is_a_note_not_a_failure(self) -> None:
        # Ghost Admin sits outside the customer policy (the design leaves /ghost/ out),
        # so its eval is reported, not judged. Opening the editor is what is judged.
        eval_blocked = {
            "directive": "script-src",
            "blockedURI": "eval",
            "disposition": "enforce",
            "documentURI": "http://localhost:4331/ghost/",
            "frame": "http://localhost:4331/ghost/#/editor/post",
        }
        run = capture(
            check("admin-editor", violations=[eval_blocked]),
            *(check(n) for n in EXPECTED if n != "admin-editor"),
        )
        self.assertEqual(self.failures(run), [])
        self.assertEqual(len(verdict.notes(run)), 1)

    def test_an_admin_editor_that_did_not_open_is_still_red(self) -> None:
        run = capture(*(check(n, ok=(n != "admin-editor")) for n in EXPECTED))
        self.assertTrue(any("check admin-editor failed" in f for f in self.failures(run)))

    def test_a_run_that_stopped_is_red(self) -> None:
        failures = self.failures(holding() | {"error": "Target closed"})
        self.assertTrue(any("the browser run stopped" in f for f in failures))

    def test_a_failing_check_the_manifest_does_not_expect_is_red(self) -> None:
        run = capture(*(check(n) for n in EXPECTED), check("theme:unlisted", ok=False))
        failures = self.failures(run)
        self.assertTrue(any("check theme:unlisted failed" in f for f in failures), failures)


class Command(unittest.TestCase):
    """The script's own exit code, as the gate reads it."""

    def run_main(self, text: str, manifest: Path) -> tuple[int, str]:
        original = verdict.MANIFEST_PATH
        verdict.MANIFEST_PATH = manifest
        self.addCleanup(setattr, verdict, "MANIFEST_PATH", original)
        stdin, stdout = sys.stdin, io.StringIO()
        sys.stdin = io.StringIO(text)
        try:
            with redirect_stdout(stdout):
                code = verdict.main(["http://localhost:4331"])
        finally:
            sys.stdin = stdin
        return code, stdout.getvalue()

    def test_green_exits_zero(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            code, out = self.run_main(json.dumps(holding()), write_manifest(Path(directory), THEMES))
        self.assertEqual(code, 0)
        self.assertIn("CUSTOMER SITE GATE GREEN", out)

    def test_a_skipped_theme_exits_one(self) -> None:
        run = capture(*(check(n) for n in EXPECTED if n != "theme:casper"))
        with tempfile.TemporaryDirectory() as directory:
            code, out = self.run_main(json.dumps(run), write_manifest(Path(directory), THEMES))
        self.assertEqual(code, 1)
        self.assertIn("CUSTOMER SITE GATE RED", out)

    def run_with(self, text: str, manifest: Path, extra: list[str]) -> tuple[int, str]:
        original = verdict.MANIFEST_PATH
        verdict.MANIFEST_PATH = manifest
        self.addCleanup(setattr, verdict, "MANIFEST_PATH", original)
        stdin, stdout = sys.stdin, io.StringIO()
        sys.stdin = io.StringIO(text)
        try:
            with redirect_stdout(stdout):
                code = verdict.main(["http://localhost:4331", *extra])
        finally:
            sys.stdin = stdin
        return code, stdout.getvalue()

    def test_a_sabotage_red_on_the_named_check_exits_one(self) -> None:
        run = capture(check("theme:casper", violations=[{"directive": "script-src", "blockedURI": "http://localhost:4331/a.js", "frame": "http://localhost:4331/"}]), *(check(n) for n in EXPECTED if n != "theme:casper"))
        with tempfile.TemporaryDirectory() as directory:
            code, _ = self.run_with(json.dumps(run), write_manifest(Path(directory), THEMES), ["--expect-red=theme:casper"])
        self.assertEqual(code, 1)

    def test_a_sabotage_red_on_another_check_exits_three_not_one(self) -> None:
        run = capture(*(check(n, ok=(n != "comments")) for n in EXPECTED))
        with tempfile.TemporaryDirectory() as directory:
            code, out = self.run_with(json.dumps(run), write_manifest(Path(directory), THEMES), ["--expect-red=theme:casper"])
        self.assertEqual(code, 3)
        self.assertIn("NOT THE NAMED CHECK", out)

    def test_a_sabotage_that_stays_green_exits_three(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            code, _ = self.run_with(json.dumps(holding()), write_manifest(Path(directory), THEMES), ["--expect-red=theme:*"])
        self.assertEqual(code, 3)

    def test_a_wildcard_pattern_matches_any_theme_check(self) -> None:
        run = capture(check("theme:source", violations=[{"directive": "script-src", "blockedURI": "self", "frame": "http://localhost:4331/"}]), *(check(n) for n in EXPECTED if n != "theme:source"))
        with tempfile.TemporaryDirectory() as directory:
            code, _ = self.run_with(json.dumps(run), write_manifest(Path(directory), THEMES), ["--expect-red=theme:*"])
        self.assertEqual(code, 1)

    def test_an_unknown_argument_exits_two(self) -> None:
        with redirect_stdout(io.StringIO()):
            self.assertEqual(verdict.main(["http://localhost:4331", "--bogus"]), 2)

    def test_a_capture_that_is_not_json_or_not_an_object_exits_two(self) -> None:
        for text in ("{", "[]"):
            with self.subTest(text=text), tempfile.TemporaryDirectory() as directory:
                code, _ = self.run_main(text, write_manifest(Path(directory), THEMES))
                self.assertEqual(code, 2)

    def test_the_wrong_argument_count_exits_two(self) -> None:
        with redirect_stdout(io.StringIO()):
            self.assertEqual(verdict.main([]), 2)


if __name__ == "__main__":
    unittest.main()

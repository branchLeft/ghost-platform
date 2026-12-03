"""The bucket scripts must not default their endpoint or their region.

RUNBOOK-media-backup-lifecycle.md records the owner's 2026-09-29 ruling that every
bucket leaves the ruled-out region, and the lead's ruling for this change is that
no region is guessed. The endpoint is a host address and the region is a location
name; both are required inputs with no default. Each script refuses with exit 2
when either is missing or empty.

The AST check reads each script's argument definitions and fails if either option
gets a default. The subprocess checks prove each refusal at run time, so deleting
a refusal check turns the test red rather than leaving it green on the argument
definitions alone.
"""

import ast
import pathlib
import subprocess
import sys
import unittest

SCRIPTS = (
    "render-media-bucket-policy.py",
    "render-bucket-fence-policy.py",
    "verify-bucket-fence.py",
)
_HERE = pathlib.Path(__file__).parent
_REFUSED = 2


def _option_calls(tree: ast.AST) -> dict:
    """Map each `--endpoint` / `--region` add_argument call to its keyword arguments."""
    found = {}
    for node in ast.walk(tree):
        if not (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "add_argument"
            and node.args
            and isinstance(node.args[0], ast.Constant)
            and node.args[0].value in ("--endpoint", "--region")
        ):
            continue
        found[node.args[0].value] = {kw.arg: kw.value for kw in node.keywords}
    return found


def _run(script: str, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, str(_HERE / script), *args],
        capture_output=True,
        text=True,
        timeout=60,
    )


class TestNoScriptDefaultsTheEndpointOrTheRegion(unittest.TestCase):
    def test_endpoint_and_region_have_no_default(self):
        for script in SCRIPTS:
            with self.subTest(script=script):
                tree = ast.parse((_HERE / script).read_text(encoding="utf-8"))
                options = _option_calls(tree)
                self.assertEqual(set(options), {"--endpoint", "--region"})
                self.assertNotIn("default", options["--endpoint"])
                self.assertNotIn("default", options["--region"])


class TestEachScriptRefusesWithoutEndpointOrRegion(unittest.TestCase):
    def test_missing_endpoint_exits_2(self):
        for script in SCRIPTS:
            with self.subTest(script=script):
                result = _run(script, "--region", "fsn1")
                self.assertEqual(result.returncode, _REFUSED, result.stderr)
                self.assertIn("--endpoint is required", result.stderr)

    def test_empty_endpoint_exits_2(self):
        for script in SCRIPTS:
            with self.subTest(script=script):
                result = _run(script, "--endpoint", "", "--region", "fsn1")
                self.assertEqual(result.returncode, _REFUSED, result.stderr)
                self.assertIn("--endpoint is required", result.stderr)

    def test_missing_region_exits_2(self):
        for script in SCRIPTS:
            with self.subTest(script=script):
                result = _run(script, "--endpoint", "https://objectstorage.example.test")
                self.assertEqual(result.returncode, _REFUSED, result.stderr)
                self.assertIn("--region is required", result.stderr)

    def test_empty_region_exits_2(self):
        for script in SCRIPTS:
            with self.subTest(script=script):
                result = _run(
                    script, "--endpoint", "https://objectstorage.example.test", "--region", ""
                )
                self.assertEqual(result.returncode, _REFUSED, result.stderr)
                self.assertIn("--region is required", result.stderr)


if __name__ == "__main__":
    unittest.main()

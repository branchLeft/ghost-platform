"""The bucket scripts must not default to the region the media runbook rules out.

RUNBOOK-media-backup-lifecycle.md records the owner's 2026-09-29 ruling that every
bucket leaves the ruled-out region. These three scripts defaulted to it. The
endpoint is a host address, so it is now a required input with no default; the
region is a location name and defaults to the live one. This test reads each
script's argument definitions and fails if either default returns to the
ruled-out region or the endpoint gets a default again.
"""

import ast
import pathlib
import unittest

RULED_OUT = "hel1"
LIVE = "fsn1"
SCRIPTS = (
    "render-media-bucket-policy.py",
    "render-bucket-fence-policy.py",
    "verify-bucket-fence.py",
)
_HERE = pathlib.Path(__file__).parent


def _option_calls(tree: ast.AST) -> dict:
    """Map each `--endpoint` / `--region` add_argument call to its option name."""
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


class TestNoScriptDefaultsToTheRuledOutRegion(unittest.TestCase):
    def test_endpoint_has_no_default_and_region_defaults_to_the_live_location(self):
        for script in SCRIPTS:
            with self.subTest(script=script):
                tree = ast.parse((_HERE / script).read_text(encoding="utf-8"))
                options = _option_calls(tree)
                self.assertEqual(set(options), {"--endpoint", "--region"})

                # The endpoint is a host address: it must be supplied, never defaulted.
                self.assertNotIn("default", options["--endpoint"])

                # The region is a location name: it defaults to the live one, and never
                # to the ruled-out one.
                region_default = options["--region"].get("default")
                self.assertIsInstance(region_default, ast.Constant)
                self.assertEqual(region_default.value, LIVE)
                self.assertNotIn(RULED_OUT, str(region_default.value))


if __name__ == "__main__":
    unittest.main()

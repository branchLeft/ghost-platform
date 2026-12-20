"""Red/green test for scripts/assert-image-no-test-code.sh.

Run: python3 -m unittest discover -s scripts -p 'test_assert_image_no_test_code.py' -v

The script runs inside the portal image as `sh -s ROOT < script`. Each case
builds a scratch tree shaped like the image root, runs the script the same way
the image job does, and asserts the exit status. The dirty trees must exit 1
and the clean tree must exit 0. No network and no Docker.
"""

from __future__ import annotations

import subprocess
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPT = HERE / "assert-image-no-test-code.sh"


def run_check(root: Path) -> subprocess.CompletedProcess[str]:
    with SCRIPT.open("rb") as stdin:
        return subprocess.run(
            ["sh", "-s", str(root)],
            stdin=stdin,
            capture_output=True,
            text=True,
            check=False,
        )


def write(root: Path, relative: str, text: str = "") -> None:
    path = root / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def clean_tree(root: Path) -> None:
    write(root, "portal/apps/dist/tenant/main.js", "console.log('tenant');\n")
    write(root, "portal/apps/src/app.ts", "export const app = 1;\n")


class AssertImageNoTestCodeTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.base = Path(self._tmp.name)

    def tree(self, name: str) -> Path:
        root = self.base / name
        root.mkdir()
        return root

    def test_clean_tree_exits_zero(self) -> None:
        root = self.tree("clean")
        clean_tree(root)
        result = run_check(root)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_journey_vitest_config_exits_one(self) -> None:
        root = self.tree("dirty-config")
        clean_tree(root)
        write(root, "portal/apps/vitest.journey.config.ts", "export default {};\n")
        result = run_check(root)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("vitest.journey.config.ts", result.stdout)

    def test_journey_module_exits_one(self) -> None:
        root = self.tree("dirty-journey-module")
        clean_tree(root)
        write(root, "portal/apps/src/rig.journey.ts", "export {};\n")
        result = run_check(root)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("rig.journey.ts", result.stdout)

    def test_the_same_tree_goes_from_red_to_green(self) -> None:
        root = self.tree("flip")
        clean_tree(root)
        journey = root / "portal/apps/vitest.journey.config.ts"
        write(root, "portal/apps/vitest.journey.config.ts", "export default {};\n")
        self.assertEqual(run_check(root).returncode, 1)
        journey.unlink()
        self.assertEqual(run_check(root).returncode, 0)


if __name__ == "__main__":
    unittest.main()

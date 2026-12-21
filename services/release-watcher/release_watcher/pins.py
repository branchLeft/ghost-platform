"""Regenerate widgets/pins.json for a Dockerfile, with the repo's own fetch-pins script.

The script is the one the widgets README names. It reads the Ghost base from the
Dockerfile beside it and writes pins.json next to itself, so it runs in a scratch
copy of widgets/ with the Dockerfile text written beside it: nothing in a checkout
changes. The caller passes the widgets directory it trusts (the watcher's own
checkout of main), never one from a pull request.
"""

import os
import shutil
import subprocess
import tempfile

PINS_PATH = "widgets/pins.json"
DIST_PREFIX = "widgets/dist/"
REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
WIDGETS_DIR = os.path.join(REPO_ROOT, "widgets")
SCRIPT = os.path.join("scripts", "fetch-pins.mjs")
TIMEOUT_SECONDS = 600


def regenerate(dockerfile_text, widgets_dir=WIDGETS_DIR, run=subprocess.run, dist_out=None):
    """The exact pins.json text the script writes for this Dockerfile.

    When dist_out is a dict, it is filled with the vendored bytes the script writes
    beside the pins (widgets/dist/<name> -> bytes), so the caller can commit them."""
    with tempfile.TemporaryDirectory() as scratch:
        tree = os.path.join(scratch, "widgets")
        shutil.copytree(widgets_dir, tree, ignore=shutil.ignore_patterns("dist", "node_modules"))
        with open(os.path.join(scratch, "Dockerfile"), "w", encoding="utf-8") as handle:
            handle.write(dockerfile_text)
        result = run(
            ["node", os.path.join(tree, SCRIPT)],
            cwd=scratch,
            capture_output=True,
            text=True,
            timeout=TIMEOUT_SECONDS,
        )
        if result.returncode != 0:
            raise RuntimeError(f"fetch-pins.mjs failed: {result.stderr.strip()[-500:]}")
        if dist_out is not None:
            dist_dir = os.path.join(tree, "dist")
            if os.path.isdir(dist_dir):
                for name in sorted(os.listdir(dist_dir)):
                    with open(os.path.join(dist_dir, name), "rb") as handle:
                        dist_out[name] = handle.read()
        with open(os.path.join(tree, "pins.json"), encoding="utf-8") as handle:
            return handle.read()

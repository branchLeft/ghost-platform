"""The entrypoint reads an older stack's storage settings as today's render would write them.

Runs docker-entrypoint.branchleft.sh itself, with the upstream entrypoint replaced by a program that
prints the environment it was given. The older stack is the reviewed copy of the one that is live
(render-core/test/tenant-zero/tenant-5.0.0/compose.yml); the settings it must become are
render-core's golden file for the same site.
"""

import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ENTRYPOINT = ROOT / "docker-entrypoint.branchleft.sh"
OLDER = ROOT / "render-core/test/tenant-zero/tenant-5.0.0/compose.yml"
TODAY = ROOT / "render-core/test/golden/tenant-zero.compose.yml"
SECRETS = {"GHOST_S3_ACCESS_KEY_ID": "key id 'x'", "GHOST_S3_SECRET_ACCESS_KEY": "a/b+c$d`e\"f\\g h"}
SETTING = re.compile(r"^      (storage__\w+): (.*)$", re.MULTILINE)
# An older stack mounts no metrics volume, so it gets no metrics file.
NOT_CARRIED = re.compile(r"__metrics(TextfilePath|Tenant)$")


def storage_settings(compose: Path) -> dict[str, str]:
    """The first service's storage settings, with each secret reference given its test value."""
    service = compose.read_text(encoding="utf-8").split("\n    healthcheck:", 1)[0]
    found: dict[str, str] = {}
    for name, raw in SETTING.findall(service):
        value = raw.strip("'")
        reference = re.match(r"\$\{(\w+):\?", value)
        found[name] = SECRETS[reference[1]] if reference else value
    return found


def start(entrypoint: Path, settings: dict[str, str]) -> subprocess.CompletedProcess[bytes]:
    """Run the entrypoint as the container does; the stand-in prints the environment, NUL-ended."""
    with tempfile.TemporaryDirectory() as directory:
        upstream = Path(directory) / "docker-entrypoint.sh"
        upstream.write_text("#!/bin/sh\nexec env -0\n", encoding="utf-8")
        upstream.chmod(0o755)
        environment = {
            "PATH": f"{directory}{os.pathsep}{os.environ['PATH']}",
            "GHOST_INSTALL": directory,
            **settings,
        }
        return subprocess.run(
            ["/bin/sh", str(entrypoint), "node", "current/index.js"],
            env=environment,
            capture_output=True,
            check=False,
            timeout=30,
        )


def storage_seen(run: subprocess.CompletedProcess[bytes]) -> dict[str, str]:
    pairs = [entry.split("=", 1) for entry in run.stdout.decode().split("\0") if "=" in entry]
    return {name: value for name, value in pairs if name.startswith("storage__")}


class OlderStorageSettings(unittest.TestCase):
    older = storage_settings(OLDER)
    today = {n: v for n, v in storage_settings(TODAY).items() if not NOT_CARRIED.search(n)}

    def test_the_two_stacks_are_what_this_file_says_they_are(self) -> None:
        self.assertEqual(self.older["storage__active"], "S3Storage")
        self.assertEqual(len(self.older), 11)
        self.assertEqual(len(self.today), 39)

    def test_becomes_exactly_what_todays_render_writes(self) -> None:
        run = start(ENTRYPOINT, self.older)
        self.assertEqual(run.returncode, 0, run.stderr.decode())
        self.assertEqual(storage_seen(run), self.today)

    def test_no_value_is_printed(self) -> None:
        run = start(ENTRYPOINT, self.older)
        for secret in SECRETS.values():
            self.assertNotIn(secret, run.stderr.decode())

    def test_a_stack_rendered_today_is_passed_on_unchanged(self) -> None:
        run = start(ENTRYPOINT, self.today)
        self.assertEqual(run.returncode, 0, run.stderr.decode())
        self.assertEqual(storage_seen(run), self.today)

    def assert_refused(self, settings: dict[str, str]) -> None:
        run = start(ENTRYPOINT, settings)
        self.assertNotEqual(run.returncode, 0)
        self.assertIn("FATAL:", run.stderr.decode())
        self.assertEqual(run.stdout, b"")

    def test_an_incomplete_or_mixed_stack_is_still_refused(self) -> None:
        for name in ("bucket", "cdnUrl", "multipartUploadThresholdBytes", "multipartChunkSizeBytes"):
            with self.subTest(missing=name):
                key = f"storage__S3Storage__{name}"
                self.assert_refused({n: v for n, v in self.older.items() if n != key})
        for feature in ("images", "media", "files"):
            with self.subTest(bare=feature):
                self.assert_refused({**self.older, f"storage__{feature}__adapter": "S3Storage"})
        with self.subTest("another prefix"):
            other = {"storage__S3Storage__staticFileURLPrefix": "other"}
            self.assert_refused({**self.older, **other})
        with self.subTest("a local adapter"):
            self.assert_refused({**self.older, "storage__active": "LocalImagesStorage"})

    def test_sabotage_without_the_step_the_older_stack_is_refused(self) -> None:
        text = ENTRYPOINT.read_text(encoding="utf-8")
        call = "        adopt_older_storage_settings\n"
        self.assertEqual(text.count(call), 1)
        with tempfile.TemporaryDirectory() as directory:
            broken = Path(directory) / "entrypoint.sh"
            broken.write_text(text.replace(call, ""), encoding="utf-8")
            run = start(broken, self.older)
        self.assertNotEqual(run.returncode, 0)
        self.assertIn("storage__images__adapter is not set", run.stderr.decode())


if __name__ == "__main__":
    unittest.main()

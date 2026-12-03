"""Refuse an image:tag without a digest in the scripts that run containers (#4453).

A tag such as mysql:8.0 or caddy:2.11.4-alpine moves under a test without any
change to this repo. Every image operand in a container-running line must carry
@sha256:<digest>.

An image operand is a name:tag token on a non-comment line that runs docker or
assigns an *_IMAGE / *_TAG variable. Two shapes are not images and are skipped
structurally, not by name: a numeric tag (a port or uid:gid pair) and a tag
of "local" (an image this repo builds, never pulled).

scripts/test-colour-swap-mysql.sh is excluded: its pin is owned by gp#1184
(test_colour_swap_mysql_pin.py) and is not changed here.

Run: python3 -m unittest discover -s scripts -p 'test_script_image_pins.py'
No network: the digests were read from the registry and are recorded in the scripts.
"""

from __future__ import annotations

import pathlib
import re
import unittest

SCRIPTS = pathlib.Path(__file__).resolve().parent
EXCLUDED = {"test-colour-swap-mysql.sh"}
CHECKED_PY = ("demo_boot_egress_proof.py",)

# A name:tag token standing alone as a shell word (after whitespace, a quote or
# '=', and before whitespace, a quote, a backslash or the end of the line), with
# no digest after the tag.
REF = re.compile(
    r"""(?<=[\s"'=])((?:[a-z0-9][a-z0-9._-]*/)*[a-z0-9][a-z0-9._-]*):([A-Za-z0-9][A-Za-z0-9._-]*)(?![@A-Za-z0-9._-])(?!@sha256:)""",
)
CONTAINER_LINE = re.compile(r"docker|^\s*[A-Za-z_]*(IMAGE|TAG)[A-Za-z_]*=")


def floating_refs(text: str) -> list[str]:
    """Return each image:tag operand in text that carries no digest."""
    found: list[str] = []
    for line in text.splitlines():
        if line.lstrip().startswith("#") or not CONTAINER_LINE.search(line):
            continue
        for match in REF.finditer(line):
            tag = match.group(2)
            if tag == "local" or tag.isdigit():
                continue
            found.append(match.group(0))
    return found


def checked_files() -> list[pathlib.Path]:
    shell = [p for p in sorted(SCRIPTS.glob("*.sh")) if p.name not in EXCLUDED]
    return shell + [SCRIPTS / name for name in CHECKED_PY]


class ScriptImagePinTests(unittest.TestCase):
    def test_no_script_has_an_image_ref_without_a_digest(self) -> None:
        failures: dict[str, list[str]] = {}
        for path in checked_files():
            found = floating_refs(path.read_text(encoding="utf-8"))
            if found:
                failures[path.name] = found
        self.assertEqual(failures, {})

    def test_checker_refuses_a_tag_without_a_digest(self) -> None:
        # Control: the rule fails on the tags this item removed, in any name.
        self.assertEqual(floating_refs("    docker run -d mysql:8.0 >/dev/null\n"), ["mysql:8.0"])
        self.assertEqual(floating_refs('CADDY_IMAGE="caddy:2.11.4-alpine"\n'), ["caddy:2.11.4-alpine"])
        self.assertEqual(floating_refs('docker run -d "ghcr.io/letsencrypt/pebble-challtestsrv:2.7.0"\n'), ["ghcr.io/letsencrypt/pebble-challtestsrv:2.7.0"])

    def test_checker_accepts_a_digest_and_skips_non_images(self) -> None:
        pinned = 'CADDY_IMAGE="caddy:2.11.4-alpine@sha256:' + "a" * 64 + '"\n'
        self.assertEqual(floating_refs(pinned), [])
        self.assertEqual(floating_refs("docker run -p 127.0.0.1:18080:8080 x\n"), [])
        self.assertEqual(floating_refs("docker run --rm demo:local true\n"), [])


if __name__ == "__main__":
    unittest.main()

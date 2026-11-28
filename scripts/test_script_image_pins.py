"""Refuse a floating image tag in the scripts that run containers (#4453).

A tag such as mysql:8.0 or caddy:2.11.4-alpine moves under a test without any
change to this repo. Every image operand in these scripts must carry a digest.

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

# An image operand: name:tag, with no digest, standing alone as a shell word
# (after whitespace, a quote or '=', and before whitespace, a quote, a
# backslash or the end of the line). A pinned name:tag@sha256:... never matches.
FLOATING_REF = re.compile(
    r"""(?<=[\s"'=])([a-z0-9][a-z0-9._/-]*(?::[0-9]+)?/[a-z0-9._/-]+|[a-z0-9][a-z0-9._-]*):([A-Za-z0-9][A-Za-z0-9._-]*)(?=[\s"'\\]|$)""",
    re.MULTILINE,
)
KNOWN_IMAGE = re.compile(
    r"^(mysql|caddy|node|python|docker|curlimages/curl|ghcr.io/letsencrypt/pebble):[0-9]|^debian:bookworm"
)


def floating_refs(text: str) -> list[str]:
    """Return every name:tag operand in text that carries no digest and is a known image."""
    refs = [f"{m.group(1)}:{m.group(2)}" for m in FLOATING_REF.finditer(text)]
    return [r for r in refs if KNOWN_IMAGE.match(r)]


def checked_files() -> list[pathlib.Path]:
    shell = [p for p in sorted(SCRIPTS.glob("*.sh")) if p.name not in EXCLUDED]
    return shell + [SCRIPTS / name for name in CHECKED_PY]


class ScriptImagePinTests(unittest.TestCase):
    def test_no_script_has_a_floating_image_ref(self) -> None:
        failures: dict[str, list[str]] = {}
        for path in checked_files():
            found = floating_refs(path.read_text(encoding="utf-8"))
            if found:
                failures[path.name] = found
        self.assertEqual(failures, {})

    def test_checker_refuses_a_floating_tag(self) -> None:
        # Control: the rule fails on the tags this item removed.
        self.assertEqual(floating_refs("    mysql:8.0 >/dev/null\n"), ["mysql:8.0"])
        self.assertEqual(floating_refs('CADDY_IMAGE="caddy:2.11.4-alpine"\n'), ["caddy:2.11.4-alpine"])
        self.assertEqual(floating_refs('X="curlimages/curl:8.16.0"\n'), ["curlimages/curl:8.16.0"])

    def test_checker_accepts_a_digest(self) -> None:
        pinned = 'CADDY_IMAGE="caddy:2.11.4-alpine@sha256:' + "a" * 64 + '"\n'
        self.assertEqual(floating_refs(pinned), [])


if __name__ == "__main__":
    unittest.main()

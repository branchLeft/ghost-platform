"""Refuse a floating image tag in the MySQL colour-swap proof (QA-164).

The script must run MySQL by digest. A tag such as mysql:8.0 moves under the
proof without any change to this repo, so the test fails on it.

Run: python3 -m unittest discover -s scripts -p 'test_colour_swap_mysql_pin.py'
No network: the digest is the one read from the registry and recorded here.
"""

from __future__ import annotations

import pathlib
import re
import unittest

SCRIPT = pathlib.Path(__file__).resolve().parent / "test-colour-swap-mysql.sh"
MYSQL_DIGEST = "sha256:7dcddc01f13bab2f15cde676d44d01f61fc9f99fe7785e86196dfc07d358ae2b"

# An image operand: name:tag, with no digest, standing alone as a shell word
# (after whitespace, a quote or '=', and before whitespace, a quote, a
# backslash or the end of the line). A pinned name@sha256:... never matches.
FLOATING_REF = re.compile(
    r"""(?<=[\s"'=])([a-z0-9][a-z0-9._/-]*):([A-Za-z0-9][A-Za-z0-9._-]*)(?=[\s"'\\]|$)""",
    re.MULTILINE,
)
IMAGE_ASSIGN = re.compile(r'^MYSQL_IMAGE="([^"]+)"$', re.MULTILINE)


def floating_refs(text: str) -> list[str]:
    """Return every name:tag operand in text that carries no digest."""
    return [f"{m.group(1)}:{m.group(2)}" for m in FLOATING_REF.finditer(text)]


class ColourSwapMysqlPinTests(unittest.TestCase):
    def setUp(self) -> None:
        self.text = SCRIPT.read_text(encoding="utf-8")

    def test_mysql_image_is_pinned_by_digest(self) -> None:
        assigns = IMAGE_ASSIGN.findall(self.text)
        self.assertEqual(assigns, [f"mysql:8.0@{MYSQL_DIGEST}"])

    def test_script_has_no_floating_image_ref(self) -> None:
        self.assertEqual(floating_refs(self.text), [])

    def test_checker_refuses_a_floating_tag(self) -> None:
        # Control: the rule fails on the tag this item removed.
        floating = 'docker run -d \\\n    --name x \\\n    mysql:8.0 >/dev/null\n'
        self.assertEqual(floating_refs(floating), ["mysql:8.0"])
        quoted = 'MYSQL_IMAGE="mysql:8.0"\n'
        self.assertEqual(floating_refs(quoted), ["mysql:8.0"])

    def test_checker_accepts_a_digest(self) -> None:
        pinned = f'MYSQL_IMAGE="mysql:8.0@{MYSQL_DIGEST}"\ndocker run "$MYSQL_IMAGE"\n'
        self.assertEqual(floating_refs(pinned), [])


if __name__ == "__main__":
    unittest.main()

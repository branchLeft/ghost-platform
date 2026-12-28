"""Tests for shipped_trees.check_bundle_pins: the pin check replayed for each commit.

Run: python3 -m unittest discover -s themes/footer-credit -p 'test_shipped_trees.py'
"""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import shipped_trees as st  # noqa: E402


def make_theme(root: Path, name: str, text: str) -> str:
    """Writes a small theme under root/name and returns its tree hash."""
    theme = root / name
    theme.mkdir(parents=True)
    (theme / "default.hbs").write_text(text)
    return st.tree_sha256(theme)


class CheckBundlePins(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.post = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_a_base_image_theme_with_no_fetched_directory_is_skipped(self) -> None:
        # An older commit: casper was a base-image theme, so it has no entry to pin
        # and no directory in the bundle. The check must neither read nor fail on it.
        pin = make_theme(self.post, "london", "london\n")
        themes: list[dict[str, object]] = [
            {"name": "casper", "source": "base-image"},
            {"name": "london", "source": "github", "treeSha256": pin},
        ]
        st.check_bundle_pins(themes, self.post, "0123456789abcdef")

    def test_a_base_image_entry_with_a_directory_is_still_not_checked(self) -> None:
        make_theme(self.post, "casper", "base image's copy\n")
        themes: list[dict[str, object]] = [{"name": "casper", "source": "base-image"}]
        st.check_bundle_pins(themes, self.post, "0123456789abcdef")

    def test_a_fetched_theme_that_differs_from_its_pin_is_refused(self) -> None:
        make_theme(self.post, "london", "london\n")
        themes: list[dict[str, object]] = [
            {"name": "london", "source": "github", "treeSha256": "0" * 64},
        ]
        with self.assertRaises(SystemExit) as raised:
            st.check_bundle_pins(themes, self.post, "0123456789abcdef")
        self.assertIn("london bundle differs from its pin", str(raised.exception))

    def test_a_fetched_theme_missing_from_the_bundle_is_refused(self) -> None:
        themes: list[dict[str, object]] = [
            {"name": "casper", "source": "github", "treeSha256": "0" * 64},
        ]
        with self.assertRaises(FileNotFoundError):
            st.check_bundle_pins(themes, self.post, "0123456789abcdef")


if __name__ == "__main__":
    unittest.main()

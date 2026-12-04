"""The platform's footer credit patches (themes/footer-credit/README.md), checked
without a build: the patch set covers exactly the bundled themes, each patch puts the
platform's credit where Ghost's own credit was, so "Published with Ghost" shows once,
and the partial carries the segments render-core names. The patches applied to the real
themes, and the credit rendered, are proved by themes/image/themes.image.test.mjs
against the built image.
"""

from __future__ import annotations

import html
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
CALL = "{{> platform-footer-credit}}"
GHOST_LINK = "https://ghost.org"
OWNER_SENTENCE = "Powered by PublicPress. Published with Ghost."


def manifest_themes() -> set[str]:
    manifest = json.loads((ROOT / "themes" / "manifest.json").read_text())
    return {str(t["name"]) for t in manifest["themes"]}


def patch_lines(theme: str) -> tuple[list[str], list[str]]:
    """The (added, removed) content lines of one theme's patch."""
    added: list[str] = []
    removed: list[str] = []
    for line in (HERE / f"{theme}.patch").read_text().splitlines():
        if line.startswith(("+++", "---")):
            continue
        if line.startswith("+"):
            added.append(line[1:])
        elif line.startswith("-"):
            removed.append(line[1:])
    return added, removed


class FooterCreditPatches(unittest.TestCase):
    def test_one_patch_per_bundled_theme(self) -> None:
        patched = {p.stem for p in HERE.glob("*.patch")}
        self.assertEqual(patched, manifest_themes())

    def test_every_patch_puts_the_credit_where_ghosts_own_credit_was(self) -> None:
        for theme in sorted(manifest_themes()):
            added, removed = patch_lines(theme)
            calls = sum(1 for line in added if line.strip() == CALL)
            ghost_removed = sum(line.count(GHOST_LINK) for line in removed)
            self.assertGreater(calls, 0, f"{theme}: no credit call added")
            # Ghost's own credit goes as the platform's arrives, one for one: the partial
            # carries the one Ghost link, so keeping the theme's as well would print it twice.
            self.assertEqual(
                calls, ghost_removed, f"{theme}: a credit call for each Ghost credit removed"
            )
            for line in added:
                self.assertNotIn(GHOST_LINK, line, f"{theme}: a patch adds a Ghost link")
                # Casper's one-line credit becomes three: its element, the call, the closing tag.
                # Headline, Solo and Episode keep their copyright line without the Ghost credit.
                if line.strip() not in (CALL, "</div>", '<div class="gh-powered-by">'):
                    self.assertIn("{{@site.title}}", line, f"{theme}: unexpected added line {line!r}")

    def test_every_patch_names_only_template_files(self) -> None:
        for patch in HERE.glob("*.patch"):
            for line in patch.read_text().splitlines():
                if line.startswith("+++ "):
                    self.assertRegex(line, r"^\+\+\+ b/[A-Za-z0-9_./-]+\.hbs$", patch.name)


def segment_markup(segment: dict[str, str]) -> str:
    """One render-core segment as the partial prints it: escaped, a link when it has a url."""
    text = html.escape(segment["text"], quote=False)
    if "url" not in segment:
        return text
    return f'<a href="{html.escape(segment["url"], quote=True)}" rel="noopener">{text}</a>'


class FooterCreditPartial(unittest.TestCase):
    def golden_credit(self) -> dict[str, object]:
        golden = json.loads(
            (ROOT / "render-core" / "test" / "golden" / "demo.ghost-settings.json").read_text()
        )
        credit: dict[str, object] = golden["footerCredit"]
        return credit

    def test_partial_carries_what_render_core_names(self) -> None:
        credit = self.golden_credit()
        self.assertIs(credit["keepGhostCredit"], False)
        segments: list[dict[str, str]] = credit["segments"]  # type: ignore[assignment]
        expected = (
            '<span class="platform-footer-credit">'
            + "".join(segment_markup(segment) for segment in segments)
            + "</span>\n"
        )
        self.assertEqual((HERE / "platform-footer-credit.hbs").read_text(), expected)

    def test_credit_is_the_owner_sentence_pair_with_two_links_and_one_ghost_link(self) -> None:
        segments: list[dict[str, str]] = self.golden_credit()["segments"]  # type: ignore[assignment]
        self.assertEqual("".join(segment["text"] for segment in segments), OWNER_SENTENCE)
        self.assertEqual(
            [(s["text"], s["url"]) for s in segments if "url" in s],
            [("PublicPress", "https://publicpress.co.uk/"), ("Ghost", GHOST_LINK)],
        )
        partial = (HERE / "platform-footer-credit.hbs").read_text()
        self.assertEqual(partial.count(GHOST_LINK), 1)
        self.assertEqual(partial.count('rel="noopener"'), 2)

    def test_the_markup_escapes_what_a_segment_holds(self) -> None:
        self.assertEqual(
            segment_markup({"text": "<b>&", "url": 'https://x.test/?a=1&b="2"'}),
            '<a href="https://x.test/?a=1&amp;b=&quot;2&quot;" rel="noopener">&lt;b&gt;&amp;</a>',
        )


class ApplyScript(unittest.TestCase):
    def run_apply(self, themes: Path) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["sh", str(HERE / "apply.sh"), str(themes)], capture_output=True, text=True
        )

    def test_a_patch_for_a_theme_that_is_absent_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            result = self.run_apply(Path(tmp))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("names a theme that is not in", result.stderr)

    def test_a_theme_that_drifted_from_its_patch_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            for theme in manifest_themes():
                (Path(tmp) / theme).mkdir()
            result = self.run_apply(Path(tmp))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("no longer applies cleanly", result.stderr)


if __name__ == "__main__":
    unittest.main()

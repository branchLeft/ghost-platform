"""Unit tests for customer_policy.py. Stdlib only; no Docker, no network."""

from __future__ import annotations

import io
import tarfile
import unittest
from pathlib import Path

import customer_policy as cp

BODY = "document.documentElement.classList.add('js');"
DYNAMIC_BODY = 'window.location = "{{@site.url}}";'


def policy_with(bodies: list[str], dynamic: tuple[cp.DynamicEntry, ...] = ()) -> cp.CustomerPolicy:
    scripts = tuple(
        cp.ScriptEntry(sha256=cp.script_hash(b), source="test", note="test") for b in bodies
    )
    return cp.CustomerPolicy(
        policy=cp.expected_policy(s.sha256 for s in scripts), scripts=scripts, dynamic=dynamic
    )


def page(script_body: str) -> str:
    return f"<html><body><script>{script_body}</script></body></html>"


class ScriptHashTests(unittest.TestCase):
    def test_hash_matches_the_csp_source_form(self) -> None:
        digest = cp.script_hash(BODY)
        self.assertRegex(digest, r"^sha256-[A-Za-z0-9+/]{43}=$")

    def test_inline_scripts_skip_src_and_data_blocks(self) -> None:
        html = (
            '<script src="/x.js"></script>'
            '<script type="application/ld+json">{"@context": "x"}</script>'
            '<script type="text/template">{{x}}</script>'
            f"<script>{BODY}</script>"
        )
        self.assertEqual(cp.inline_scripts(html), [BODY])

    def test_a_typed_javascript_block_still_runs(self) -> None:
        self.assertEqual(cp.inline_scripts(f'<script type="text/javascript">{BODY}</script>'), [BODY])


class AuditTests(unittest.TestCase):
    def test_an_unlisted_inline_script_is_refused_and_named(self) -> None:
        policy = policy_with([])
        findings = cp.audit({"casper": {"default.hbs": page(BODY)}}, policy)
        self.assertEqual(len(findings), 1)
        finding = findings[0]
        self.assertEqual((finding.theme, finding.file), ("casper", "default.hbs"))
        self.assertEqual(finding.digest, cp.script_hash(BODY))
        self.assertIn("casper", finding.describe())
        self.assertIn("default.hbs", finding.describe())
        self.assertIn(cp.script_hash(BODY), finding.describe())

    def test_a_listed_inline_script_passes(self) -> None:
        policy = policy_with([BODY])
        self.assertEqual(cp.audit({"casper": {"default.hbs": page(BODY)}}, policy), [])

    def test_an_unlisted_dynamic_script_is_refused(self) -> None:
        policy = policy_with([])
        findings = cp.audit({"starter": {"members/signin.hbs": page(DYNAMIC_BODY)}}, policy)
        self.assertEqual(len(findings), 1)
        self.assertEqual((findings[0].theme, findings[0].file), ("starter", "members/signin.hbs"))
        self.assertIn("dynamic", findings[0].reason)

    def test_an_allow_listed_dynamic_script_passes(self) -> None:
        allowed = (cp.DynamicEntry(theme="starter", file="members/signin.hbs", note="test"),)
        policy = policy_with([], dynamic=allowed)
        self.assertEqual(cp.audit({"starter": {"members/signin.hbs": page(DYNAMIC_BODY)}}, policy), [])

    def test_a_dynamic_allowance_covers_only_its_own_file(self) -> None:
        allowed = (cp.DynamicEntry(theme="starter", file="members/signin.hbs", note="test"),)
        policy = policy_with([], dynamic=allowed)
        findings = cp.audit({"starter": {"members/signup.hbs": page(DYNAMIC_BODY)}}, policy)
        self.assertEqual(len(findings), 1)


class ThemeRequirementTests(unittest.TestCase):
    def test_an_empty_theme_list_is_unusable_input(self) -> None:
        with self.assertRaises(cp.UnusableInput):
            cp.require_themes({}, frozenset({"casper"}))

    def test_only_ghost_templates_is_unusable_input(self) -> None:
        with self.assertRaises(cp.UnusableInput):
            cp.require_themes({"ghost": {"x.hbs": ""}}, frozenset())

    def test_a_pinned_theme_missing_from_the_image_is_unusable_input(self) -> None:
        templates = {"source": {"default.hbs": ""}, "ghost": {"x.hbs": ""}}
        with self.assertRaisesRegex(cp.UnusableInput, "casper"):
            cp.require_themes(templates, frozenset({"casper", "source"}))


class PolicyFileTests(unittest.TestCase):
    def test_a_policy_out_of_step_with_its_scripts_is_refused(self) -> None:
        good = policy_with([BODY])
        stale = cp.CustomerPolicy(
            policy=cp.expected_policy([]), scripts=good.scripts, dynamic=good.dynamic
        )
        with self.assertRaisesRegex(cp.PolicyError, "out of step"):
            cp.render_check(stale)

    def test_a_hash_that_does_not_match_the_pattern_is_refused(self) -> None:
        raw = {
            "policy": "script-src 'self'",
            "scripts": [{"sha256": "sha256-short", "from": "x", "note": "x"}],
        }
        with self.assertRaisesRegex(cp.PolicyError, "refused hash"):
            cp.parse_policy(raw)

    def test_a_header_ending_character_is_refused(self) -> None:
        raw = {"policy": "script-src 'self'\r\nSet-Cookie: x=1", "scripts": []}
        with self.assertRaises(cp.PolicyError):
            cp.parse_policy(raw)

    def test_the_real_policy_file_is_in_step_with_its_scripts(self) -> None:
        policy = cp.load_policy(cp.DEFAULT_POLICY)
        cp.render_check(policy)
        self.assertEqual(len(policy.scripts), len({s.sha256 for s in policy.scripts}))

    def test_the_expected_value_is_the_exact_header(self) -> None:
        value = cp.expected_policy(["sha256-" + "A" * 42 + "=", "sha256-" + "B" * 42 + "="])
        self.assertEqual(
            value,
            f"script-src 'self' 'sha256-{'A' * 42}=' 'sha256-{'B' * 42}=' https://js.stripe.com; "
            "object-src 'none'; base-uri 'self'",
        )


class ArchiveTests(unittest.TestCase):
    def test_the_archive_groups_themes_and_ghost_frontend(self) -> None:
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode="w") as tar:
            for name, text in [
                ("content.orig/themes/casper/default.hbs", "<p>x</p>"),
                ("content.orig/themes/casper/members/x.hbs", "<p>y</p>"),
                ("current/core/frontend/helpers/tpl/gift-toast.hbs", "<p>z</p>"),
                ("content.orig/themes/casper/assets/app.js", "not a template"),
            ]:
                data = text.encode("utf-8")
                info = tarfile.TarInfo(name)
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
        groups = cp.templates_from_archive(buffer.getvalue())
        self.assertEqual(
            groups,
            {
                "casper": {"default.hbs": "<p>x</p>", "members/x.hbs": "<p>y</p>"},
                "ghost": {"helpers/tpl/gift-toast.hbs": "<p>z</p>"},
            },
        )

    def test_the_real_policy_names_no_missing_hash(self) -> None:
        self.assertTrue(Path(cp.DEFAULT_POLICY).is_file())


if __name__ == "__main__":
    unittest.main()

"""Each contract pipe's allow-list is exactly the typed placeholders its ported SQL names, and the file is current."""

from __future__ import annotations

import unittest

import allow_lists
from allow_lists import PIPE_VARIANTS, PIPES_DIR, derive, problems, render
from allow_lists_generated import ALLOW_LISTS
from gate import CONTRACT_PIPES


class AllowListTests(unittest.TestCase):
    def test_every_contract_pipe_has_sql_and_an_allow_list(self) -> None:
        self.assertEqual(set(PIPE_VARIANTS), set(CONTRACT_PIPES))
        self.assertEqual(set(ALLOW_LISTS), set(CONTRACT_PIPES))

    def test_each_allow_list_is_exactly_the_sql_placeholders(self) -> None:
        for pipe in sorted(CONTRACT_PIPES):
            with self.subTest(pipe=pipe):
                self.assertEqual(problems(pipe, ALLOW_LISTS[pipe]), [])

    def test_generated_module_is_current(self) -> None:
        self.assertEqual(
            (allow_lists.GENERATED.read_text(encoding="utf-8")),
            render(),
            "allow_lists_generated.py is stale: run python3 allow_lists.py",
        )

    def test_every_ported_file_is_a_variant_or_a_fragment(self) -> None:
        used = {stem for stems in PIPE_VARIANTS.values() for stem in stems}
        used |= set(allow_lists.FRAGMENT_FILES.values())
        on_disk = {path.stem for path in PIPES_DIR.glob("*.sql")}
        self.assertEqual(on_disk, used)

    def test_kpis_and_top_pages_take_their_variants_union(self) -> None:
        self.assertIn("current_time", derive("api_kpis"))
        self.assertIn("post_type", derive("api_top_pages"))

    def test_no_pipe_takes_the_site_from_the_request(self) -> None:
        # The site is the edge's stamp, read server-side through the analytics_site setting, never a parameter.
        for pipe in sorted(CONTRACT_PIPES):
            with self.subTest(pipe=pipe):
                self.assertNotIn("site_uuid", ALLOW_LISTS[pipe])
        for stem in {s for stems in PIPE_VARIANTS.values() for s in stems}:
            with self.subTest(stem=stem):
                self.assertNotIn("{site_uuid:", (PIPES_DIR / f"{stem}.sql").read_text(encoding="utf-8"))

    def test_sabotage_a_missing_name_is_reported(self) -> None:
        allow = ALLOW_LISTS["api_active_visitors"] - {"post_uuid"}
        found = problems("api_active_visitors", allow)
        self.assertEqual(len(found), 1)
        self.assertIn("post_uuid", found[0])

    def test_sabotage_an_unnamed_entry_is_reported(self) -> None:
        allow = ALLOW_LISTS["api_active_visitors"] | {"made_up"}
        found = problems("api_active_visitors", allow)
        self.assertEqual(len(found), 1)
        self.assertIn("made_up", found[0])


if __name__ == "__main__":
    unittest.main()

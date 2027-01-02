"""The erasure job plans one DELETE per site table, and refuses any schema it cannot account for.

No ClickHouse server is needed: the executor is a fake that records statements.
"""

from __future__ import annotations

import unittest
from pathlib import Path

from erase_site import REGISTERED_SITE_TABLES, ErasureRefused, erase, plan_erasure
from store_check import PLACEHOLDER_PERIOD, render

HERE = Path(__file__).resolve().parent
SCHEMA = HERE / "schema"
ROGUE_TABLE = "analytics.rogue_site_table"
ROGUE_DDL = (
    "\nCREATE TABLE IF NOT EXISTS analytics.rogue_site_table\n"
    "(`site_uuid` LowCardinality(String), `payload` String)\n"
    "ENGINE = MergeTree ORDER BY site_uuid;"
)


def _sql() -> str:
    return render(SCHEMA, PLACEHOLDER_PERIOD, "{INGEST_PASSWORD}", "{QUERY_PASSWORD}")


class EraseSiteTests(unittest.TestCase):
    def test_real_schema_plans_one_delete_per_registered_table(self) -> None:
        statements = plan_erasure(_sql(), "site-a")
        self.assertEqual(
            statements,
            [
                "DELETE FROM analytics.analytics_events WHERE site_uuid = 'site-a'",
                "DELETE FROM analytics._mv_hits WHERE site_uuid = 'site-a'",
            ],
        )

    def test_every_statement_names_only_the_one_site(self) -> None:
        for statement in plan_erasure(_sql(), "site-a"):
            self.assertIn("WHERE site_uuid = 'site-a'", statement)
            self.assertNotIn("site-b", statement)

    def test_unregistered_site_table_is_refused_and_runs_nothing(self) -> None:
        sql = _sql() + ROGUE_DDL
        ran: list[str] = []
        with self.assertRaises(ErasureRefused) as raised:
            erase(sql, "site-a", ran.append)
        self.assertIn(ROGUE_TABLE, str(raised.exception))
        self.assertEqual(ran, [])

    def test_same_unregistered_table_is_planned_once_registered(self) -> None:
        sql = _sql() + ROGUE_DDL
        statements = plan_erasure(sql, "site-a", REGISTERED_SITE_TABLES | {ROGUE_TABLE})
        self.assertEqual(len(statements), 3)
        self.assertIn(f"DELETE FROM {ROGUE_TABLE} WHERE site_uuid = 'site-a'", statements)

    def test_every_other_spelling_of_a_site_table_is_refused_and_runs_nothing(self) -> None:
        # Each of these creates a table holding site_uuid that the reader cannot name. Skipping
        # any of them would leave that site's rows in it after an erasure reported success.
        spellings = {
            "create without IF NOT EXISTS": (
                "CREATE TABLE analytics.rogue_a (`site_uuid` String) ENGINE = MergeTree ORDER BY site_uuid;"
            ),
            "create or replace": (
                "CREATE OR REPLACE TABLE analytics.rogue_b (`site_uuid` String) "
                "ENGINE = MergeTree ORDER BY site_uuid;"
            ),
            "create on cluster": (
                "CREATE TABLE IF NOT EXISTS analytics.rogue_c ON CLUSTER c (`site_uuid` String) "
                "ENGINE = MergeTree ORDER BY site_uuid;"
            ),
            "materialised view with its own storage": (
                "CREATE MATERIALIZED VIEW IF NOT EXISTS analytics.rogue_d ENGINE = MergeTree ORDER BY site_uuid "
                "AS SELECT site_uuid FROM analytics.analytics_events;"
            ),
            "alter adds a site column": (
                "ALTER TABLE analytics.analytics_events ADD COLUMN `site_uuid` String;"
            ),
        }
        for name, ddl in spellings.items():
            with self.subTest(spelling=name):
                ran: list[str] = []
                with self.assertRaises(ErasureRefused):
                    erase(_sql() + "\n" + ddl, "site-a", ran.append)
                self.assertEqual(ran, [])

    def test_registered_table_missing_from_schema_is_refused(self) -> None:
        with self.assertRaises(ErasureRefused) as raised:
            plan_erasure(_sql(), "site-a", REGISTERED_SITE_TABLES | {ROGUE_TABLE})
        self.assertIn(ROGUE_TABLE, str(raised.exception))

    def test_schema_without_any_site_table_is_refused(self) -> None:
        with self.assertRaises(ErasureRefused):
            plan_erasure("CREATE TABLE IF NOT EXISTS analytics.x (`a` String) ENGINE = Memory;", "site-a")

    def test_hostile_site_ids_are_refused_before_any_statement(self) -> None:
        for site in ("", "x' OR '1'='1", "site-a; DROP TABLE analytics._mv_hits", "a" * 65, "site a"):
            with self.subTest(site=site):
                ran: list[str] = []
                with self.assertRaises(ErasureRefused):
                    erase(_sql(), site, ran.append)
                self.assertEqual(ran, [])

    def test_statements_run_in_plan_order(self) -> None:
        ran: list[str] = []
        statements = erase(_sql(), "site-a", ran.append)
        self.assertEqual(ran, statements)
        self.assertTrue(ran[0].startswith("DELETE FROM analytics.analytics_events"))


if __name__ == "__main__":
    unittest.main()

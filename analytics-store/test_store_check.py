"""The store's rules hold on the real schema, and each rule goes red when its control is removed."""

from __future__ import annotations

import unittest
from pathlib import Path

from store_check import PLACEHOLDER_PERIOD, check, read_period, render

HERE = Path(__file__).resolve().parent
SCHEMA = HERE / "schema"
ENV = HERE / "config" / "retention.env"


def _sql(period: str = PLACEHOLDER_PERIOD) -> str:
    return render(SCHEMA, period, "{INGEST_PASSWORD}", "{QUERY_PASSWORD}")


class StoreRulesTests(unittest.TestCase):
    def test_real_schema_holds_with_no_expiry_set(self) -> None:
        report = check(_sql(), PLACEHOLDER_PERIOD)
        self.assertEqual(report.violations, [])
        self.assertEqual(
            sorted(report.pending_expiry),
            ["analytics._mv_hits", "analytics.analytics_events"],
        )

    def test_placeholder_period_creates_no_expiry(self) -> None:
        self.assertNotIn("TTL", _sql(PLACEHOLDER_PERIOD))

    def test_numeric_period_renders_ttl_on_both_tables(self) -> None:
        sql = _sql("90")
        self.assertEqual(sql.count("TTL timestamp + INTERVAL 90 DAY DELETE"), 2)
        report = check(sql, "90")
        self.assertEqual(report.violations, [])
        self.assertEqual(report.pending_expiry, [])

    def test_retention_config_is_the_placeholder_until_owner_sets_it(self) -> None:
        self.assertEqual(read_period(ENV.read_text()), PLACEHOLDER_PERIOD)

    def test_row_policy_removed_is_red(self) -> None:
        sql = _sql().replace(
            "CREATE ROW POLICY IF NOT EXISTS site_isolation_events ON analytics.analytics_events "
            "USING site_uuid = getSetting('analytics_site') TO analytics_query;",
            "",
        )
        report = check(sql, PLACEHOLDER_PERIOD)
        self.assertTrue(
            any("analytics.analytics_events" in v and "row policy" in v for v in report.violations)
        )

    def test_ingest_granted_select_is_red(self) -> None:
        sql = _sql() + "\nGRANT SELECT ON analytics.analytics_events TO analytics_ingest;"
        report = check(sql, PLACEHOLDER_PERIOD)
        self.assertTrue(any("analytics_ingest holds SELECT" in v for v in report.violations))

    def test_query_granted_insert_is_red(self) -> None:
        sql = _sql() + "\nGRANT INSERT ON analytics._mv_hits TO analytics_query;"
        report = check(sql, PLACEHOLDER_PERIOD)
        self.assertTrue(any("analytics_query holds INSERT" in v for v in report.violations))

    def test_grant_all_is_red(self) -> None:
        sql = _sql() + "\nGRANT ALL ON analytics.* TO analytics_query;"
        report = check(sql, PLACEHOLDER_PERIOD)
        self.assertTrue(any("GRANT ALL" in v for v in report.violations))

    def test_literal_password_is_red(self) -> None:
        sql = _sql().replace("{INGEST_PASSWORD}", "a-real-looking-value")
        report = check(sql, PLACEHOLDER_PERIOD)
        self.assertTrue(any("literal password" in v for v in report.violations))

    def test_expiry_missing_on_one_table_is_red(self) -> None:
        sql = _sql("90").replace("TTL timestamp + INTERVAL 90 DAY DELETE", "", 1)
        report = check(sql, "90")
        self.assertEqual(len(report.violations), 1)
        self.assertIn("no expiry rule", report.violations[0])

    def test_view_writing_to_a_siteless_table_is_red(self) -> None:
        sql = _sql().replace("TO analytics._mv_hits\n", "TO analytics.other\n")
        report = check(sql, PLACEHOLDER_PERIOD)
        self.assertTrue(any("materialised view writes to" in v for v in report.violations))

    def test_view_without_definer_is_red(self) -> None:
        sql = _sql().replace("SQL SECURITY DEFINER AS", "AS")
        report = check(sql, PLACEHOLDER_PERIOD)
        self.assertTrue(any("SQL SECURITY DEFINER" in v for v in report.violations))

    def test_real_schema_gives_query_user_its_read_only_profile(self) -> None:
        report = check(_sql(), PLACEHOLDER_PERIOD)
        self.assertEqual(report.violations, [])

    def test_query_user_without_profile_is_red(self) -> None:
        sql = _sql()
        start = sql.index("CREATE SETTINGS PROFILE")
        end = sql.index("TO analytics_query;", start) + len("TO analytics_query;")
        report = check(sql[:start] + sql[end:], PLACEHOLDER_PERIOD)
        self.assertTrue(any("no settings profile" in v for v in report.violations))

    def test_profile_without_readonly_is_red(self) -> None:
        sql = _sql().replace("readonly = 1, ", "", 1)
        report = check(sql, PLACEHOLDER_PERIOD)
        self.assertTrue(any("readonly = 1" in v for v in report.violations))

    def test_profile_locking_site_setting_is_red(self) -> None:
        sql = _sql().replace("analytics_site CHANGEABLE_IN_READONLY", "analytics_site", 1)
        report = check(sql, PLACEHOLDER_PERIOD)
        self.assertTrue(any("analytics_site" in v for v in report.violations))

    def test_user_not_assigned_profile_is_red(self) -> None:
        sql = _sql().replace(
            "ALTER USER analytics_query SETTINGS PROFILE 'analytics_query_profile';", ""
        )
        report = check(sql, PLACEHOLDER_PERIOD)
        self.assertTrue(any("not assigned" in v for v in report.violations))

    def test_assignment_before_profile_is_red(self) -> None:
        sql = _sql()
        assign = "ALTER USER analytics_query SETTINGS PROFILE 'analytics_query_profile';"
        sql = assign + "\n" + sql.replace(assign, "")
        report = check(sql, PLACEHOLDER_PERIOD)
        self.assertTrue(any("before the profile is created" in v for v in report.violations))


    def test_commented_out_row_policy_is_red(self) -> None:
        # The policy is still in the text, but a SQL comment disables it: the store must not pass.
        events_policy = (
            "CREATE ROW POLICY IF NOT EXISTS site_isolation_events ON analytics.analytics_events "
            "USING site_uuid = getSetting('analytics_site') TO analytics_query;"
        )
        sql = _sql().replace(events_policy, "-- " + events_policy)
        report = check(sql, PLACEHOLDER_PERIOD)
        self.assertTrue(
            any("analytics.analytics_events" in v and "row policy" in v for v in report.violations)
        )

    def test_allow_all_row_policy_is_red(self) -> None:
        sql = _sql() + (
            "\nCREATE ROW POLICY IF NOT EXISTS allow_all ON analytics.analytics_events "
            "USING 1 TO analytics_query;"
        )
        report = check(sql, PLACEHOLDER_PERIOD)
        self.assertTrue(any("USING is not the site filter" in v for v in report.violations))

    def test_lowercase_row_policy_is_red(self) -> None:
        sql = _sql() + (
            "\ncreate row policy if not exists allow_all on analytics.analytics_events "
            "using 1 to analytics_query;"
        )
        report = check(sql, PLACEHOLDER_PERIOD)
        self.assertTrue(any("USING is not the site filter" in v for v in report.violations))

    def test_wildcard_grant_is_red(self) -> None:
        sql = _sql() + "\nGRANT SELECT ON *.* TO analytics_query;"
        report = check(sql, PLACEHOLDER_PERIOD)
        self.assertTrue(any("*.*" in v for v in report.violations))

    def test_comma_list_grant_beyond_the_store_is_red(self) -> None:
        sql = _sql() + "\nGRANT SELECT ON analytics.analytics_events, analytics.other TO analytics_query;"
        report = check(sql, PLACEHOLDER_PERIOD)
        self.assertTrue(any("analytics.other" in v for v in report.violations))

    def test_lowercase_grant_is_red(self) -> None:
        sql = _sql() + "\ngrant insert on analytics.analytics_events to analytics_query;"
        report = check(sql, PLACEHOLDER_PERIOD)
        self.assertTrue(any("analytics_query holds INSERT" in v for v in report.violations))


    def test_definer_granted_select_on_hits_is_red(self) -> None:
        sql = _sql() + "\nGRANT SELECT ON analytics._mv_hits TO analytics_definer;"
        report = check(sql, PLACEHOLDER_PERIOD)
        self.assertTrue(any("analytics_definer holds SELECT on analytics._mv_hits" in v for v in report.violations))

    def test_definer_granted_insert_on_events_is_red(self) -> None:
        sql = _sql() + "\nGRANT INSERT ON analytics.analytics_events TO analytics_definer;"
        report = check(sql, PLACEHOLDER_PERIOD)
        self.assertTrue(any("analytics_definer holds INSERT on analytics.analytics_events" in v for v in report.violations))

    def test_definer_granted_beyond_the_store_is_red(self) -> None:
        for target in ("*.*", "analytics.*", "system.users"):
            with self.subTest(target=target):
                sql = _sql() + f"\nGRANT SELECT ON {target} TO analytics_definer;"
                report = check(sql, PLACEHOLDER_PERIOD)
                self.assertTrue(any(target in v and "not a store table" in v for v in report.violations))

    def test_grant_to_an_unknown_user_is_red(self) -> None:
        sql = _sql() + "\nGRANT SELECT ON analytics._mv_hits TO analytics_definer2;"
        report = check(sql, PLACEHOLDER_PERIOD)
        self.assertTrue(any("analytics_definer2, which is not a store user" in v for v in report.violations))


if __name__ == "__main__":
    unittest.main()

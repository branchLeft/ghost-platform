"""The store's live rules, checked on a ClickHouse server: ingest insert, retry deduplication, site isolation.

Skipped unless ANALYTICS_CH_URL is set. Run it against a throwaway server only: setup drops and
recreates the analytics database and its two users.

    ANALYTICS_CH_URL=http://127.0.0.1:18123 ANALYTICS_CH_ADMIN_USER=admin \
    ANALYTICS_CH_ADMIN_PASSWORD=... python3 -m unittest test_store_live -v
"""

from __future__ import annotations

import base64
import os
import secrets
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from store_check import render, PLACEHOLDER_PERIOD

HERE = Path(__file__).resolve().parent
SCHEMA = HERE / "schema"
URL = os.environ.get("ANALYTICS_CH_URL", "")
ADMIN_USER = os.environ.get("ANALYTICS_CH_ADMIN_USER", "admin")
ADMIN_PASSWORD = os.environ.get("ANALYTICS_CH_ADMIN_PASSWORD", "")
INGEST = "analytics_ingest"
QUERY = "analytics_query"


class ChError(Exception):
    pass


def _ch(sql: str, user: str, password: str, params: dict[str, str] | None = None) -> str:
    query = dict(params or {})
    query["query"] = sql
    request = urllib.request.Request(
        URL.rstrip("/") + "/?" + urllib.parse.urlencode(query), data=b"", method="POST"
    )
    token = base64.b64encode(f"{user}:{password}".encode()).decode()
    request.add_header("Authorization", "Basic " + token)
    try:
        with urllib.request.urlopen(request) as reply:
            return reply.read().decode()
    except urllib.error.HTTPError as error:
        raise ChError(error.read().decode().strip()) from error


def _admin(sql: str, params: dict[str, str] | None = None) -> str:
    return _ch(sql, ADMIN_USER, ADMIN_PASSWORD, params)


def _count(table: str, site: str | None = None) -> int:
    where = f" WHERE site_uuid = '{site}'" if site else ""
    return int(_admin(f"SELECT count() FROM {table}{where} FORMAT TSV").strip())


def _event(site: str, session: str) -> str:
    return (
        "INSERT INTO analytics.analytics_events "
        "(timestamp, site_uuid, session_id, action, version, payload) VALUES "
        f"('2026-12-01 10:00:00', '{site}', '{session}', 'pageview', 'v1', '{{\"pathname\":\"/a\"}}')"
    )


@unittest.skipUnless(URL and ADMIN_PASSWORD, "set ANALYTICS_CH_URL and ANALYTICS_CH_ADMIN_PASSWORD")
class StoreLiveTests(unittest.TestCase):
    ingest_password = secrets.token_urlsafe(16)
    query_password = secrets.token_urlsafe(16)

    @classmethod
    def setUpClass(cls) -> None:
        # A dropped user leaves the row policies' TO list, and IF NOT EXISTS would not re-add it, so the
        # policies are dropped first: a re-run must not inherit a policy that names no user.
        _admin("DROP ROW POLICY IF EXISTS site_isolation_events ON analytics.analytics_events")
        _admin("DROP ROW POLICY IF EXISTS site_isolation_hits ON analytics._mv_hits")
        _admin("DROP DATABASE IF EXISTS analytics SYNC")
        for user in (INGEST, QUERY, "analytics_definer"):
            _admin(f"DROP USER IF EXISTS {user}")
        sql = render(SCHEMA, PLACEHOLDER_PERIOD, cls.ingest_password, cls.query_password)
        sql = "\n".join(line for line in sql.splitlines() if not line.lstrip().startswith("--"))
        for statement in sql.split(";"):
            if statement.strip():
                _admin(statement.strip())

    def setUp(self) -> None:
        _admin("TRUNCATE TABLE analytics.analytics_events")
        _admin("TRUNCATE TABLE analytics._mv_hits")

    def test_ingest_user_insert_succeeds(self) -> None:
        _ch(_event("site-a", "s1"), INGEST, self.ingest_password)
        self.assertEqual(_count("analytics.analytics_events"), 1)
        self.assertEqual(_count("analytics._mv_hits"), 1)

    def test_retried_insert_leaves_one_row_in_view(self) -> None:
        params = {"insert_deduplication_token": "retry-token-1"}
        _ch(_event("site-a", "s1"), INGEST, self.ingest_password, params)
        _ch(_event("site-a", "s1"), INGEST, self.ingest_password, params)
        self.assertEqual(_count("analytics.analytics_events"), 1)
        self.assertEqual(_count("analytics._mv_hits"), 1)

    def test_query_user_with_no_site_is_refused(self) -> None:
        _admin(_event("site-a", "s1"))
        with self.assertRaises(ChError):
            _ch("SELECT count() FROM analytics.analytics_events", QUERY, self.query_password)
        with self.assertRaises(ChError):
            _ch("SELECT count() FROM analytics._mv_hits", QUERY, self.query_password)

    def test_query_user_sees_only_the_named_site(self) -> None:
        _admin(_event("site-a", "s1"))
        _admin(_event("site-a", "s2"))
        _admin(_event("site-b", "s3"))
        for table in ("analytics.analytics_events", "analytics._mv_hits"):
            with self.subTest(table=table):
                seen_b = _ch(
                    f"SELECT count() FROM {table} FORMAT TSV",
                    QUERY,
                    self.query_password,
                    {"analytics_site": "site-b"},
                )
                self.assertEqual(seen_b.strip(), "1")
                seen_a_as_b = _ch(
                    f"SELECT count() FROM {table} WHERE site_uuid = 'site-a' FORMAT TSV",
                    QUERY,
                    self.query_password,
                    {"analytics_site": "site-b"},
                )
                self.assertEqual(seen_a_as_b.strip(), "0")

    def test_query_user_cannot_write(self) -> None:
        with self.assertRaises(ChError):
            _ch(_event("site-a", "s9"), QUERY, self.query_password)


if __name__ == "__main__":
    unittest.main()

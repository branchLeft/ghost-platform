"""Erases one site's rows from every analytics-store table that holds a site column.

The tables come from the rendered schema, not from a list kept here. Every table with a
site column must be on REGISTERED_SITE_TABLES, and every registered table must exist in the
schema; otherwise the erasure is refused before any statement is built or run.

Usage: python3 erase_site.py <site_uuid> [--execute]
Without --execute the statements are printed and nothing is run. With it they run in order
against the server named by ANALYTICS_CH_URL, as ANALYTICS_CH_ADMIN_USER with
ANALYTICS_CH_ADMIN_PASSWORD. Exit status 0 when the plan is made (and run, if asked), 1 when refused.
"""

from __future__ import annotations

import base64
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from pathlib import Path

from store_check import UnreadableSchema, read_period, render, site_tables

HERE = Path(__file__).resolve().parent
REGISTERED_SITE_TABLES: frozenset[str] = frozenset({"analytics.analytics_events", "analytics._mv_hits"})
# A site id is a UUID or a slug of letters, digits and hyphens. Anything else is refused before it
# is written into a statement.
SITE_ID = re.compile(r"[A-Za-z0-9-]{1,64}")


class ErasureRefused(Exception):
    """The erasure cannot be planned safely; nothing has been run."""


def checked_site_id(site: str) -> str:
    if not SITE_ID.fullmatch(site):
        raise ErasureRefused(f"site id is not letters, digits or hyphens: {site!r}")
    return site


def plan_erasure(
    raw_sql: str,
    site: str,
    registered: frozenset[str] = REGISTERED_SITE_TABLES,
) -> list[str]:
    """One lightweight DELETE per site table, in schema order. Raises ErasureRefused on any mismatch."""
    site = checked_site_id(site)
    try:
        tables = site_tables(raw_sql)
    except UnreadableSchema as error:
        raise ErasureRefused(str(error)) from error
    if not tables:
        raise ErasureRefused("no table in the schema holds site_uuid; nothing to erase")
    unregistered = [table for table in tables if table not in registered]
    if unregistered:
        raise ErasureRefused(f"tables hold site_uuid but are not registered for erasure: {', '.join(unregistered)}")
    missing = sorted(table for table in registered if table not in tables)
    if missing:
        raise ErasureRefused(f"registered for erasure but not in the schema: {', '.join(missing)}")
    return [f"DELETE FROM {table} WHERE site_uuid = '{site}'" for table in tables]


def erase(
    raw_sql: str,
    site: str,
    execute: Callable[[str], None],
    registered: frozenset[str] = REGISTERED_SITE_TABLES,
) -> list[str]:
    """Plans the whole erasure first, then runs each statement in order. Refusal runs nothing."""
    statements = plan_erasure(raw_sql, site, registered)
    for statement in statements:
        execute(statement)
    return statements


def clickhouse_execute(statement: str) -> None:
    """Runs one statement on the server named by ANALYTICS_CH_URL, as the admin user."""
    url = os.environ["ANALYTICS_CH_URL"]
    user = os.environ["ANALYTICS_CH_ADMIN_USER"]
    password = os.environ["ANALYTICS_CH_ADMIN_PASSWORD"]
    request = urllib.request.Request(
        url.rstrip("/") + "/?" + urllib.parse.urlencode({"query": statement}), data=b"", method="POST"
    )
    token = base64.b64encode(f"{user}:{password}".encode()).decode()
    request.add_header("Authorization", "Basic " + token)
    try:
        with urllib.request.urlopen(request):
            pass
    except urllib.error.HTTPError as error:
        raise ErasureRefused(f"server refused a statement: {error.read().decode().strip()}") from error


def main(argv: list[str]) -> int:
    args = [arg for arg in argv[1:] if arg != "--execute"]
    if len(args) != 1:
        print("usage: erase_site.py <site_uuid> [--execute]", file=sys.stderr)
        return 1
    execute_flag = "--execute" in argv[1:]
    period = read_period((HERE / "config" / "retention.env").read_text())
    sql = render(HERE / "schema", period, "{INGEST_PASSWORD}", "{QUERY_PASSWORD}")
    try:
        if execute_flag:
            statements = erase(sql, args[0], clickhouse_execute)
        else:
            statements = plan_erasure(sql, args[0])
    except ErasureRefused as refusal:
        print(f"REFUSED: {refusal}")
        return 1
    for statement in statements:
        print(statement + ";")
    print("erasure run" if execute_flag else "dry run: nothing executed, pass --execute to run")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

"""Renders the analytics store schema and checks its access and retention rules.

Static checks only: this reads the SQL text and never connects to a database. The live
behaviour (row policy, retry deduplication) needs a ClickHouse server and is checked there.

Usage: python3 store_check.py [schema_dir] [retention_env]
Exit status 0 when every rule holds, 1 when one does not.
"""

from __future__ import annotations

import re
import sys
from dataclasses import dataclass, field
from pathlib import Path

PLACEHOLDER_PERIOD = "OWNER_RETENTION_PERIOD"
INGEST_USER = "analytics_ingest"
QUERY_USER = "analytics_query"
SITE_SETTING = "analytics_site"
PASSWORD_TOKENS = ("{INGEST_PASSWORD}", "{QUERY_PASSWORD}")

_CREATE_TABLE = re.compile(r"CREATE TABLE IF NOT EXISTS (\S+)\s*\(")
_GRANT = re.compile(r"GRANT\s+(\w+)\s+ON\s+(\S+)\s+TO\s+(\w+)\s*;")
_ROW_POLICY = re.compile(
    r"CREATE ROW POLICY IF NOT EXISTS \S+ ON (\S+) USING (.+?) TO (\w+)\s*;"
)
_PASSWORD = re.compile(r"IDENTIFIED BY '([^']*)'")
_MV = re.compile(
    r"CREATE MATERIALIZED VIEW IF NOT EXISTS \S+ TO (\S+)\s+DEFINER = (\S+) SQL SECURITY DEFINER AS"
)
_MV_SOURCE = re.compile(r"FROM (\S+)\s*;")


@dataclass
class Report:
    violations: list[str] = field(default_factory=list)
    pending_expiry: list[str] = field(default_factory=list)


def read_period(env_text: str) -> str:
    """The period in days, or the placeholder when the owner has not set it."""
    for line in env_text.splitlines():
        if line.startswith("RETENTION_PERIOD="):
            value = line.split("=", 1)[1].strip()
            if value == PLACEHOLDER_PERIOD or re.fullmatch(r"\d+", value):
                return value
            raise ValueError(f"RETENTION_PERIOD is neither a day count nor the placeholder: {value!r}")
    raise ValueError("RETENTION_PERIOD is missing from the retention config")


def expiry_clause(period: str) -> str:
    if period == PLACEHOLDER_PERIOD:
        return ""
    return f"TTL timestamp + INTERVAL {int(period)} DAY DELETE"


def render(schema_dir: Path, period: str, ingest_password: str, query_password: str) -> str:
    """Joins the schema files in name order, with the expiry and passwords filled in."""
    parts = [path.read_text() for path in sorted(schema_dir.glob("*.sql"))]
    text = "\n".join(parts)
    text = text.replace("{EXPIRY}", expiry_clause(period))
    text = text.replace("{INGEST_PASSWORD}", ingest_password)
    text = text.replace("{QUERY_PASSWORD}", query_password)
    return text


def _statements(sql: str) -> list[str]:
    return [chunk for chunk in sql.split(";") if chunk.strip()]


def _tables(sql: str) -> dict[str, str]:
    """Every created table, mapped to its whole CREATE statement."""
    tables: dict[str, str] = {}
    for statement in _statements(sql):
        match = _CREATE_TABLE.search(statement)
        if match:
            tables[match.group(1)] = statement
    return tables


def check(sql: str, period: str) -> Report:
    report = Report()
    tables = {
        name: statement
        for name, statement in _tables(sql).items()
        if "site_uuid" in statement
    }
    if not tables:
        report.violations.append("no table holds site_uuid; the store has nothing to isolate")

    policies = {
        (m.group(1), m.group(2).strip(), m.group(3)) for m in _ROW_POLICY.finditer(sql)
    }
    expected_filter = f"site_uuid = getSetting('{SITE_SETTING}')"
    for table in tables:
        if (table, expected_filter, QUERY_USER) not in policies:
            report.violations.append(f"{table}: no row policy filtering {QUERY_USER} to the per-query site")

        if period == PLACEHOLDER_PERIOD:
            report.pending_expiry.append(table)
        elif "TTL timestamp + INTERVAL" not in tables[table]:
            report.violations.append(f"{table}: no expiry rule for period {period} days")

    for privilege, _target, user in _GRANT.findall(sql):
        if user == INGEST_USER and privilege != "INSERT":
            report.violations.append(f"{INGEST_USER} holds {privilege}; it may only INSERT")
        if user == QUERY_USER and privilege != "SELECT":
            report.violations.append(f"{QUERY_USER} holds {privilege}; it may only SELECT")
    if re.search(r"GRANT\s+ALL\b", sql):
        report.violations.append("a GRANT ALL is present")

    for password in _PASSWORD.findall(sql):
        if password not in PASSWORD_TOKENS:
            report.violations.append("a literal password is written into the schema")

    if "CREATE MATERIALIZED VIEW" in sql and not _MV.search(sql):
        report.violations.append("the materialised view does not run as a definer (SQL SECURITY DEFINER)")
    for target, _definer in _MV.findall(sql):
        if target not in tables:
            report.violations.append(f"materialised view writes to {target}, which holds no site")
    if "FROM analytics.analytics_events" not in sql:
        report.violations.append("the materialised view does not read the raw events table")
    return report


def main(argv: list[str]) -> int:
    here = Path(__file__).resolve().parent
    schema_dir = Path(argv[1]) if len(argv) > 1 else here / "schema"
    env_path = Path(argv[2]) if len(argv) > 2 else here / "config" / "retention.env"
    period = read_period(env_path.read_text())
    sql = render(schema_dir, period, "{INGEST_PASSWORD}", "{QUERY_PASSWORD}")
    report = check(sql, period)
    for item in report.pending_expiry:
        print(f"pending expiry (owner period not set): {item}")
    for item in report.violations:
        print(f"VIOLATION: {item}")
    if report.violations:
        return 1
    print("store rules hold")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

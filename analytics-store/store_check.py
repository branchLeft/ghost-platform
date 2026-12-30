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

EVENTS_TABLE = "analytics.analytics_events"
MV_TABLE = "analytics._mv_hits"
STORE_TABLES = frozenset({EVENTS_TABLE, MV_TABLE})
DEFINER_USER = "analytics_definer"
# The privilege each store user may hold on each store table; anything else is a violation.
ALLOWED_GRANTS = {
    INGEST_USER: {EVENTS_TABLE: "INSERT", MV_TABLE: "INSERT"},
    QUERY_USER: {EVENTS_TABLE: "SELECT", MV_TABLE: "SELECT"},
    DEFINER_USER: {EVENTS_TABLE: "SELECT", MV_TABLE: "INSERT"},
}

# String literals are matched so that a comment marker inside one is kept; comments are blanked.
_COMMENT_OR_STRING = re.compile(
    r"'(?:[^'\\]|\\.|'')*'|--[^\n]*|/\*.*?\*/",
    re.DOTALL,
)
_CREATE_TABLE = re.compile(r"CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+(\S+)\s*\(", re.IGNORECASE)
_GRANT_WORD = re.compile(r"\bGRANT\b", re.IGNORECASE)
_GRANT_ALL = re.compile(r"\bGRANT\s+ALL\b", re.IGNORECASE)
_GRANT = re.compile(r"GRANT\s+(\w+)\s+ON\s+(.+?)\s+TO\s+(\w+)", re.IGNORECASE | re.DOTALL)
_ROW_POLICY_WORDS = re.compile(r"\bROW\s+POLICY\b", re.IGNORECASE)
_ROW_POLICY = re.compile(
    r"CREATE\s+ROW\s+POLICY\s+(?:IF\s+NOT\s+EXISTS\s+)?\S+\s+ON\s+(\S+)\s+USING\s+(.+?)\s+TO\s+(\w+)",
    re.IGNORECASE | re.DOTALL,
)
_PASSWORD = re.compile(r"IDENTIFIED\s+BY\s+'([^']*)'", re.IGNORECASE)
_MV_TARGET = re.compile(
    r"CREATE\s+MATERIALIZED\s+VIEW\s+IF\s+NOT\s+EXISTS\s+\S+\s+TO\s+(\S+)\s+"
    r"(?:DEFINER\s*=\s*\S+\s+SQL\s+SECURITY\s+DEFINER\s+)?AS",
    re.IGNORECASE,
)
_STORAGE_CREATE = re.compile(
    r"\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMPORARY\s+)?(?:TABLE|MATERIALIZED\s+VIEW|VIEW|DICTIONARY)\b",
    re.IGNORECASE,
)
_ALTER_TABLE = re.compile(r"\bALTER\s+TABLE\b", re.IGNORECASE)
_MV_WORDS = re.compile(r"\bCREATE\s+MATERIALIZED\s+VIEW\b", re.IGNORECASE)
_MV_DEFINER = re.compile(r"DEFINER\s*=\s*\S+\s+SQL\s+SECURITY\s+DEFINER\s+AS", re.IGNORECASE)
_TTL = re.compile(r"TTL\s+timestamp\s*\+\s*INTERVAL", re.IGNORECASE)
_PROFILE = re.compile(r"CREATE SETTINGS PROFILE IF NOT EXISTS (\S+)\s+SETTINGS (.+?)\s+TO (\w+)\s*;", re.S)
_PROFILE_ASSIGN = re.compile(r"ALTER USER (\w+) SETTINGS PROFILE '([^']+)'")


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


def strip_comments(sql: str) -> str:
    """The SQL with every line and block comment blanked. String literals are left whole."""

    def _blank(match: re.Match[str]) -> str:
        text = match.group(0)
        return " " if text.startswith(("--", "/*")) else text

    return _COMMENT_OR_STRING.sub(_blank, sql)


def _statements(sql: str) -> list[str]:
    return [chunk.strip() for chunk in sql.split(";") if chunk.strip()]


class UnreadableSchema(ValueError):
    """A statement creates storage or alters a table in a form this reader cannot name. Never skipped."""


def _unreadable(message: str, problems: list[str] | None) -> None:
    if problems is None:
        raise UnreadableSchema(message)
    problems.append(message)


def _tables(sql: str, problems: list[str] | None = None) -> dict[str, str]:
    """Every created table, mapped to its whole CREATE statement.

    Fails loudly on any statement that creates storage in a form the reader does not name
    (CREATE OR REPLACE, ON CLUSTER, a view without TO, and so on), and on any ALTER TABLE that
    adds or changes a site column: skipping such a table would leave its rows unerased. With
    `problems` given, each such statement is appended there instead of raised.
    """
    tables: dict[str, str] = {}
    for statement in _statements(sql):
        match = _CREATE_TABLE.search(statement)
        if match:
            tables[match.group(1)] = statement
        elif _STORAGE_CREATE.search(statement):
            if _MV_TARGET.match(statement) is None:
                _unreadable(f"cannot name the table this statement creates: {statement[:120]!r}", problems)
        elif _ALTER_TABLE.search(statement) and "site_uuid" in statement:
            _unreadable(f"an ALTER changes a site column, which cannot be read: {statement[:120]!r}", problems)
    return tables


def site_tables(raw_sql: str) -> list[str]:
    """Every table in the rendered schema that holds a site column, in schema order."""
    sql = strip_comments(raw_sql)
    return [name for name, statement in _tables(sql).items() if "site_uuid" in statement]


def check(raw_sql: str, period: str) -> Report:
    """Checks the schema fail-closed: comments are blanked first, and anything the regexes do not read is a violation."""
    report = Report()
    sql = strip_comments(raw_sql)
    statements = _statements(sql)
    all_tables = _tables(sql, report.violations)
    tables = {name: statement for name, statement in all_tables.items() if "site_uuid" in statement}
    if not tables:
        report.violations.append("no table holds site_uuid; the store has nothing to isolate")

    expected_filter = f"site_uuid = getSetting('{SITE_SETTING}')"
    filtered: set[str] = set()
    for statement in statements:
        if not _ROW_POLICY_WORDS.search(statement):
            continue
        match = _ROW_POLICY.fullmatch(statement)
        if match is None:
            report.violations.append("a row policy is not in the form the check reads")
            continue
        table, using, user = match.groups()
        if table not in tables:
            report.violations.append(f"row policy on {table}, which holds no site")
        elif " ".join(using.split()) != expected_filter:
            report.violations.append(f"{table}: row policy USING is not the site filter")
        elif user != QUERY_USER:
            report.violations.append(f"{table}: row policy applies to {user}; only {QUERY_USER} may have one")
        else:
            filtered.add(table)

    for table in tables:
        if table not in filtered:
            report.violations.append(f"{table}: no row policy filtering {QUERY_USER} to the per-query site")

        if period == PLACEHOLDER_PERIOD:
            report.pending_expiry.append(table)
        elif not _TTL.search(tables[table]):
            report.violations.append(f"{table}: no expiry rule for period {period} days")

    profiles = [m for m in _PROFILE.finditer(sql) if m.group(3) == QUERY_USER]
    if not profiles:
        report.violations.append(f"{QUERY_USER} has no settings profile")
    else:
        profile = profiles[0]
        name, body = profile.group(1), profile.group(2)
        if not re.search(r"\breadonly = 1\b", body):
            report.violations.append(f"{QUERY_USER}'s settings profile does not set readonly = 1")
        if not re.search(r"\buse_query_cache = 0 READONLY\b", body):
            report.violations.append(f"{QUERY_USER}'s settings profile does not pin the query cache off")
        if not re.search(rf"\b{SITE_SETTING} CHANGEABLE_IN_READONLY\b", body):
            report.violations.append(f"{QUERY_USER}'s settings profile does not leave {SITE_SETTING} changeable")
        assigned = [
            m for m in _PROFILE_ASSIGN.finditer(sql) if m.group(1) == QUERY_USER and m.group(2) == name
        ]
        if not assigned:
            report.violations.append(f"{QUERY_USER} is not assigned its settings profile {name}")
        elif assigned[0].start() < profile.start():
            report.violations.append(f"{QUERY_USER} is assigned {name} before the profile is created")

    for statement in statements:
        if not _GRANT_WORD.search(statement):
            continue
        match = _GRANT.fullmatch(statement)
        if match is None:
            report.violations.append("a grant is not in the form the check reads")
            continue
        privilege, target_list, user = match.groups()
        privilege = privilege.upper()
        if user not in ALLOWED_GRANTS:
            report.violations.append(f"a grant is made to {user}, which is not a store user")
            continue
        for target in (part.strip() for part in target_list.split(",")):
            if target not in STORE_TABLES:
                report.violations.append(f"{user} is granted {privilege} on {target}, which is not a store table")
            elif privilege != ALLOWED_GRANTS[user].get(target):
                report.violations.append(
                    f"{user} holds {privilege} on {target}; it may only {ALLOWED_GRANTS[user].get(target)}"
                )
    if _GRANT_ALL.search(sql):
        report.violations.append("a GRANT ALL is present")

    for password in _PASSWORD.findall(sql):
        if password not in PASSWORD_TOKENS:
            report.violations.append("a literal password is written into the schema")

    if _MV_WORDS.search(sql) and not _MV_DEFINER.search(sql):
        report.violations.append("the materialised view does not run as a definer (SQL SECURITY DEFINER)")
    for target in _MV_TARGET.findall(sql):
        if target not in tables:
            report.violations.append(f"materialised view writes to {target}, which holds no site")
    if f"FROM {EVENTS_TABLE}" not in sql:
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

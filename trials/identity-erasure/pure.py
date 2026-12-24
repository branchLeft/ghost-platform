"""Pure helpers for the identity erasure trial: no network, no subprocess.

Everything here is tested by test_pure.py, which runs on this Mac; the trial
itself (trial.py) runs only in GitHub's CI.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Sequence
from typing import NamedTuple

# Event payload keys that carry personal data or a credential, taken from
# internal/repository/user/human.go (lines 34-58 and 144-164 at v4.19.4).
PERSONAL_KEYS: frozenset[str] = frozenset(
    {
        "userName",
        "firstName",
        "lastName",
        "nickName",
        "displayName",
        "email",
        "phone",
        "country",
        "locality",
        "postalCode",
        "region",
        "streetAddress",
        "loginName",
        "encodedHash",
        "secret",
    }
)

MARKER = "erased"

# Type names whose values are searched as text (cast with ::text).
TEXT_NAMES: frozenset[str] = frozenset(
    {"text", "varchar", "bpchar", "name", "json", "jsonb"}
)
# The kinds search_sql knows how to search.
SEARCHED_KINDS: frozenset[str] = frozenset({"text", "bytea"})


class Column(NamedTuple):
    schema: str
    table: str
    column: str
    data_type: str


class RoleConfig(NamedTuple):
    text: str
    roles_before: int
    roles_after: int


def classify_column(
    typname: str,
    typtype: str,
    typcategory: str,
    base_name: str,
    base_typtype: str,
    elem_name: str,
) -> str | None:
    """'text' or 'bytea' when a column can hold text the search must see,
    None when it cannot. A domain is judged by its base type, an array by its
    element type, and an enum (typtype 'e') or hstore counts as text."""
    if typcategory == "A":
        return "text" if elem_name in TEXT_NAMES else None
    if typtype == "d":
        name, kind_type = base_name, base_typtype
    else:
        name, kind_type = typname, typtype
    if name == "bytea":
        return "bytea"
    if name in TEXT_NAMES or name == "hstore" or kind_type == "e":
        return "text"
    return None


def result_line(question: str, finding: str) -> str:
    """One answer line, in the form the job's summary and log both carry."""
    return f"RESULT {question}: {finding}"


def quote_ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def quote_literal(text: str) -> str:
    return "'" + text.replace("'", "''") + "'"


def sql_text(value: str) -> str:
    """A SQL expression that yields `value` as text, whatever it contains.

    The value travels as hex, so no quoting of the value itself is needed and
    nothing in it can end the statement.
    """
    return f"convert_from(decode('{value.encode('utf-8').hex()}', 'hex'), 'UTF8')"


def search_sql(columns: Sequence[Column], needle_sql: str) -> str | None:
    """One statement that counts, per column, the rows whose value contains
    the needle. Only columns with at least one hit come back (HAVING count > 0)."""
    parts: list[str] = []
    for col in columns:
        if col.data_type not in SEARCHED_KINDS:
            continue
        target = f"{quote_ident(col.schema)}.{quote_ident(col.table)}"
        column = quote_ident(col.column)
        if col.data_type == "bytea":
            condition = f"position(convert_to({needle_sql}, 'UTF8') in {column}) > 0"
        else:
            condition = f"strpos({column}::text, {needle_sql}) > 0"
        parts.append(
            f"SELECT {quote_literal(f'{col.schema}.{col.table}')} AS tbl, "
            f"{quote_literal(col.column)} AS col, count(*) AS n "
            f"FROM {target} WHERE {condition} HAVING count(*) > 0"
        )
    if not parts:
        return None
    return " UNION ALL ".join(parts) + ";"


class Hit(NamedTuple):
    table: str
    column: str
    rows: int


def parse_hits(psql_output: str) -> list[Hit]:
    """Parses `psql -At -F '|'` output of search_sql into hits."""
    hits: list[Hit] = []
    for line in psql_output.splitlines():
        if not line.strip():
            continue
        table, column, count = line.split("|")
        hits.append(Hit(table, column, int(count)))
    return hits


def blank_payload(
    value: object, keys: frozenset[str] = PERSONAL_KEYS, marker: str = MARKER
) -> object:
    """Returns a copy of a JSON value with every string under a personal key
    replaced by `marker`. The shape is kept: same keys, same nesting, same
    non-string values. A personal key whose value is an object or a list has
    every string inside it replaced."""
    if isinstance(value, dict):
        out: dict[str, object] = {}
        for key, inner in value.items():
            if key in keys:
                out[key] = _blank_all_strings(inner, marker)
            else:
                out[key] = blank_payload(inner, keys, marker)
        return out
    if isinstance(value, list):
        return [blank_payload(item, keys, marker) for item in value]
    return value


def _blank_all_strings(value: object, marker: str) -> object:
    if isinstance(value, str):
        return marker
    if isinstance(value, dict):
        return {key: _blank_all_strings(inner, marker) for key, inner in value.items()}
    if isinstance(value, list):
        return [_blank_all_strings(item, marker) for item in value]
    return value


def count_roles(text: str) -> int:
    return sum(1 for line in text.splitlines() if line.lstrip().startswith("- Role:"))


def _index_of(lines: Sequence[str], wanted: str, start: int = 0) -> int:
    for index in range(start, len(lines)):
        if lines[index] == wanted:
            return index
    raise ValueError(f"no line {wanted!r} in the defaults file")


def build_role_config(
    defaults: str, role: str, permissions: Sequence[str]
) -> RoleConfig:
    """Builds a config file that replaces InternalAuthZ.RolePermissionMappings
    with the whole default list plus one role.

    A text cut, not a YAML parser: the list is taken line by line from the
    `  RolePermissionMappings:` under `InternalAuthZ:` up to the next top-level
    key. Every entry line must be indented, and no comment may sit inside the
    list, or the cut refuses rather than guess.
    """
    lines = defaults.splitlines()
    start = _index_of(lines, "InternalAuthZ:")
    mappings = _index_of(lines, "  RolePermissionMappings:", start + 1)
    end = mappings + 1
    while end < len(lines):
        line = lines[end]
        if line and not line[0].isspace() and not line.startswith("#"):
            break
        end += 1
    entries = [line for line in lines[mappings + 1 : end] if line.strip()]
    if any(line.lstrip().startswith("#") for line in entries):
        raise ValueError("a comment sits inside the RolePermissionMappings list")
    if any(not line.startswith(" ") for line in entries):
        raise ValueError("an entry of the RolePermissionMappings list is not indented")
    if f'"{role}"' in "\n".join(entries):
        raise ValueError(f"{role} is already in the default list")
    roles_before = count_roles("\n".join(entries))
    if roles_before == 0:
        raise ValueError("no roles found in the RolePermissionMappings list")
    added = [
        f'    - Role: "{role}"',
        "      Permissions:",
        *[f'        - "{permission}"' for permission in permissions],
    ]
    text = (
        "\n".join(["InternalAuthZ:", "  RolePermissionMappings:", *entries, *added])
        + "\n"
    )
    roles_after = count_roles(text)
    if roles_after != roles_before + 1:
        raise ValueError("the role count did not grow by one")
    return RoleConfig(text=text, roles_before=roles_before, roles_after=roles_after)


_ERROR_LEVEL = re.compile(
    r"""\blevel"?\s*[=:]\s*"?(error|fatal|panic)\b""", re.IGNORECASE
)
_LOG_FIELD = re.compile(
    r"""(?:^|[\s,{])"?(msg|message|error|err\.message)"?\s*[=:]\s*("(?:[^"\\]|\\.)*"|\S+)"""
)


def is_error_line(line: str) -> bool:
    """True for a log line at level error or worse, in either of the service's
    two log forms and whatever the case (`level=ERROR`, `level=error`)."""
    return _ERROR_LEVEL.search(line) is not None


def log_message(line: str) -> str:
    """The message and error of a log line, without its time and request ids,
    so the same error twice reads the same. The whole line when it has neither."""
    found = [value.strip('"') for _, value in _LOG_FIELD.findall(line)]
    return ": ".join(dict.fromkeys(found)) or line


def redact(text: str, secrets_to_hide: Iterable[str]) -> str:
    """Replaces each secret value in a log line before it is printed."""
    out = text
    for secret in secrets_to_hide:
        if secret:
            out = out.replace(secret, "<redacted>")
    return out

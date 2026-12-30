"""Turns the owner's safety-report rows into one recorded-report series per site and item.

Each series is `safety_report_recorded_timestamp_seconds{tenant, item}`, valued at the
newest report's report_made_at (the time the report was made, not the time the row was
written) in epoch seconds. A report made before an item was sealed therefore stays below
the seal. Only the newest report for each site and item counts, by its report time.
The outcome is not a label. Written as a Prometheus textfile.
Reading the rows out of the database is not here: it arrives as JSON on standard input.
"""

from __future__ import annotations

import dataclasses
import datetime
import json
import os
import pathlib
import sys
import tempfile
from typing import Any, Iterable, Sequence

METRIC = 'safety_report_recorded_timestamp_seconds'
OUTCOMES = ('reported', 'test')


@dataclasses.dataclass(frozen=True)
class Row:
    tenant: str
    item: int
    outcome: str
    report_made_at: datetime.datetime
    recorded_at: datetime.datetime


def parse_time(text: str) -> datetime.datetime:
    """An ISO 8601 time that names its zone. A time with no zone is refused."""
    value = datetime.datetime.fromisoformat(text)
    if value.tzinfo is None:
        raise ValueError('a time must name its zone')
    return value


def row_from_json(obj: dict[str, Any]) -> Row:
    outcome = obj['outcome']
    if outcome not in OUTCOMES:
        raise ValueError('an outcome is not reported or test')
    item = obj['item']
    if not isinstance(item, int) or isinstance(item, bool) or item <= 0:
        raise ValueError('an item is a positive whole number')
    return Row(
        tenant=str(obj['tenant']),
        item=item,
        outcome=outcome,
        report_made_at=parse_time(str(obj['report_made_at'])),
        recorded_at=parse_time(str(obj['recorded_at'])),
    )


def newest_per_site_and_item(rows: Iterable[Row]) -> list[Row]:
    """The row with the latest report time for each (tenant, item). Ties break on recorded time, then outcome, so order does not matter."""
    newest: dict[tuple[str, int], Row] = {}
    for r in rows:
        key = (r.tenant, r.item)
        current = newest.get(key)
        if current is None or (r.report_made_at, r.recorded_at, r.outcome) > (
            current.report_made_at,
            current.recorded_at,
            current.outcome,
        ):
            newest[key] = r
    return sorted(newest.values(), key=lambda r: (r.tenant, r.item))


def escape_label(value: str) -> str:
    return value.replace('\\', '\\\\').replace('"', '\\"').replace('\n', '\\n')


def render(rows: Sequence[Row]) -> str:
    lines = [f'# TYPE {METRIC} gauge']
    for r in newest_per_site_and_item(rows):
        epoch = int(r.report_made_at.timestamp())
        lines.append(f'{METRIC}{{tenant="{escape_label(r.tenant)}",item="{r.item}"}} {epoch}')
    return '\n'.join(lines) + '\n'


def write_textfile(path: pathlib.Path, text: str) -> None:
    """Writes the file whole or not at all: a temporary file in the same directory, then rename."""
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix='.safety_report.', suffix='.tmp')
    try:
        with os.fdopen(fd, 'w') as handle:
            handle.write(text)
        os.chmod(tmp_name, 0o644)
        os.replace(tmp_name, path)
    except BaseException:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise


def main(argv: Sequence[str]) -> int:
    if len(argv) != 2:
        sys.stderr.write('usage: branchleft_safety_metrics.py <textfile-path>  (rows as JSON on stdin)\n')
        return 2
    rows = [row_from_json(obj) for obj in json.load(sys.stdin)]
    write_textfile(pathlib.Path(argv[1]), render(rows))
    return 0


if __name__ == '__main__':
    raise SystemExit(main(sys.argv))

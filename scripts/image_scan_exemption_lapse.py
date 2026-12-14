#!/usr/bin/env python3
"""Judge how close each image-scan exemption is to lapsing.

Reads .image-scan-exemptions.json and reports every entry whose `expires` date is
inside the mode's window (WARNING: seven days for the schedule, six for the gate),
every entry already past its date (EXPIRED),
and any file that cannot be read as exemptions (UNREADABLE).

The shared scan refuses the whole file once one entry is past its date, so a lapse
stops every image build. A lapse is therefore reported a week early, and the same
check runs on any pull request that touches the file.

Exit status: 0 when every entry is outside the mode's window, 1 when any entry is
WARNING or EXPIRED, 2 when the file is UNREADABLE.

Run: python3 scripts/image_scan_exemption_lapse.py [--file PATH] [--today YYYY-MM-DD] [--mode schedule|gate]
"""

from __future__ import annotations

import argparse
import datetime
import json
import re
import sys
from dataclasses import dataclass
from pathlib import Path

# The scheduled run warns at seven days or fewer; the pull-request gate fails at
# six days or fewer, so a renewal already short of the owner's week cannot merge.
SCHEDULE_WARN_DAYS = 7
GATE_WARN_DAYS = 6
MODES = {"schedule": SCHEDULE_WARN_DAYS, "gate": GATE_WARN_DAYS}
DEFAULT_FILE = Path(".image-scan-exemptions.json")
DATE_PATTERN = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$")
REQUIRED_TEXT_KEYS = ("vulnerability", "package", "image")

OK = "OK"
WARNING = "WARNING"
EXPIRED = "EXPIRED"

EXIT_QUIET = 0
EXIT_DUE = 1
EXIT_UNREADABLE = 2


class UnreadableError(Exception):
    """The exemptions file cannot be read as a list of exemptions."""


@dataclass(frozen=True)
class Exemption:
    vulnerability: str
    package: str
    image: str
    expires: datetime.date


@dataclass(frozen=True)
class Finding:
    status: str
    exemption: Exemption
    days_left: int


def parse_date(raw: object, where: str) -> datetime.date:
    if not isinstance(raw, str) or not DATE_PATTERN.match(raw):
        raise UnreadableError(f"{where}: expires is not a YYYY-MM-DD date: {raw!r}")
    try:
        return datetime.date.fromisoformat(raw)
    except ValueError as error:
        raise UnreadableError(f"{where}: expires is not a real date: {raw!r}") from error


def read_exemptions(path: Path) -> list[Exemption]:
    """Return every exemption in the file, or raise UnreadableError naming the first fault."""
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as error:
        raise UnreadableError(f"{path}: cannot be read: {error.__class__.__name__}") from error
    try:
        document = json.loads(text)
    except json.JSONDecodeError as error:
        raise UnreadableError(f"{path}: not JSON: line {error.lineno}") from error
    if not isinstance(document, dict) or not isinstance(document.get("exemptions"), list):
        raise UnreadableError(f"{path}: no top-level 'exemptions' list")

    exemptions: list[Exemption] = []
    for index, raw in enumerate(document["exemptions"]):
        where = f"exemptions[{index}]"
        if not isinstance(raw, dict):
            raise UnreadableError(f"{where}: not an object")
        for key in REQUIRED_TEXT_KEYS:
            if not isinstance(raw.get(key), str) or not raw[key]:
                raise UnreadableError(f"{where}: {key} is missing or not text")
        if "expires" not in raw:
            raise UnreadableError(f"{where}: expires is missing")
        exemptions.append(
            Exemption(
                vulnerability=raw["vulnerability"],
                package=raw["package"],
                image=raw["image"],
                expires=parse_date(raw["expires"], where),
            )
        )
    return exemptions


def judge(exemptions: list[Exemption], today: datetime.date, warn_days: int) -> list[Finding]:
    """Classify each entry. An entry is still valid on its own expiry date, as the shared scan allows."""
    findings: list[Finding] = []
    for exemption in exemptions:
        days_left = (exemption.expires - today).days
        if days_left < 0:
            status = EXPIRED
        elif days_left <= warn_days:
            status = WARNING
        else:
            status = OK
        findings.append(Finding(status=status, exemption=exemption, days_left=days_left))
    return findings


def render(findings: list[Finding]) -> str:
    lines = [
        f"{f.status}: {f.exemption.image} {f.exemption.package} {f.exemption.vulnerability} "
        f"expires {f.exemption.expires.isoformat()} ({f.days_left} days)"
        for f in findings
        if f.status != OK
    ]
    return "\n".join(lines)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--file", type=Path, default=DEFAULT_FILE)
    parser.add_argument("--today", type=datetime.date.fromisoformat, default=None)
    parser.add_argument("--mode", choices=sorted(MODES), default="schedule")
    args = parser.parse_args(argv)
    warn_days = MODES[args.mode]
    today = args.today if args.today is not None else datetime.date.today()

    try:
        exemptions = read_exemptions(args.file)
    except UnreadableError as error:
        print(f"UNREADABLE: {error}")
        return EXIT_UNREADABLE

    findings = judge(exemptions, today, warn_days)
    report = render(findings)
    if report:
        print(report)
        return EXIT_DUE
    print(f"OK: {len(exemptions)} exemptions, none within {warn_days} days of lapsing")
    return EXIT_QUIET


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

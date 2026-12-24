"""Fail unless every upload test in storage-contract.image.test.mjs ran and passed.

Reads the JUnit XML report that `node --test --test-reporter=junit` writes
while the image tests run. Each title below must occur exactly once in the
report and must have passed. A failed, skipped, todo or missing test, or a
title that occurs twice, stops the image. A report that is missing, empty or
not XML means the tests did not run at all, which is also a stop.

Usage: assert_upload_tests_ran.py <junit-xml-report>
"""

from __future__ import annotations

import sys
import xml.etree.ElementTree as ET
from pathlib import Path

# The exact titles of the `it(...)` cases in
# test/image/storage-contract.image.test.mjs that prove the storage requests.
UPLOAD_TEST_TITLES: tuple[str, ...] = (
    "image upload: a HEAD for a free name, then one PutObject",
    "file upload at the threshold: multipart create, parts, complete",
    "file upload whose part fails: multipart abort",
    "resized image: HEAD for the variant, GET of the original, PutObject of the variant",
    "icon variant: the upload already stored the 256x256 variant",
    "hold release: nothing is written while held, then one PutObject on a verdict",
    "admin media inliner: HEAD for a free name, then PutObject",
    "oEmbed bookmark: PutObject for the thumbnail and for the icon",
    "same-name media thumbnail: HEAD, then an overwriting PUT, never a DeleteObject",
    "every request in the run is one of exactly the seven shapes, signed and buffered as the gateway expects",
)

# The one `it(...)` case in that file that is not required here. It checks that
# the run leaves nothing behind, not that a request was sent.
UNGUARDED_TITLE = "leaves no container, volume, network or directory behind"


def case_status(case: ET.Element) -> str | None:
    """Return None when the case passed, else 'todo', 'skipped' or 'failed'."""
    skipped = case.findall("skipped")
    # Node writes a todo as a skipped child with type="todo", so check it first.
    if any(child.get("type") == "todo" for child in skipped):
        return "todo"
    if skipped:
        return "skipped"
    if case.find("failure") is not None or case.find("error") is not None:
        return "failed"
    return None


def problems(root: ET.Element) -> list[str]:
    """One line per required title that did not run and pass exactly once."""
    matches: dict[str, list[ET.Element]] = {title: [] for title in UPLOAD_TEST_TITLES}
    # Test cases sit inside nested suites, so walk the whole tree.
    for case in root.iter("testcase"):
        name = case.get("name", "")
        if name in matches:
            matches[name].append(case)
    lines: list[str] = []
    for title in UPLOAD_TEST_TITLES:
        found = matches[title]
        if not found:
            lines.append(f"'{title}' is missing")
        elif len(found) > 1:
            lines.append(f"'{title}' occurs {len(found)} times, expected once")
        else:
            status = case_status(found[0])
            if status is not None:
                lines.append(f"'{title}' is {status}")
    return lines


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print("usage: assert_upload_tests_ran.py <junit-xml-report>", file=sys.stderr)
        return 2
    path = Path(argv[1])
    try:
        text = path.read_bytes()
    except OSError as error:
        print(f"::error::cannot read the test report {path}: {error}", file=sys.stderr)
        return 2
    if not text.strip():
        print(f"::error::the test report {path} is empty", file=sys.stderr)
        return 2
    try:
        root = ET.fromstring(text)
    except ET.ParseError as error:
        print(f"::error::the test report {path} is not XML: {error}", file=sys.stderr)
        return 2
    lines = problems(root)
    if lines:
        for line in lines:
            print(f"::error::upload test {line}", file=sys.stderr)
        return 1
    print(f"upload tests ran and passed: {len(UPLOAD_TEST_TITLES)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

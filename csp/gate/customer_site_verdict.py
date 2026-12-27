"""The verdict on a customer's own site under the customer content policy.

Observation lives in csp/proof/capture-customer-site.ts; the live runner is
magic_link_gate.py with --policy=customer. This module judges only the JSON that
capture printed, and reads the expected theme names from themes/manifest.json
itself, so a theme the capture skipped is red. A check that cannot run is red,
never "not covered". The flow and what it does not prove:
csp/gate/csp-magic-link-gate.md.

Usage:
    customer_site_verdict.py ORIGIN [--expect-red=NAME] < capture.json

Exit 0 holds, 1 does not, 2 the input is unusable. With --expect-red (a sabotage run)
exit 1 only when a failure names a check matching NAME (exact, or a prefix ending in
*, such as theme:*); exit 3 when the check did not go red, or another check did.

Ghost Admin's editor is outside the customer policy (the design leaves /ghost/ out),
so script violations on the editor are printed as notes, not judged.
"""

from __future__ import annotations

import json
import sys
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Optional

from magic_link_verdict import as_list, describe_violation, listed

MANIFEST_PATH = Path(__file__).resolve().parents[2] / "themes" / "manifest.json"
COMMENTS = "comments"
ADMIN_EDITOR = "admin-editor"
PRIVATE_SITE = "private-site"
EXTRA_CHECKS = (COMMENTS, ADMIN_EDITOR, PRIVATE_SITE)
EXIT_HOLDS = 0
EXIT_RED = 1
EXIT_REFUSED = 2
EXIT_NOT_NAMED = 3


class ManifestError(Exception):
    """The theme manifest cannot say which checks a complete run reports."""


def expected_checks(manifest_path: Path) -> list[str]:
    """The check names a complete run reports: one per theme the manifest lists, then
    the comments, the Admin editor and the private site.

    Raises:
        ManifestError: the manifest is unreadable or names no theme.
    """
    try:
        manifest: object = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as problem:
        raise ManifestError(f"{manifest_path} cannot be read: {problem}") from problem
    themes = manifest.get("themes") if isinstance(manifest, dict) else None
    if not isinstance(themes, list) or not themes:
        raise ManifestError(f"{manifest_path} lists no themes")
    names: list[str] = []
    for theme in themes:
        name = theme.get("name") if isinstance(theme, dict) else None
        if not isinstance(name, str) or not name:
            raise ManifestError(f"{manifest_path} has a theme with no name")
        names.append(f"theme:{name}")
    return [*names, *EXTRA_CHECKS]


def findings(run: Mapping[str, object], expected: Sequence[str]) -> list[tuple[Optional[str], str]]:
    """Each failure as (the check it names, or None, and its message)."""
    failures: list[tuple[Optional[str], str]] = []
    if run.get("error"):
        failures.append((None, f"the browser run stopped: {run['error']}"))
    reported: dict[str, dict[str, object]] = {}
    for check in as_list(run.get("checks")):
        if isinstance(check, dict) and isinstance(check.get("name"), str):
            reported[str(check["name"])] = check
    for name in expected:
        if name not in reported:
            failures.append((name, f"check {name} did not run: the capture reported no result for it"))
    for name in expected:
        check = reported.get(name)
        if check is None:
            continue
        if check.get("ok") is not True:
            failures.append((name, f"check {name} failed: {check.get('evidence', 'no evidence')}"))
        if name == ADMIN_EDITOR:
            continue
        violations = [item for item in as_list(check.get("violations")) if isinstance(item, dict)]
        if violations:
            failures.append(
                (
                    name,
                    f"check {name}: {len(violations)} content-policy violation(s): "
                    + listed([describe_violation(item) for item in violations]),
                )
            )
    for name, check in reported.items():
        if name not in expected and check.get("ok") is not True:
            failures.append((name, f"check {name} failed: {check.get('evidence', 'no evidence')}"))
    foreign = [str(item) for item in as_list(run.get("foreignRequests"))]
    if foreign:
        failures.append(
            (
                None,
                f"the site's pages reached {len(foreign)} request(s) off the tenant's origin: "
                + listed(foreign),
            )
        )
    return failures


def judge(run: Mapping[str, object], expected: Sequence[str]) -> list[str]:
    """Failure strings for one capture; empty means the customer site holds.

    It holds only when the capture ran, every expected check was reported and passed,
    no judged check recorded a content-policy violation, and the site's own pages made
    no request off the tenant's origin other than an image.
    """
    return [message for _, message in findings(run, expected)]


def matches(name: str, pattern: str) -> bool:
    """An exact check name, or every name with the prefix when the pattern ends in *."""
    return name.startswith(pattern[:-1]) if pattern.endswith("*") else name == pattern


def notes(run: Mapping[str, object]) -> list[str]:
    """What the run saw that the verdict does not judge: an image from a third party is
    allowed by the policy, but a reader's browser contacts that host, so it is printed."""
    out: list[str] = []
    admin = [
        item
        for check in as_list(run.get("checks"))
        if isinstance(check, dict) and check.get("name") == ADMIN_EDITOR
        for item in as_list(check.get("violations"))
        if isinstance(item, dict)
    ]
    if admin:
        out.append(
            f"{len(admin)} script violation(s) on Ghost Admin's editor, outside the customer "
            "policy and not judged: " + listed([describe_violation(item) for item in admin])
        )
    images = [str(item) for item in as_list(run.get("thirdPartyImages"))]
    if images:
        out.append(
            f"{len(images)} third-party image(s) loaded, which the policy allows: {listed(images)}"
        )
    return out


def main(argv: Sequence[str]) -> int:
    usage = "usage: customer_site_verdict.py ORIGIN [--expect-red=NAME] < capture.json"
    pattern: Optional[str] = None
    positional = [arg for arg in argv if not arg.startswith("--expect-red=")]
    for arg in argv:
        if arg.startswith("--expect-red="):
            pattern = arg.removeprefix("--expect-red=")
        elif not arg.startswith("--"):
            continue
        else:
            print(usage, file=sys.stderr)
            return EXIT_REFUSED
    if len(positional) != 1 or (pattern is not None and pattern == ""):
        print(usage, file=sys.stderr)
        return EXIT_REFUSED
    try:
        run = json.load(sys.stdin)
    except json.JSONDecodeError as problem:
        print(f"customer_site_verdict: the capture is not JSON: {problem}", file=sys.stderr)
        return 2
    if not isinstance(run, dict):
        print("customer_site_verdict: the capture is not a JSON object", file=sys.stderr)
        return EXIT_REFUSED
    try:
        expected = expected_checks(MANIFEST_PATH)
    except ManifestError as problem:
        print(f"customer_site_verdict: {problem}", file=sys.stderr)
        return EXIT_REFUSED
    for note in notes(run):
        print(f"NOTE: {note}")
    found = findings(run, expected)
    for _, failure in found:
        print(f"FAIL: {failure}")
    if pattern is None:
        if found:
            print(f"CUSTOMER SITE GATE RED: {len(found)} check(s) failed")
            return EXIT_RED
        print(
            f"CUSTOMER SITE GATE GREEN: all {len(expected)} checks held under the customer policy "
            "with zero content-policy violations"
        )
        return EXIT_HOLDS
    named = [message for name, message in found if name is not None and matches(name, pattern)]
    if named:
        print(f"CUSTOMER SITE GATE RED, as the sabotage requires: {len(named)} check(s) matching {pattern} failed")
        return EXIT_RED
    print(
        f"CUSTOMER SITE GATE NOT THE NAMED CHECK: no check matching {pattern} failed, so the "
        "sabotage did not show a site check that can fail"
    )
    return EXIT_NOT_NAMED


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

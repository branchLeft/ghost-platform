"""The verdict on a customer's own site under the customer content policy.

Observation lives in csp/proof/capture-customer-site.ts; the live runner is
magic_link_gate.py with --policy=customer. This module judges only the JSON that
capture printed, and reads the expected theme names from themes/manifest.json
itself, so a theme the capture skipped is red. A check that cannot run is red,
never "not covered". The flow and what it does not prove:
csp/gate/csp-magic-link-gate.md.

Usage:
    customer_site_verdict.py ORIGIN < capture.json     exit 0 holds, 1 does not
"""

from __future__ import annotations

import json
import sys
from collections.abc import Mapping, Sequence
from pathlib import Path

from magic_link_verdict import as_list, describe_violation, listed

MANIFEST_PATH = Path(__file__).resolve().parents[2] / "themes" / "manifest.json"
COMMENTS = "comments"
ADMIN_EDITOR = "admin-editor"
PRIVATE_SITE = "private-site"
EXTRA_CHECKS = (COMMENTS, ADMIN_EDITOR, PRIVATE_SITE)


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


def judge(run: Mapping[str, object], expected: Sequence[str]) -> list[str]:
    """Failure strings for one capture; empty means the customer site holds.

    It holds only when the capture ran, every expected check was reported and passed,
    no check recorded a content-policy violation, and the site's own pages made no
    request off the tenant's origin other than an image.
    """
    failures: list[str] = []
    if run.get("error"):
        failures.append(f"the browser run stopped: {run['error']}")
    reported: dict[str, dict[str, object]] = {}
    for check in as_list(run.get("checks")):
        if isinstance(check, dict) and isinstance(check.get("name"), str):
            reported[str(check["name"])] = check
    for name in expected:
        if name not in reported:
            failures.append(f"check {name} did not run: the capture reported no result for it")
    for name in expected:
        check = reported.get(name)
        if check is None:
            continue
        if check.get("ok") is not True:
            failures.append(f"check {name} failed: {check.get('evidence', 'no evidence')}")
        violations = [item for item in as_list(check.get("violations")) if isinstance(item, dict)]
        if violations:
            failures.append(
                f"check {name}: {len(violations)} content-policy violation(s): "
                + listed([describe_violation(item) for item in violations])
            )
    for name, check in reported.items():
        if name not in expected and check.get("ok") is not True:
            failures.append(f"check {name} failed: {check.get('evidence', 'no evidence')}")
    foreign = [str(item) for item in as_list(run.get("foreignRequests"))]
    if foreign:
        failures.append(
            f"the site's pages reached {len(foreign)} request(s) off the tenant's origin: "
            + listed(foreign)
        )
    return failures


def notes(run: Mapping[str, object]) -> list[str]:
    """What the run saw that the verdict does not judge: an image from a third party is
    allowed by the policy, but a reader's browser contacts that host, so it is printed."""
    images = [str(item) for item in as_list(run.get("thirdPartyImages"))]
    if not images:
        return []
    return [f"{len(images)} third-party image(s) loaded, which the policy allows: {listed(images)}"]


def main(argv: Sequence[str]) -> int:
    if len(argv) != 1:
        print("usage: customer_site_verdict.py ORIGIN < capture.json", file=sys.stderr)
        return 2
    try:
        run = json.load(sys.stdin)
    except json.JSONDecodeError as problem:
        print(f"customer_site_verdict: the capture is not JSON: {problem}", file=sys.stderr)
        return 2
    if not isinstance(run, dict):
        print("customer_site_verdict: the capture is not a JSON object", file=sys.stderr)
        return 2
    try:
        expected = expected_checks(MANIFEST_PATH)
    except ManifestError as problem:
        print(f"customer_site_verdict: {problem}", file=sys.stderr)
        return 2
    for note in notes(run):
        print(f"NOTE: {note}")
    failures = judge(run, expected)
    if failures:
        for failure in failures:
            print(f"FAIL: {failure}")
        print(f"CUSTOMER SITE GATE RED: {len(failures)} check(s) failed")
        return 1
    print(
        f"CUSTOMER SITE GATE GREEN: all {len(expected)} checks held under the customer policy "
        "with zero content-policy violations"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

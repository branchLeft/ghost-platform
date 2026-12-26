"""The tenant-onboarding runbook's `signed` block must control every request shape it probes.

A denial probe reads as "the fence holds" on any 403, so the instrument has to be
shown to succeed for each shape the denial probes use: a request with a body, and a
request with a valueless query parameter (`?policy`, `?versioning`). A control
for the credential alone does not license either shape.

Structural check, no network: the signed calls in RUNBOOK-tenant-onboarding.md are
read in order. A call whose comment says CONTROL is a control; a call whose comment
says AccessDenied is a denial probe. Every shape a denial probe uses must have a
control with that shape placed before the first such probe.
"""

from __future__ import annotations

import pathlib
import re
import unittest

RUNBOOK = pathlib.Path(__file__).resolve().parents[3] / "RUNBOOK-tenant-onboarding.md"
SHAPES = ("body-upload", "body-data", "valueless-query")


def _signed_calls(text: str) -> list[dict[str, object]]:
    """Each `signed ...` invocation after the helper's definition, with its comment."""
    lines = text.splitlines()
    start = next(i for i, line in enumerate(lines) if line.startswith("signed() {"))
    calls: list[dict[str, object]] = []
    i = start
    while i < len(lines):
        line = lines[i]
        if re.match(r"^signed(\s|$)", line):
            comment: list[str] = []
            j = i - 1
            while j >= 0 and lines[j].startswith("#"):
                comment.insert(0, lines[j])
                j -= 1
            body = [line]
            while body[-1].rstrip().endswith("\\") and i + 1 < len(lines):
                i += 1
                body.append(lines[i])
            calls.append({"comment": "\n".join(comment), "call": "\n".join(body)})
        i += 1
    return calls


def _shapes(call: str) -> set[str]:
    shapes: set[str] = set()
    # curl signs an --upload-file body as UNSIGNED-PAYLOAD and a --data body with its real hash,
    # so the two are separate shapes: a control for one does not license the other.
    if "--upload-file" in call:
        shapes.add("body-upload")
    if "--data" in call:
        shapes.add("body-data")
    for url in re.findall(r'https://\S+', call):
        query = url.strip("\"'").partition("?")[2]
        # `?policy` and `?policy=` are both valueless: the denial probes use the second form.
        if any(part and ("=" not in part or part.endswith("=")) for part in query.split("&")):
            shapes.add("valueless-query")
    return shapes


class SignedBlockControlsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.calls = _signed_calls(RUNBOOK.read_text(encoding="utf-8"))
        self.assertTrue(self.calls, "no signed calls found in the runbook")

    def test_every_denial_shape_has_a_prior_control(self) -> None:
        controls = [i for i, c in enumerate(self.calls) if "CONTROL" in str(c["comment"])]
        denials = [i for i, c in enumerate(self.calls) if "AccessDenied" in str(c["comment"])
                   and "CONTROL" not in str(c["comment"])]
        self.assertTrue(controls and denials)
        for shape in SHAPES:
            first_denial = next(
                (i for i in denials if shape in _shapes(str(self.calls[i]["call"]))), None)
            if first_denial is None:
                continue
            covered = [i for i in controls
                       if i < first_denial and shape in _shapes(str(self.calls[i]["call"]))]
            self.assertTrue(
                covered,
                f"denial probe {first_denial} uses shape '{shape}' but no CONTROL with that "
                f"shape runs before it",
            )


if __name__ == "__main__":
    unittest.main()

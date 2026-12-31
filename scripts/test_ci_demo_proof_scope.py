"""The demo proof skip decision fails open: every case in the table, and the gates."""

from __future__ import annotations

import re
import unittest
from pathlib import Path

from ci_demo_proof_scope import UNREAD_TREES, decide, parse

ROOT = Path(__file__).resolve().parent.parent
CI = ROOT / ".github" / "workflows" / "repo-tooling-ci.yml"

GATED = (
    "Demo go-live sabotage proof",
    "Demo host export release sabotage proof",
    "Demo isolation probe sabotage proof",
    "Demo host provisioning script tests",
    "Demo site block sabotage proof",
    "Recycle residue sabotage proof",
    "Edge access-log scan sabotage proof",
    "Docker image proofs (Tier 2 and real Caddy)",
)


def diff(*records: tuple[str, str]) -> bytes:
    return "".join(f"{status}\0{path}\0" for status, path in records).encode("utf-8")


TABLE: list[tuple[str, bytes, str]] = [
    ("portal", diff(("M", "portal/apps/src/a.ts")), "skip"),
    ("controller", diff(("A", "services/provisioning-controller/src/a.ts")), "skip"),
    ("two unread trees", diff(("M", "portal/data/x"), ("M", "services/identity/y")), "skip"),
    ("portal host, read by the health router test", diff(("M", "portal/host/x.py")), "run"),
    ("demo host", diff(("M", "demo-host/provision/a.py")), "run"),
    ("portal and demo host", diff(("M", "portal/apps/x"), ("M", "demo-host/provision/a.py")), "run"),
    ("render core", diff(("M", "render-core/src/brand.ts")), "run"),
    ("adapter", diff(("M", "adapters/scanning-storage/src/quarantine.js")), "run"),
    ("broker", diff(("M", "services/broker/src/config.ts")), "run"),
    ("demo gate", diff(("M", "services/demo-gate/src/cookie.ts")), "run"),
    ("drain sidecar", diff(("M", "services/drain-sidecar/src/config.ts")), "run"),
    ("demo edge", diff(("M", "services/demo-edge/Dockerfile")), "run"),
    ("app provision", diff(("M", "app/provision/provision_tenant_volume.py")), "run"),
    ("new tree", diff(("A", "brand-new/x.py")), "run"),
    ("root file", diff(("M", "package.json")), "run"),
    ("workflow", diff(("M", ".github/workflows/repo-tooling-ci.yml")), "run"),
    ("this script", diff(("M", "scripts/ci_demo_proof_scope.py")), "run"),
    ("name that only starts like a tree", diff(("M", "portal-apps/x")), "run"),
    ("dot dot", diff(("M", "portal/apps/../demo-host/x")), "run"),
    ("deletion", diff(("D", "portal/apps/x")), "run"),
    ("type change", diff(("T", "portal/apps/x")), "run"),
    ("non ascii", diff(("M", "portal/apps/é")), "run"),
    ("empty", b"", "run"),
    ("odd fields", b"M\0", "run"),
    ("bad utf-8", b"M\0portal/\xff\0", "run"),
]


def step_block(text: str, name: str) -> str:
    match = re.search(rf"- name: {re.escape(name)}\n(.*?)(?=\n      - name: |\n\n|\Z)", text, re.S)
    if match is None:
        raise AssertionError(f"step {name} not found")
    return match.group(1)


class Decision(unittest.TestCase):
    def test_table(self) -> None:
        for name, data, expected in TABLE:
            with self.subTest(name):
                self.assertEqual(decide(parse(data)), expected)


def names_tree(source: str, tree: str) -> bool:
    """True when the source spells the tree as a path string or as joined path parts."""
    parts = r"""["'\s/,]+""".join(re.escape(part) for part in tree.strip("/").split("/"))
    return re.search(rf"{parts}(?![\w-])", source) is not None


class UnreadTreesStayUnread(unittest.TestCase):
    """A demo-host source that starts naming a listed tree must take it off the list."""

    def test_no_demo_host_source_names_a_listed_tree(self) -> None:
        for path in sorted((ROOT / "demo-host").rglob("*")):
            if not path.is_file() or path.suffix == ".md" or "__pycache__" in path.parts:
                continue
            source = path.read_text(encoding="utf-8", errors="ignore")
            for tree in UNREAD_TREES:
                with self.subTest(file=path.name, tree=tree):
                    self.assertFalse(names_tree(source, tree), f"{path} names {tree}")

    def test_the_scan_sees_both_spellings(self) -> None:
        self.assertTrue(names_tree('open("portal/apps/src/a.ts")', "portal/apps/"))
        self.assertTrue(names_tree('ROOT / "portal" / "data" / "x"', "portal/data/"))
        self.assertTrue(names_tree('join(ROOT, "services", "identity")', "services/identity/"))
        self.assertFalse(names_tree('ROOT / "portal" / "host"', "portal/apps/"))


class Gates(unittest.TestCase):
    def test_every_proof_runs_unless_the_decision_says_skip(self) -> None:
        text = CI.read_text(encoding="utf-8")
        gate = "needs.changes.result != 'success' || needs.changes.outputs.demo != 'false'"
        for name in GATED:
            with self.subTest(step=name):
                self.assertIn(gate, step_block(text, name))

    def test_docker_proofs_job_is_not_skipped_when_the_decision_fails(self) -> None:
        text = CI.read_text(encoding="utf-8")
        job = text[text.index("\n  docker-proofs:") :]
        self.assertIn("if: ${{ !cancelled() }}", job)


if __name__ == "__main__":
    unittest.main()

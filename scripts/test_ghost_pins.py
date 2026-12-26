"""Tests for the Ghost pins derived from the tenant Dockerfile and its git history.

Run: python3 -m unittest discover -s scripts -p 'test_ghost_pins.py'
Uses throwaway git repositories under a temp dir. No network, no Docker.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import ghost_pins as gp  # noqa: E402

DIGEST_A = "sha256:" + "a" * 64
DIGEST_B = "sha256:" + "b" * 64
DIGEST_C = "sha256:" + "c" * 64

GHOST_ENTRY = {
    "name": "ghost",
    "source": "docker.io/library/ghost",
    "digest": DIGEST_A,
    "upstreamTags": ["6.0.0-alpine"],
    "licence": "MIT",
    "redistribution": "permitted",
    "licenceSource": "https://github.com/TryGhost/Ghost/blob/main/LICENSE",
}


def dockerfile(version: str, digest: str, extra: str = "") -> str:
    return f"# header\n{extra}ARG GHOST_BASE=ghost:{version}-alpine@{digest}\nFROM ${{GHOST_BASE}}\n"


def git(repo: Path, *args: str) -> None:
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "t",
        "GIT_AUTHOR_EMAIL": "t@example.invalid",
        "GIT_COMMITTER_NAME": "t",
        "GIT_COMMITTER_EMAIL": "t@example.invalid",
    }
    subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True, env=env)


def commit(repo: Path, text: str, message: str) -> None:
    (repo / "Dockerfile").write_text(text)
    git(repo, "add", "Dockerfile")
    git(repo, "commit", "-q", "-m", message)


class ParsePinTests(unittest.TestCase):
    def test_reads_the_one_arg_line(self) -> None:
        pin = gp.parse_pin(dockerfile("6.85.1", DIGEST_B))
        self.assertEqual(pin, gp.Pin(ref=f"ghost:6.85.1-alpine@{DIGEST_B}", tag="6.85.1-alpine", digest=DIGEST_B))

    def test_none_when_absent(self) -> None:
        self.assertIsNone(gp.parse_pin("FROM node:22\n"))

    def test_refuses_two_pins(self) -> None:
        text = dockerfile("6.85.1", DIGEST_B) + dockerfile("6.85.0", DIGEST_A)
        with self.assertRaises(gp.PinError):
            gp.parse_pin(text)


class NewestPairTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.repo = Path(self._tmp.name)
        git(self.repo, "init", "-q", "-b", "main")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_previous_is_the_pin_the_current_one_replaced(self) -> None:
        commit(self.repo, dockerfile("6.0.0", DIGEST_A), "first")
        commit(self.repo, dockerfile("6.1.0", DIGEST_B), "bump to 6.1.0")
        commit(self.repo, dockerfile("6.1.0", DIGEST_B, extra="# edit\n"), "unrelated edit")
        commit(self.repo, dockerfile("6.2.0", DIGEST_C), "bump to 6.2.0")
        pair = gp.newest_pair(self.repo / "Dockerfile")
        self.assertIsNotNone(pair)
        prev, cur = pair  # type: ignore[misc]
        self.assertEqual(prev.tag, "6.1.0-alpine")
        self.assertEqual(cur.tag, "6.2.0-alpine")

    def test_no_pair_when_the_pin_never_changed(self) -> None:
        commit(self.repo, dockerfile("6.0.0", DIGEST_A), "only")
        self.assertIsNone(gp.newest_pair(self.repo / "Dockerfile"))


class MirrorEntryTests(unittest.TestCase):
    def test_adds_each_derived_digest_with_the_ghost_licence(self) -> None:
        pins = [
            gp.Pin(ref=f"ghost:6.1.0-alpine@{DIGEST_B}", tag="6.1.0-alpine", digest=DIGEST_B),
            gp.Pin(ref=f"ghost:6.2.0-alpine@{DIGEST_C}", tag="6.2.0-alpine", digest=DIGEST_C),
        ]
        entries = gp.derived_mirror_entries(pins, [GHOST_ENTRY])
        self.assertEqual([e["digest"] for e in entries], [DIGEST_B, DIGEST_C])
        self.assertEqual(entries[1]["upstreamTags"], ["6.2.0-alpine"])
        self.assertEqual(entries[1]["source"], GHOST_ENTRY["source"])
        self.assertEqual(entries[1]["licence"], "MIT")

    def test_skips_a_digest_the_list_already_has(self) -> None:
        pins = [gp.Pin(ref=f"ghost:6.0.0-alpine@{DIGEST_A}", tag="6.0.0-alpine", digest=DIGEST_A)]
        self.assertEqual(gp.derived_mirror_entries(pins, [GHOST_ENTRY]), [])


class MatrixTests(unittest.TestCase):
    def test_appends_the_newest_pair_as_an_accepted_or_warned_case(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            git(root, "init", "-q", "-b", "main")
            commit(root, dockerfile("6.0.0", DIGEST_A), "first")
            commit(root, dockerfile("6.1.0", DIGEST_B), "bump")
            matrix = root / "matrix.json"
            matrix.write_text(json.dumps({"cases": [{"case": "accepted", "old": "x", "new": "x", "expect": "0", "outcome": "accepted"}]}))
            out = gp.matrix_cases(matrix, root / "Dockerfile")
        self.assertEqual(out["cases"][0]["case"], "accepted")
        derived = out["cases"][-1]
        self.assertEqual(derived["old"], f"ghost:6.0.0-alpine@{DIGEST_A}")
        self.assertEqual(derived["new"], f"ghost:6.1.0-alpine@{DIGEST_B}")
        self.assertEqual(derived["expect"], "0")
        self.assertEqual(derived["outcome"], "accepted|warned")
        self.assertEqual(derived["case"], "derived-6.0.0-alpine-to-6.1.0-alpine")


class SyncMatrix(unittest.TestCase):
    def pin(self, version: str, digest: str) -> "gp.Pin":
        return gp.Pin(ref=f"ghost:{version}-alpine@{digest}", tag=f"{version}-alpine", digest=digest)

    def test_pinned_fields_follow_the_current_pin_and_the_rest_are_kept(self) -> None:
        cases = [
            {"case": "accepted", "old": "old", "new": "old", "expect": "0", "outcome": "accepted"},
            {"case": "warned", "old": "ghost:6.55.0", "new": "ghost:6.69.0", "expect": "0", "outcome": "warned"},
            {"case": "warned-6.78-to-6.85", "old": "ghost:6.78.0", "new": "old", "expect": "0", "outcome": "warned"},
        ]
        out = gp.pinned_matrix(cases, self.pin("6.85.1", DIGEST_C))
        self.assertEqual(out[0]["old"], self.pin("6.85.1", DIGEST_C).ref)
        self.assertEqual(out[0]["new"], self.pin("6.85.1", DIGEST_C).ref)
        self.assertEqual(out[1], cases[1])
        self.assertEqual(out[2]["old"], "ghost:6.78.0")
        self.assertEqual(out[2]["new"], self.pin("6.85.1", DIGEST_C).ref)

    def test_check_refuses_a_hand_edited_pin_and_write_makes_it_pass(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            git(root, "init", "-q", "-b", "main")
            commit(root, dockerfile("6.1.0", DIGEST_B), "bump")
            matrix = root / "matrix.json"
            matrix.write_text(json.dumps({"cases": [{"case": "accepted", "old": "x", "new": "x", "expect": "0", "outcome": "accepted"}]}))
            self.assertFalse(gp.sync_matrix(matrix, root / "Dockerfile", check=True))
            self.assertTrue(gp.sync_matrix(matrix, root / "Dockerfile", check=False))
            self.assertTrue(gp.sync_matrix(matrix, root / "Dockerfile", check=True))
            self.assertIn(f"ghost:6.1.0-alpine@{DIGEST_B}", matrix.read_text())


if __name__ == "__main__":
    unittest.main()

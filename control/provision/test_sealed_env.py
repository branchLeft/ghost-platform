#!/usr/bin/env python3
"""Tests for sealed_env. Made-up values only; age is replaced by a fake runner."""

from __future__ import annotations

import pathlib
import subprocess
import tempfile
import unittest

import sealed_env as se

EXAMPLE = """# comment
BACKUP_WORKER_COPY_PRIMARY_ACCESS_KEY_ID=WORKER_PUT_KEY_ID
BACKUP_WORKER_COPY_PRIMARY_SECRET_ACCESS_KEY=WORKER_PUT_KEY_SECRET
"""
RECIPIENT = "age1" + "q" * 58
GOOD = "BACKUP_WORKER_COPY_PRIMARY_ACCESS_KEY_ID=made-up-id\nBACKUP_WORKER_COPY_PRIMARY_SECRET_ACCESS_KEY=made-up-secret\n"


class FakeAge:
    """Stands in for the age binary: 'encrypts' by prefixing, 'decrypts' by stripping."""

    def __init__(self, fail: bool = False) -> None:
        self.calls: list[list[str]] = []
        self.inputs: list[bytes] = []
        self.fail = fail

    def __call__(self, argv, **kwargs):
        self.calls.append(list(argv))
        data = kwargs["input"]
        self.inputs.append(data)
        if self.fail:
            return subprocess.CompletedProcess(argv, 1, b"", b"")
        if "--encrypt" in argv:
            return subprocess.CompletedProcess(argv, 0, b"CIPHER:" + data, b"")
        return subprocess.CompletedProcess(argv, 0, data.removeprefix(b"CIPHER:"), b"")


class SealTests(unittest.TestCase):
    def setUp(self) -> None:
        self.example = se.example_values(EXAMPLE)

    def test_example_names_and_placeholders(self) -> None:
        self.assertEqual(self.example["BACKUP_WORKER_COPY_PRIMARY_ACCESS_KEY_ID"], "WORKER_PUT_KEY_ID")

    def test_seal_passes_text_on_stdin_not_argv(self) -> None:
        age = FakeAge()
        out = se.seal(GOOD, self.example, RECIPIENT, age)
        self.assertEqual(out, b"CIPHER:" + GOOD.encode())
        self.assertNotIn(b"made-up-secret", " ".join(age.calls[0]).encode())
        self.assertEqual(age.calls[0], ["age", "--encrypt", "--recipient", RECIPIENT])

    def test_seal_refuses_bad_recipient_without_running_age(self) -> None:
        age = FakeAge()
        with self.assertRaises(se.SealError):
            se.seal(GOOD, self.example, "age1short", age)
        self.assertEqual(age.calls, [])

    def test_seal_refuses_missing_empty_and_placeholder_values(self) -> None:
        age = FakeAge()
        cases = [
            "BACKUP_WORKER_COPY_PRIMARY_ACCESS_KEY_ID=made-up-id\n",
            "BACKUP_WORKER_COPY_PRIMARY_ACCESS_KEY_ID=\nBACKUP_WORKER_COPY_PRIMARY_SECRET_ACCESS_KEY=x\n",
            "BACKUP_WORKER_COPY_PRIMARY_ACCESS_KEY_ID=WORKER_PUT_KEY_ID\n"
            "BACKUP_WORKER_COPY_PRIMARY_SECRET_ACCESS_KEY=x\n",
        ]
        for text in cases:
            with self.subTest(text=text), self.assertRaises(se.SealError):
                se.seal(text, self.example, RECIPIENT, age)
        self.assertEqual(age.calls, [])

    def test_seal_refuses_unknown_and_duplicate_names(self) -> None:
        problems = se.env_problems(GOOD + "EXTRA_NAME=x\n" + GOOD.splitlines()[0] + "\n", self.example)
        self.assertTrue(any("EXTRA_NAME" in p for p in problems))
        self.assertTrue(any("again" in p for p in problems))

    def test_age_failure_produces_no_ciphertext(self) -> None:
        with self.assertRaises(se.SealError):
            se.seal(GOOD, self.example, RECIPIENT, FakeAge(fail=True))


class InstallTests(unittest.TestCase):
    def setUp(self) -> None:
        self.example = se.example_values(EXAMPLE)
        self.dir = pathlib.Path(tempfile.mkdtemp())
        self.identity = self.dir / "host.agekey"
        self.dest = self.dir / "backup-worker.env"

    def test_install_writes_0600_atomically(self) -> None:
        cipher = b"CIPHER:" + GOOD.encode()
        names = se.install(cipher, self.identity, self.example, self.dest, FakeAge())
        self.assertEqual(self.dest.read_text(), GOOD)
        self.assertEqual(self.dest.stat().st_mode & 0o777, 0o600)
        self.assertFalse(self.dest.with_name(self.dest.name + ".tmp").exists())
        self.assertEqual(names, sorted(self.example))

    def test_install_refuses_and_writes_nothing_when_checks_fail(self) -> None:
        cipher = b"CIPHER:BACKUP_WORKER_COPY_PRIMARY_ACCESS_KEY_ID=made-up-id\n"
        with self.assertRaises(se.SealError):
            se.install(cipher, self.identity, self.example, self.dest, FakeAge())
        self.assertFalse(self.dest.exists())

    def test_install_refuses_when_age_cannot_decrypt(self) -> None:
        with self.assertRaises(se.SealError):
            se.install(b"junk", self.identity, self.example, self.dest, FakeAge(fail=True))
        self.assertFalse(self.dest.exists())


if __name__ == "__main__":
    unittest.main()

"""Unit tests for host_key_register.py.

The tool is loaded by path, as the sibling guard tests load their hyphenated
scripts, so this file runs the same way under discover and by file path.

Key material is built from fixed, non-secret bytes. No real host key, no
private key and no real address appears here. The address-refusal inputs are
built at run time from documentation-only ranges (RFC 5737 for IPv4, RFC 3849
for IPv6) and a reserved name (RFC 2606 for the DNS case). Private-key header
lines are built from two pieces so that no line of this file holds a whole one.
"""

import base64
import contextlib
import hashlib
import importlib.util
import io
import os
import shutil
import stat
import struct
import tempfile
import unittest
from typing import List, Tuple
from unittest import mock

_HERE = os.path.dirname(os.path.abspath(__file__))
_SPEC = importlib.util.spec_from_file_location(
    "host_key_register", os.path.join(_HERE, "host_key_register.py"))
assert _SPEC is not None and _SPEC.loader is not None
host_key_register = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(host_key_register)

check_text = host_key_register.check_text
main = host_key_register.main

REGISTER_ON_MAIN = os.path.join(_HERE, "..", "host-key-register.txt")
ED = "ssh-ed25519"
PRIVATE_LINE = "-----BEGIN " + "OPENSSH PRIVATE KEY-----"
PUTTY_LINE = "PuTTY-User-" + "Key-File-3: " + ED
IPV4 = "%d.%d.%d.%d" % (192, 0, 2, 7)
IPV6 = "%s::%d" % ("2001:db8", 7)
DNS = "%s.%s" % ("host", "example")


def _blob(first: bytes = b"ssh-ed25519", body: bytes = bytes(range(1, 33))) -> str:
    raw = (struct.pack(">I", len(first)) + first
           + struct.pack(">I", len(body)) + body)
    return base64.b64encode(raw).decode("ascii")


KEY_ONE = _blob()
KEY_TWO = _blob(body=bytes(range(33, 65)))


def _rules(faults: List[Tuple[int, str]]) -> List[str]:
    return [rule for _, rule in faults]


def _run(argv: List[str], stdin: str = "") -> Tuple[int, str, str]:
    out, err = io.StringIO(), io.StringIO()
    with mock.patch("sys.stdin", io.StringIO(stdin)), \
            contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        rc = main(argv)
    return rc, out.getvalue(), err.getvalue()


class CheckAccepts(unittest.TestCase):
    def test_an_ed25519_line_is_accepted(self) -> None:
        self.assertEqual(check_text("edge1 %s %s\n" % (ED, KEY_ONE)), [])

    def test_the_register_as_it_is_on_main_passes(self) -> None:
        with open(REGISTER_ON_MAIN, encoding="utf-8") as handle:
            self.assertEqual(check_text(handle.read()), [])

    def test_main_check_exits_0_on_the_register_on_main(self) -> None:
        rc, _, _ = _run(["check", REGISTER_ON_MAIN])
        self.assertEqual(rc, 0)


class RefusesPrivateKeyMaterial(unittest.TestCase):
    def test_a_begin_marker_line_is_refused(self) -> None:
        rules = _rules(check_text(PRIVATE_LINE + "\n"))
        self.assertTrue(any("private key material" in r for r in rules), rules)

    def test_a_private_key_word_on_an_entry_line_is_refused(self) -> None:
        rules = _rules(check_text("edge1 %s %s PRIVATE KEY\n" % (ED, KEY_ONE)))
        self.assertTrue(any("private key material" in r for r in rules), rules)

    def test_a_marker_inside_a_comment_line_is_refused(self) -> None:
        rules = _rules(check_text("# " + PRIVATE_LINE + "\n"))
        self.assertTrue(any("private key material" in r for r in rules), rules)

    def test_the_refusal_does_not_echo_the_line(self) -> None:
        rules = " ".join(_rules(check_text(PRIVATE_LINE + "\n")))
        self.assertNotIn("OPENSSH", rules)
        self.assertNotIn("-----", rules)

    def test_a_putty_private_key_header_line_is_refused(self) -> None:
        rules = _rules(check_text(PUTTY_LINE + "\n"))
        self.assertTrue(any("private key material" in r for r in rules), rules)


class RefusesHostAddresses(unittest.TestCase):
    def test_an_ipv4_address_in_the_comment_field_is_refused(self) -> None:
        rules = _rules(check_text("edge1 %s %s root@%s\n" % (ED, KEY_ONE, IPV4)))
        self.assertTrue(any("IPv4" in r for r in rules), rules)

    def test_an_ipv6_address_on_the_line_is_refused(self) -> None:
        rules = _rules(check_text("edge1 %s %s %s\n" % (ED, KEY_ONE, IPV6)))
        self.assertTrue(any("IPv6" in r for r in rules), rules)

    def test_a_dns_name_with_a_dot_is_refused(self) -> None:
        rules = _rules(check_text("edge1 %s %s root@%s\n" % (ED, KEY_ONE, DNS)))
        self.assertTrue(any("DNS name" in r for r in rules), rules)

    def test_a_label_with_a_dot_is_refused(self) -> None:
        rules = _rules(check_text("%s %s %s\n" % (DNS, ED, KEY_ONE)))
        self.assertTrue(any("reads as an address" in r for r in rules), rules)

    def test_a_comment_line_with_an_ipv4_address_is_refused(self) -> None:
        rules = _rules(check_text("# reached at %s\n" % IPV4))
        self.assertTrue(any("IPv4" in r for r in rules), rules)

    def test_a_comment_line_with_an_ipv6_address_is_refused(self) -> None:
        rules = _rules(check_text("# reached at %s\n" % IPV6))
        self.assertTrue(any("IPv6" in r for r in rules), rules)

    def test_a_comment_line_with_a_dotted_host_name_is_refused(self) -> None:
        rules = _rules(check_text("# reached at %s\n" % DNS))
        self.assertTrue(any("DNS name" in r for r in rules), rules)

    def test_an_indented_comment_line_with_an_address_is_refused(self) -> None:
        rules = _rules(check_text("    # reached at %s\n" % IPV4))
        self.assertTrue(any("IPv4" in r for r in rules), rules)


class RefusesMalformedEntries(unittest.TestCase):
    def test_a_key_type_outside_the_closed_list_is_refused(self) -> None:
        rules = _rules(check_text("edge1 ssh-rsa %s\n" % KEY_ONE))
        self.assertTrue(any("allowed public host-key type" in r for r in rules), rules)

    def test_a_key_that_is_not_base64_is_refused(self) -> None:
        rules = _rules(check_text("edge1 %s not*base64\n" % ED))
        self.assertTrue(any("not valid base64" in r for r in rules), rules)

    def test_a_decoded_type_that_differs_from_the_declared_type_is_refused(self) -> None:
        rsa_shaped = _blob(first=b"ssh-rsa")
        rules = _rules(check_text("edge1 %s %s\n" % (ED, rsa_shaped)))
        self.assertTrue(any("does not equal the declared type" in r for r in rules), rules)

    def test_a_blob_of_the_wrong_length_is_refused(self) -> None:
        short = _blob(body=bytes(range(1, 20)))
        rules = _rules(check_text("edge1 %s %s\n" % (ED, short)))
        self.assertTrue(any("wrong length" in r for r in rules), rules)

    def test_a_fourth_field_is_refused_because_there_is_no_comment_field(self) -> None:
        rules = _rules(check_text("edge1 %s %s ops\n" % (ED, KEY_ONE)))
        self.assertTrue(any("three fields" in r for r in rules), rules)

    def test_a_fault_names_its_line_number(self) -> None:
        text = "# header\n\nedge1 %s %s\nedge2 ssh-rsa %s\n" % (ED, KEY_ONE, KEY_TWO)
        faults = check_text(text)
        self.assertEqual(faults[0][0], 4)


class RefusesDuplicates(unittest.TestCase):
    def test_a_duplicate_host_label_is_refused(self) -> None:
        text = "edge1 %s %s\nedge1 %s %s\n" % (ED, KEY_ONE, ED, KEY_TWO)
        rules = _rules(check_text(text))
        self.assertTrue(any("duplicate host label" in r for r in rules), rules)

    def test_a_duplicate_key_is_refused(self) -> None:
        text = "edge1 %s %s\ndb_t1 %s %s\n" % (ED, KEY_ONE, ED, KEY_ONE)
        rules = _rules(check_text(text))
        self.assertTrue(any("duplicate key" in r for r in rules), rules)


class FileRefusals(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir, True)

    def test_check_refuses_a_symbolic_link(self) -> None:
        target = os.path.join(self.dir, "real.txt")
        with open(target, "w", encoding="utf-8") as handle:
            handle.write("# header\n")
        link = os.path.join(self.dir, "link.txt")
        os.symlink(target, link)
        rc, _, err = _run(["check", link])
        self.assertEqual(rc, 1)
        self.assertIn("symbolic link", err)

    def test_check_refuses_a_fifo_without_blocking(self) -> None:
        fifo = os.path.join(self.dir, "pipe")
        os.mkfifo(fifo)
        rc, _, err = _run(["check", fifo])
        self.assertEqual(rc, 1)
        self.assertIn("not a regular file", err)


class RegisterCase(unittest.TestCase):
    """A scratch copy of the register's header, for the record tests to write into."""

    def setUp(self) -> None:
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.path = os.path.join(self.dir, "host-key-register.txt")
        with open(REGISTER_ON_MAIN, encoding="utf-8") as handle:
            header = handle.read()
        with open(self.path, "w", encoding="utf-8") as handle:
            handle.write(header)

    def _text(self) -> str:
        with open(self.path, encoding="utf-8") as handle:
            return handle.read()

    def _bytes(self) -> bytes:
        with open(self.path, "rb") as handle:
            return handle.read()


class RecordTests(RegisterCase):
    def test_records_one_line_and_drops_the_printed_comment(self) -> None:
        rc, _, _ = _run(["record", "edge1", "--file", self.path],
                        stdin="%s %s ops-note\n" % (ED, KEY_ONE))
        self.assertEqual(rc, 0)
        self.assertTrue(self._text().endswith("edge1 %s %s\n" % (ED, KEY_ONE)))
        self.assertEqual(check_text(self._text()), [])

    def test_the_write_is_atomic_and_leaves_no_temp_file(self) -> None:
        _run(["record", "edge1", "--file", self.path], stdin="%s %s\n" % (ED, KEY_ONE))
        self.assertEqual(sorted(os.listdir(self.dir)), ["host-key-register.txt"])

    def test_refuses_a_label_already_present(self) -> None:
        _run(["record", "edge1", "--file", self.path], stdin="%s %s\n" % (ED, KEY_ONE))
        before = self._text()
        rc, _, err = _run(["record", "edge1", "--file", self.path],
                          stdin="%s %s\n" % (ED, KEY_TWO))
        self.assertEqual(rc, 1)
        self.assertIn("duplicate host label", err)
        self.assertEqual(self._text(), before)

    def test_refuses_a_key_already_recorded_under_another_label(self) -> None:
        _run(["record", "edge1", "--file", self.path], stdin="%s %s\n" % (ED, KEY_ONE))
        rc, _, err = _run(["record", "db_t1", "--file", self.path],
                          stdin="%s %s\n" % (ED, KEY_ONE))
        self.assertEqual(rc, 1)
        self.assertIn("duplicate key", err)

    def test_refuses_private_key_material_on_stdin(self) -> None:
        before = self._text()
        rc, _, err = _run(["record", "edge1", "--file", self.path], stdin=PRIVATE_LINE + "\n")
        self.assertEqual(rc, 1)
        self.assertIn("private key material", err)
        self.assertEqual(self._text(), before)

    def test_refuses_a_putty_key_header_on_stdin(self) -> None:
        before = self._text()
        rc, _, err = _run(["record", "edge1", "--file", self.path], stdin=PUTTY_LINE + "\n")
        self.assertEqual(rc, 1)
        self.assertIn("private key material", err)
        self.assertEqual(self._text(), before)

    def test_refuses_a_host_address_in_the_printed_comment(self) -> None:
        before = self._text()
        rc, _, err = _run(["record", "edge1", "--file", self.path],
                          stdin="%s %s root@%s\n" % (ED, KEY_ONE, IPV4))
        self.assertEqual(rc, 1)
        self.assertIn("IPv4", err)
        self.assertEqual(self._text(), before)

    def test_refuses_a_label_that_reads_as_an_address(self) -> None:
        for label in ("edge.example", "app123", "Edge1", "1edge"):
            with self.subTest(label=label):
                rc, _, _ = _run(["record", label, "--file", self.path],
                                stdin="%s %s\n" % (ED, KEY_ONE))
                self.assertEqual(rc, 1)
        self.assertEqual(check_text(self._text()), [])

    def test_refuses_a_label_with_two_digit_runs_or_a_run_longer_than_two(self) -> None:
        shapes = [
            "-".join(["edge", "12", "34"]),
            "_".join(["edge", "1", "2"]),
            "".join(["edge", "1234"]),
            "-".join(["edge", "12", "34", "56", "78"]),
        ]
        before = self._text()
        for label in shapes:
            with self.subTest(label=label):
                rc, _, err = _run(["record", label, "--file", self.path],
                                  stdin="%s %s\n" % (ED, KEY_ONE))
                self.assertEqual(rc, 1)
                self.assertIn("reads as an address", err)
        self.assertEqual(self._text(), before)

    def test_refuses_more_than_one_line_on_stdin(self) -> None:
        rc, _, err = _run(["record", "edge1", "--file", self.path],
                          stdin="%s %s\n%s %s\n" % (ED, KEY_ONE, ED, KEY_TWO))
        self.assertEqual(rc, 1)
        self.assertIn("more than one line", err)

    def test_refuses_a_register_path_that_is_a_symbolic_link(self) -> None:
        link = os.path.join(self.dir, "link.txt")
        os.symlink(self.path, link)
        before = self._text()
        rc, _, err = _run(["record", "edge1", "--file", link],
                          stdin="%s %s\n" % (ED, KEY_ONE))
        self.assertEqual(rc, 1)
        self.assertIn("symbolic link", err)
        self.assertEqual(self._text(), before)


class RecordPrintsFingerprint(RegisterCase):
    def test_the_printed_fingerprint_is_the_sha256_of_the_key_blob(self) -> None:
        blob = base64.b64decode(KEY_ONE)
        digest = hashlib.sha256(blob).digest()
        expected = "SHA256:" + base64.b64encode(digest).decode("ascii").rstrip("=")
        rc, out, _ = _run(["record", "edge1", "--file", self.path],
                          stdin="%s %s ops-note\n" % (ED, KEY_ONE))
        self.assertEqual(rc, 0)
        self.assertEqual(out, "recorded edge1 %s\n" % expected)


class DefaultRegisterPath(RegisterCase):
    """The default register is found beside the script, and the test points that
    lookup at a scratch directory so the real register is never written."""

    def setUp(self) -> None:
        super().setUp()
        self.scripts = os.path.join(self.dir, "scripts")
        os.mkdir(self.scripts)
        self.default_path = os.path.join(self.dir, "host-key-register.txt")
        os.replace(self.path, self.default_path)
        self.path = self.default_path

    def test_record_without_a_file_writes_the_register_beside_the_scripts(self) -> None:
        with mock.patch.object(host_key_register, "_SCRIPT_DIR", self.scripts):
            rc, out, _ = _run(["record", "edge1"], stdin="%s %s\n" % (ED, KEY_ONE))
        self.assertEqual(rc, 0)
        self.assertIn("recorded edge1 SHA256:", out)
        self.assertTrue(self._text().endswith("edge1 %s %s\n" % (ED, KEY_ONE)))

    def test_check_without_a_file_reads_the_register_beside_the_scripts(self) -> None:
        with mock.patch.object(host_key_register, "_SCRIPT_DIR", self.scripts):
            rc, out, _ = _run(["check"])
        self.assertEqual(rc, 0)
        self.assertEqual(out, "ok: %s\n" % self.default_path)


class ReachedThroughTheCatchAll(RegisterCase):
    def test_an_unexpected_exception_exits_nonzero_and_prints_only_its_type(self) -> None:
        before = self._bytes()
        with mock.patch.object(host_key_register, "check_text",
                               side_effect=RuntimeError("SECRET-DETAIL-7")):
            rc, _, err = _run(["check", self.path])
        self.assertEqual(rc, 1)
        self.assertIn("RuntimeError", err)
        self.assertNotIn("SECRET-DETAIL-7", err)
        self.assertEqual(self._bytes(), before)


class AtomicWrite(RegisterCase):
    def test_a_failed_rename_leaves_the_register_unchanged_and_no_temp_file(self) -> None:
        before = self._bytes()
        with mock.patch.object(host_key_register.os, "replace",
                               side_effect=OSError("rename refused")):
            rc, _, err = _run(["record", "edge1", "--file", self.path],
                              stdin="%s %s\n" % (ED, KEY_ONE))
        self.assertEqual(rc, 1)
        self.assertIn("OSError", err)
        self.assertEqual(self._bytes(), before)
        self.assertEqual(sorted(os.listdir(self.dir)), ["host-key-register.txt"])


class PreservesMode(RegisterCase):
    def test_the_file_mode_is_kept_across_a_record(self) -> None:
        os.chmod(self.path, 0o640)
        rc, _, _ = _run(["record", "edge1", "--file", self.path],
                        stdin="%s %s\n" % (ED, KEY_ONE))
        self.assertEqual(rc, 0)
        self.assertEqual(stat.S_IMODE(os.stat(self.path).st_mode), 0o640)


class StdinLimits(RegisterCase):
    def test_stdin_longer_than_the_limit_is_refused_and_the_register_is_unchanged(self) -> None:
        before = self._bytes()
        rc, _, err = _run(["record", "edge1", "--file", self.path], stdin="a" * 5000)
        self.assertEqual(rc, 1)
        self.assertIn("longer than the 4096-character limit", err)
        self.assertEqual(self._bytes(), before)

    def test_empty_stdin_is_refused_and_the_register_is_unchanged(self) -> None:
        before = self._bytes()
        rc, _, err = _run(["record", "edge1", "--file", self.path], stdin="")
        self.assertEqual(rc, 1)
        self.assertIn("holds no key line", err)
        self.assertEqual(self._bytes(), before)

    def test_a_wrong_number_of_fields_is_refused_and_the_register_is_unchanged(self) -> None:
        before = self._bytes()
        for line in ("%s" % ED, "%s %s a b" % (ED, KEY_ONE)):
            with self.subTest(line_fields=len(line.split())):
                rc, _, err = _run(["record", "edge1", "--file", self.path],
                                  stdin=line + "\n")
                self.assertEqual(rc, 1)
                self.assertIn("must be 'type base64key'", err)
        self.assertEqual(self._bytes(), before)


class RegisterBytes(RegisterCase):
    def test_a_register_that_is_not_utf8_is_refused_and_left_unchanged(self) -> None:
        with open(self.path, "wb") as handle:
            handle.write(b"edge0 \xff\xfe\n")
        before = self._bytes()
        rc, _, err = _run(["record", "edge1", "--file", self.path],
                          stdin="%s %s\n" % (ED, KEY_ONE))
        self.assertEqual(rc, 1)
        self.assertIn("not UTF-8 text", err)
        self.assertEqual(self._bytes(), before)

    def test_a_register_that_already_fails_check_is_refused_and_left_unchanged(self) -> None:
        with open(self.path, "a", encoding="utf-8") as handle:
            handle.write("edge0 ssh-rsa %s\n" % KEY_TWO)
        before = self._bytes()
        rc, _, err = _run(["record", "edge1", "--file", self.path],
                          stdin="%s %s\n" % (ED, KEY_ONE))
        self.assertEqual(rc, 1)
        self.assertIn("already fails check", err)
        self.assertEqual(self._bytes(), before)

    def test_a_register_that_cannot_be_opened_is_refused_and_not_created(self) -> None:
        missing = os.path.join(self.dir, "absent.txt")
        rc, _, err = _run(["record", "edge1", "--file", missing],
                          stdin="%s %s\n" % (ED, KEY_ONE))
        self.assertEqual(rc, 1)
        self.assertIn("cannot be opened", err)
        self.assertFalse(os.path.exists(missing))


class DirectorySyncAfterRename(RegisterCase):
    def test_a_failed_directory_sync_after_the_rename_warns_and_exits_0(self) -> None:
        with mock.patch.object(host_key_register, "_sync_directory",
                               side_effect=OSError("sync refused")):
            rc, out, err = _run(["record", "edge1", "--file", self.path],
                                stdin="%s %s\n" % (ED, KEY_ONE))
        self.assertEqual(rc, 0)
        self.assertIn("recorded edge1 SHA256:", out)
        self.assertIn("could not be synced", err)
        self.assertTrue(self._text().endswith("edge1 %s %s\n" % (ED, KEY_ONE)))


if __name__ == "__main__":
    unittest.main()

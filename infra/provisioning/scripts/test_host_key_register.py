"""Unit tests for host_key_register.py.

The tool is loaded by path, as the sibling guard tests load their hyphenated
scripts, so this file runs the same way under discover and by file path.

Key material is built from fixed, non-secret bytes. No real host key, no
private key and no real address appears here. The address-refusal inputs are
built at run time from documentation-only ranges (RFC 5737 for IPv4, RFC 3849
for IPv6) and a reserved name (RFC 2606 for the DNS case).
"""

import base64
import contextlib
import importlib.util
import io
import os
import shutil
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
PRIVATE_LINE = "-----BEGIN OPENSSH PRIVATE KEY-----"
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


class RecordTests(unittest.TestCase):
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

    def test_records_one_line_and_drops_the_printed_comment(self) -> None:
        rc, out, _ = _run(["record", self.path, "--label", "edge1"],
                          stdin="%s %s ops-note\n" % (ED, KEY_ONE))
        self.assertEqual(rc, 0)
        self.assertTrue(self._text().endswith("edge1 %s %s\n" % (ED, KEY_ONE)))
        self.assertEqual(check_text(self._text()), [])

    def test_the_write_is_atomic_and_leaves_no_temp_file(self) -> None:
        _run(["record", self.path, "--label", "edge1"],
             stdin="%s %s\n" % (ED, KEY_ONE))
        self.assertEqual(sorted(os.listdir(self.dir)), ["host-key-register.txt"])

    def test_refuses_a_label_already_present(self) -> None:
        _run(["record", self.path, "--label", "edge1"], stdin="%s %s\n" % (ED, KEY_ONE))
        before = self._text()
        rc, _, err = _run(["record", self.path, "--label", "edge1"],
                          stdin="%s %s\n" % (ED, KEY_TWO))
        self.assertEqual(rc, 1)
        self.assertIn("duplicate host label", err)
        self.assertEqual(self._text(), before)

    def test_refuses_a_key_already_recorded_under_another_label(self) -> None:
        _run(["record", self.path, "--label", "edge1"], stdin="%s %s\n" % (ED, KEY_ONE))
        rc, _, err = _run(["record", self.path, "--label", "db_t1"],
                          stdin="%s %s\n" % (ED, KEY_ONE))
        self.assertEqual(rc, 1)
        self.assertIn("duplicate key", err)

    def test_refuses_private_key_material_on_stdin(self) -> None:
        before = self._text()
        rc, _, err = _run(["record", self.path, "--label", "edge1"], stdin=PRIVATE_LINE + "\n")
        self.assertEqual(rc, 1)
        self.assertIn("private key material", err)
        self.assertEqual(self._text(), before)

    def test_refuses_a_host_address_in_the_printed_comment(self) -> None:
        before = self._text()
        rc, _, err = _run(["record", self.path, "--label", "edge1"],
                          stdin="%s %s root@%s\n" % (ED, KEY_ONE, IPV4))
        self.assertEqual(rc, 1)
        self.assertIn("IPv4", err)
        self.assertEqual(self._text(), before)

    def test_refuses_a_label_that_reads_as_an_address(self) -> None:
        for label in ("edge.example", "app123", "Edge1", "1edge"):
            with self.subTest(label=label):
                rc, _, _ = _run(["record", self.path, "--label", label],
                                stdin="%s %s\n" % (ED, KEY_ONE))
                self.assertEqual(rc, 1)
        self.assertEqual(check_text(self._text()), [])

    def test_refuses_more_than_one_line_on_stdin(self) -> None:
        rc, _, err = _run(["record", self.path, "--label", "edge1"],
                          stdin="%s %s\n%s %s\n" % (ED, KEY_ONE, ED, KEY_TWO))
        self.assertEqual(rc, 1)
        self.assertIn("more than one line", err)

    def test_refuses_a_register_path_that_is_a_symbolic_link(self) -> None:
        link = os.path.join(self.dir, "link.txt")
        os.symlink(self.path, link)
        before = self._text()
        rc, _, err = _run(["record", link, "--label", "edge1"],
                          stdin="%s %s\n" % (ED, KEY_ONE))
        self.assertEqual(rc, 1)
        self.assertIn("symbolic link", err)
        self.assertEqual(self._text(), before)


if __name__ == "__main__":
    unittest.main()

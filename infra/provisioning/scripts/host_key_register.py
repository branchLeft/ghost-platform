#!/usr/bin/env python3
"""Check and record the host-key register, infra/provisioning/host-key-register.txt.

The register holds each estate host's SSH public host key, one line per host
role, in the format its header gives: `role type base64key`. This tool is the
checker every edit must pass, and the one way a new key is recorded. It refuses
private key material, any host address, and any malformed or duplicate line.
Each refusal names the line number and the rule. It never prints a line's
content: a refused line may be exactly the thing that must not be echoed.

    check [FILE]                  exit 0 only if every line is in the format
    record ROLE [--file FILE]     read one public key line on stdin, append it,
                                  and print 'recorded ROLE SHA256:...', the
                                  fingerprint that ssh-keygen -lf prints

FILE defaults to the register beside this script's directory.
"""

from __future__ import annotations

import argparse
import base64
import binascii
import errno
import hashlib
import os
import re
import stat
import struct
import sys
import tempfile
from typing import Dict, List, Optional, Sequence, Tuple

# The header of the register names ssh-ed25519 as its key type and no other, so
# that is the closed list. A new type is a reviewed edit to this table. The value
# is the exact length of the public key blob for that type: for ssh-ed25519 it
# is a 4-byte length and the 11-byte name, then a 4-byte length and the 32 key bytes.
EXPECTED_BLOB_LEN: Dict[str, int] = {
    "ssh-ed25519": 4 + 11 + 4 + 32,
}

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REGISTER_NAME = "host-key-register.txt"

_PRIVATE_RE = re.compile(r"-----BEGIN|PRIVATE\s+KEY", re.IGNORECASE)
# The PuTTY key-file header, matched as tools/key_inventory.py matches it: at the
# start of a line.
_PUTTY_RE = re.compile(r"^PuTTY-User-Key-File-\d")
_IPV4_RE = re.compile(r"\b\d{1,3}(?:\.\d{1,3}){3}\b")
_IPV6_RE = re.compile(
    r"(?<![0-9A-Za-z])(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?![0-9A-Za-z])")
_DNS_RE = re.compile(
    r"(?<![A-Za-z0-9-])[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?![A-Za-z0-9-])")
_LABEL_RE = re.compile(r"[a-z][a-z0-9_-]{0,31}")
# A role holds at most one run of digits, and a run is at most two digits long.
# Longer or repeated runs read as an address octet or an address-shaped name.
_DIGIT_RUN_RE = re.compile(r"[0-9]+")
_MAX_STDIN = 4096

# (line number, rule). Line 0 means the whole file or stdin.
Fault = Tuple[int, str]


class Refusal(Exception):
    """A refusal whose text is safe to print: it names a rule, never the input."""


def default_register() -> str:
    """The register beside this script's directory, resolved at call time."""
    return os.path.normpath(os.path.join(_SCRIPT_DIR, os.pardir, REGISTER_NAME))


def _private_faults(line: str) -> List[str]:
    if _PRIVATE_RE.search(line) or _PUTTY_RE.search(line):
        return ["line holds private key material (a BEGIN marker, a PRIVATE KEY word "
                "or a PuTTY key-file header)"]
    return []


def _address_faults(line: str) -> List[str]:
    faults: List[str] = []
    if _IPV4_RE.search(line):
        faults.append("line holds an IPv4 address")
    if _IPV6_RE.search(line):
        faults.append("line holds an IPv6 address")
    if _DNS_RE.search(line):
        faults.append("line holds a DNS name with a dot")
    return faults


def _digit_shape_bad(label: str) -> bool:
    runs = _DIGIT_RUN_RE.findall(label)
    return len(runs) > 1 or any(len(run) > 2 for run in runs)


def _label_faults(label: str) -> List[str]:
    if "." in label or ":" in label or _digit_shape_bad(label):
        return ["label reads as an address (a dot, a colon, more than one run of digits, "
                "or a run of more than two digits); a host is named by its role"]
    if _LABEL_RE.fullmatch(label) is None:
        return ["label must start with a lowercase letter and hold only lowercase "
                "letters, digits, '_' or '-'"]
    return []


def _decode_key(key_b64: str) -> Optional[Tuple[str, bytes]]:
    """The blob's first string field and the whole blob, or None if the text is
    not base64 of an SSH public key blob."""
    try:
        blob = base64.b64decode(key_b64, validate=True)
    except (binascii.Error, ValueError):
        return None
    if len(blob) < 4:
        return None
    (length,) = struct.unpack(">I", blob[:4])
    if length == 0 or length > len(blob) - 4:
        return None
    try:
        first = blob[4:4 + length].decode("ascii")
    except UnicodeDecodeError:
        return None
    return first, blob


def _fingerprint(blob: bytes) -> str:
    """The fingerprint ssh-keygen -lf prints: SHA-256 of the blob, base64 without padding."""
    digest = hashlib.sha256(blob).digest()
    return "SHA256:" + base64.b64encode(digest).decode("ascii").rstrip("=")


def _key_faults(key_type: str, key_b64: str) -> List[str]:
    if key_type not in EXPECTED_BLOB_LEN:
        return ["key type is not an allowed public host-key type (allowed: %s)"
                % ", ".join(sorted(EXPECTED_BLOB_LEN))]
    decoded = _decode_key(key_b64)
    if decoded is None:
        return ["key is not valid base64 of an SSH public key blob"]
    first, blob = decoded
    if first != key_type:
        return ["decoded key type does not equal the declared type"]
    if len(blob) != EXPECTED_BLOB_LEN[key_type]:
        return ["key blob has the wrong length for its type"]
    return []


def _entry_faults(line: str) -> List[str]:
    """Faults in one entry line. Address checks run over the whole line, so a
    host address in the key's comment field is refused as well."""
    faults = _address_faults(line)
    fields = line.split()
    if len(fields) != 3:
        faults.append("line is not 'role type base64key': it must have exactly three "
                      "fields, and the format has no comment field")
        return faults
    label, key_type, key_b64 = fields
    faults.extend(_label_faults(label))
    faults.extend(_key_faults(key_type, key_b64))
    return faults


def check_text(text: str) -> List[Fault]:
    """Every fault in the register's text, in line order. Empty when it passes."""
    faults: List[Fault] = []
    labels: Dict[str, int] = {}
    keys: Dict[str, int] = {}
    for number, line in enumerate(text.splitlines(), start=1):
        # Private key material is refused on any line, comments included.
        for rule in _private_faults(line):
            faults.append((number, rule))
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            # A comment is not an entry, but it is held to the same address rule.
            for rule in _address_faults(line):
                faults.append((number, rule))
            continue
        for rule in _entry_faults(line):
            faults.append((number, rule))
        fields = line.split()
        if len(fields) != 3:
            continue
        label, key_b64 = fields[0], fields[2]
        if label in labels:
            faults.append((number, "duplicate host label (first on line %d)" % labels[label]))
        else:
            labels[label] = number
        if key_b64 in keys:
            faults.append((number, "duplicate key (first on line %d)" % keys[key_b64]))
        else:
            keys[key_b64] = number
    return faults


def _read_register(path: str) -> Tuple[str, int]:
    """The register's text and its mode. A symbolic link is refused at open time:
    O_NOFOLLOW makes the open fail on one. O_NONBLOCK stops a FIFO from waiting
    for a writer, and the fstat then refuses anything that is not a regular file."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise Refusal("FILE is a symbolic link, and links are refused")
        raise Refusal("FILE cannot be opened: %s" % exc.strerror)
    with os.fdopen(fd, "rb") as handle:
        mode = os.fstat(handle.fileno()).st_mode
        if not stat.S_ISREG(mode):
            raise Refusal("FILE is not a regular file")
        data = handle.read()
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        raise Refusal("FILE is not UTF-8 text")
    return text, stat.S_IMODE(mode)


def _write_atomic(path: str, text: str, mode: int) -> None:
    """Write a temporary file beside the register, fsync it, then rename it over
    the register. A reader sees the old register or the new one, never part of
    either."""
    directory = os.path.dirname(os.path.abspath(path))
    fd, tmp_path = tempfile.mkstemp(dir=directory, prefix=".host-key-register-",
                                    suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp_path, mode)
        os.replace(tmp_path, path)
    except BaseException:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def _sync_directory(directory: str) -> None:
    """Make the rename durable. Runs after the register is already in place."""
    dir_fd = os.open(directory, os.O_RDONLY)
    try:
        os.fsync(dir_fd)
    finally:
        os.close(dir_fd)


def check(path: str) -> int:
    text, _ = _read_register(path)
    faults = check_text(text)
    for number, rule in faults:
        print("%s:%d: refused: %s" % (path, number, rule), file=sys.stderr)
    if faults:
        return 1
    print("ok: %s" % path)
    return 0


def record(path: str, role: str) -> int:
    text, mode = _read_register(path)
    if check_text(text):
        raise Refusal("the register already fails check; fix it by a reviewed edit first")
    label_faults = _label_faults(role)
    if label_faults:
        raise Refusal("; ".join(label_faults))

    raw = sys.stdin.read(_MAX_STDIN + 1)
    if len(raw) > _MAX_STDIN:
        raise Refusal("stdin is longer than the %d-character limit" % _MAX_STDIN)
    body = raw[:-1] if raw.endswith("\n") else raw
    if "\n" in body or "\r" in body:
        raise Refusal("stdin holds more than one line")
    if not body.strip():
        raise Refusal("stdin holds no key line")
    line_faults = _private_faults(body) + _address_faults(body)
    if line_faults:
        raise Refusal("; ".join(line_faults))
    # A host's printed public key may carry a comment field. The register has no
    # comment field, so a comment with no address in it is dropped.
    fields = body.split()
    if len(fields) not in (2, 3):
        raise Refusal("stdin line must be 'type base64key', with an optional comment "
                      "that is dropped")
    key_type, key_b64 = fields[0], fields[1]
    key_faults = _key_faults(key_type, key_b64)
    if key_faults:
        raise Refusal("; ".join(key_faults))
    decoded = _decode_key(key_b64)
    if decoded is None:
        raise Refusal("key is not valid base64 of an SSH public key blob")
    _, blob = decoded

    prefix = text if (text == "" or text.endswith("\n")) else text + "\n"
    candidate = "%s%s %s %s\n" % (prefix, role, key_type, key_b64)
    candidate_faults = check_text(candidate)
    if candidate_faults:
        raise Refusal("; ".join("line %d: %s" % fault for fault in candidate_faults))

    _write_atomic(path, candidate, mode)
    print("recorded %s %s" % (role, _fingerprint(blob)))
    try:
        _sync_directory(os.path.dirname(os.path.abspath(path)))
    except OSError:
        # The key is already in place; only its durability across a crash is unconfirmed.
        print("warning: the directory could not be synced; the key is written",
              file=sys.stderr)
    return 0


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Check or record infra/provisioning/host-key-register.txt. "
                    "A refusal names the line number and the rule, never the line.")
    verbs = parser.add_subparsers(dest="verb", required=True)
    check_parser = verbs.add_parser("check", help="refuse any line not in the register format")
    check_parser.add_argument("file", nargs="?", default=None)
    record_parser = verbs.add_parser(
        "record", help="append one public key read from stdin, under ROLE")
    record_parser.add_argument("role")
    record_parser.add_argument("--file", default=None)
    args = parser.parse_args(argv)
    verb: str = args.verb
    try:
        if verb == "check":
            file_arg: Optional[str] = args.file
            return check(file_arg if file_arg is not None else default_register())
        role_arg: str = args.role
        file_opt: Optional[str] = args.file
        return record(file_opt if file_opt is not None else default_register(), role_arg)
    except Refusal as refusal:
        print("refused: %s" % refusal, file=sys.stderr)
        return 1
    except Exception as exc:  # Fail closed. Print the type only: a traceback could echo input.
        print("refused: internal error (%s)" % type(exc).__name__, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())

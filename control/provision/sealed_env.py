#!/usr/bin/env python3
"""Move backup-storage keys onto a host encrypted to that host's own age key.

Why: Hetzner creates S3 credentials only in its Cloud Console (infra/tenant/
README.md), so a person makes each key there. That person then seals the
filled-in env text to the host's public age recipient, and only that host's
private age identity can open it. The key never travels in clear, and no
secret is written into a repository, a log or a variable.

Steps, all in this module:
  seal    -- on the person's machine: check the text has exactly the names in
             the example file, none empty or still a placeholder, then encrypt
             it to the host recipient. The text goes to age on stdin, never
             on argv.
  install -- on the host: decrypt with the host identity, run the same checks,
             and write the env file mode 0600 atomically. Nothing is written
             when any check fails. Only names are ever printed, never values.

Not automated, and why: minting the keys (console only, IAC-1 kind: vendor
console). The public recipient is the host's own, from its age key.
"""

from __future__ import annotations

import argparse
import os
import pathlib
import re
import subprocess
import sys
from collections.abc import Callable, Sequence

Runner = Callable[..., subprocess.CompletedProcess[bytes]]

# A native age X25519 recipient: `age1` then 58 bech32 characters.
AGE_RECIPIENT = re.compile(r"\Aage1[a-z0-9]{58}\Z")
ENV_LINE = re.compile(r"\A([A-Z][A-Z0-9_]*)=(.*)\Z")


class SealError(Exception):
    """The env text or recipient is not safe to seal or install."""


def example_values(example_text: str) -> dict[str, str]:
    """Name -> placeholder value, read from a `control/provision/*.env.example`."""
    names: dict[str, str] = {}
    for raw in example_text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        match = ENV_LINE.match(line)
        if match is None:
            raise SealError(f"example line is not NAME=value: {line.split('=')[0]!r}")
        names[match.group(1)] = match.group(2)
    return names


def env_problems(text: str, example: dict[str, str]) -> list[str]:
    """Problems with an env text, naming keys only, never values."""
    problems: list[str] = []
    seen: dict[str, int] = {}
    for number, raw in enumerate(text.splitlines(), start=1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        match = ENV_LINE.match(line)
        if match is None:
            problems.append(f"line {number}: not NAME=value")
            continue
        name, value = match.group(1), match.group(2)
        if name in seen:
            problems.append(f"{name} is set on line {seen[name]} and again on line {number}")
            continue
        seen[name] = number
        if name not in example:
            problems.append(f"{name} is not a name the example file lists")
        elif value == "":
            problems.append(f"{name} is empty")
        elif value == example[name]:
            problems.append(f"{name} still holds the example placeholder")
    for name in example:
        if name not in seen:
            problems.append(f"{name} is missing")
    return problems


def seal(plain: str, example: dict[str, str], recipient: str, run: Runner) -> bytes:
    """Encrypt the checked env text to one host recipient. Returns ciphertext."""
    if AGE_RECIPIENT.match(recipient) is None:
        raise SealError("the recipient is not one age public key")
    problems = env_problems(plain, example)
    if problems:
        raise SealError("; ".join(problems))
    result = run(
        ["age", "--encrypt", "--recipient", recipient],
        input=plain.encode(),
        capture_output=True,
        check=False,
    )
    if result.returncode != 0:
        raise SealError("age refused to encrypt; no ciphertext was produced")
    return bytes(result.stdout)


def install(
    ciphertext: bytes,
    identity: pathlib.Path,
    example: dict[str, str],
    dest: pathlib.Path,
    run: Runner,
) -> list[str]:
    """Decrypt on the host, check, and write `dest` mode 0600. Returns names."""
    result = run(
        ["age", "--decrypt", "--identity", str(identity)],
        input=ciphertext,
        capture_output=True,
        check=False,
    )
    if result.returncode != 0:
        raise SealError("age could not open the ciphertext with this host's identity")
    plain = bytes(result.stdout).decode()
    problems = env_problems(plain, example)
    if problems:
        raise SealError("; ".join(problems))
    tmp = dest.with_name(dest.name + ".tmp")
    if tmp.exists():
        tmp.unlink()
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as handle:
        handle.write(plain)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp, dest)
    return sorted(example)


def main(argv: Sequence[str] | None = None, *, run: Runner = subprocess.run) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    s = sub.add_parser("seal", help="encrypt a checked env text to a host recipient")
    s.add_argument("--example", type=pathlib.Path, required=True)
    s.add_argument("--recipient", required=True)
    s.add_argument("--plain-file", type=pathlib.Path, required=True)
    s.add_argument("--out", type=pathlib.Path, required=True)
    i = sub.add_parser("install", help="decrypt on the host and install the env file")
    i.add_argument("--example", type=pathlib.Path, required=True)
    i.add_argument("--identity", type=pathlib.Path, required=True)
    i.add_argument("--cipher-file", type=pathlib.Path, required=True)
    i.add_argument("--dest", type=pathlib.Path, required=True)
    args = parser.parse_args(argv)
    example = example_values(args.example.read_text())
    try:
        if args.command == "seal":
            sealed = seal(args.plain_file.read_text(), example, args.recipient, run)
            args.out.write_bytes(sealed)
            print(f"sealed {len(example)} names to {args.out}")
        else:
            names = install(args.cipher_file.read_bytes(), args.identity, example, args.dest, run)
            print(f"installed {len(names)} names to {args.dest}")
    except SealError as error:
        print(f"refused: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""Proof stand-in for the container runtime, installed as /usr/local/bin/docker.

This container has no Docker daemon and no images, so the slot wrapper's two
runtime calls cannot run for real here. This answers exactly those:

- `docker volume create <name>`: the volume exists afterwards with a `_data`
  directory laid out as Docker's local driver lays it out, so the wrapper can
  give it the slot's uid.
- `docker compose ... exec -T mail-spool node dist/cli.js register ...`: the
  mail spool's register. It prints a credential key as its last line, the shape
  the wrapper parses (43 URL-safe characters).
- `docker ps -q --no-trunc --filter label=com.docker.compose.project=<project>`
  and `docker stop <id>`, a reset's: a "running container" is a file under
  `RUNNING`, named by its id and holding its project; stopping it removes it.

Any other call exits 1 with a message on stderr, so a start that reaches a call
this stand-in does not model fails loudly rather than passing silently.
"""

import re
import secrets
import sys
from pathlib import Path

VOLUME_ROOT = Path("/var/lib/docker/volumes")
VOLUME_NAME = re.compile(r"ghost-[a-z0-9-]+")
RUNNING = Path("/run/branchleft/docker-stand-in")
PROJECT_FILTER = "label=com.docker.compose.project="
KEY_BYTES = 32  # token_urlsafe(32) is 43 characters, the wrapper's key shape


def main(argv: list[str]) -> int:
    if len(argv) == 4 and argv[1:3] == ["volume", "create"]:
        name = argv[3]
        if VOLUME_NAME.fullmatch(name) is None:
            print(f"Error: unsupported volume name {name!r}", file=sys.stderr)
            return 1
        (VOLUME_ROOT / name / "_data").mkdir(parents=True, exist_ok=True)
        print(name)
        return 0
    if len(argv) > 1 and argv[1] == "compose" and "register" in argv:
        print(secrets.token_urlsafe(KEY_BYTES))
        return 0
    if argv[1:4] == ["ps", "-q", "--no-trunc"] and argv[-1].startswith(PROJECT_FILTER):
        project = argv[-1][len(PROJECT_FILTER) :]
        for each in sorted(RUNNING.glob("*")):
            if each.read_text().strip() == project:
                print(each.name)
        return 0
    if len(argv) == 3 and argv[1] == "stop":
        (RUNNING / argv[2]).unlink()
        return 0
    print(f"docker stand-in: no model for {argv[1:]!r}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

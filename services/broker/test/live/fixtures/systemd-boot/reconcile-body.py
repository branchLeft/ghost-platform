#!/usr/bin/env python3
"""Prints the raw JSON body of a `POST /reconcile` that starts one never-used demo slot.

Usage: reconcile-body.py <slot>   (a slot literal 0 to 6; no trailing newline)

The uid and ports are the broker's own allocation for the slot, from its config
defaults (uid base 30001, app port base 9300 with a and b on adjacent ports,
health port base 10100): the broker refuses a descriptor that disagrees with them.
The descriptor is a demo's, valid under render-core's own rules for the proof's
zones. The owner address is a reserved example address, not a person.
"""

import json
import sys

UID_BASE = 30001
APP_PORT_BASE = 9300
HEALTH_PORT_BASE = 10100
DEMO_ZONE = "trypublicpress.co.uk"
SLOT_LITERALS = tuple(str(n) for n in range(7))


def descriptor(slot: int) -> dict[str, object]:
    sub = f"proof-start-{slot}"
    port_a = APP_PORT_BASE + 2 * slot
    return {
        "version": 1,
        "kind": "demo",
        "slug": f"demo-{slot}",
        "siteUrl": f"https://{sub}.{DEMO_ZONE}",
        "image": "ghcr.io/branchleft/ghost-tenant@sha256:" + "a" * 64,
        "ownerEmail": "owner@example.com",
        "uid": UID_BASE + slot,
        "ports": {"a": port_a, "b": port_a + 1, "health": HEALTH_PORT_BASE + slot},
        "appHostIp": "10.20.1.50",
        "database": {"kind": "sqlite", "path": f"/data/demo-{slot}/ghost.db"},
        "media": {
            "kind": "local",
            "path": f"/data/demo-{slot}/content",
            "resize": False,
            "srcsets": False,
        },
        "transport": {"kind": "queue", "path": f"/var/spool/demo-{slot}"},
        "mail": {
            "enabled": True,
            "ceiling": 20,
            "estateCeiling": 500,
            "identity": {"kind": "demo", "localPart": f"demo-{slot}"},
        },
        "hostname": {"kind": "ours", "sub": sub, "gated": True},
        "gate": {
            "kind": "passphrase",
            "argon2idHash": "$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA",
        },
        "backup": {"kind": "none"},
        "codeInjection": {"kind": "blocked"},
        "breakGlass": {"kind": "disabled"},
        "limits": {"membersCap": 50, "staffCap": 1},
        "caps": {"cpus": "1.0", "cpuShares": 512, "pidsLimit": 256, "nofile": 4096},
        "safety": {"near": True, "exact": True},
        "expiresAt": "2030-01-01T00:00:00.000Z",
    }


def main(argv: list[str]) -> int:
    if len(argv) != 2 or argv[1] not in SLOT_LITERALS:
        print("usage: reconcile-body.py <slot 0-6>", file=sys.stderr)
        return 2
    slot = int(argv[1])
    body = {"slot": argv[1], "descriptor": descriptor(slot)}
    sys.stdout.write(json.dumps(body, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

#!/usr/bin/env python3
"""Prove, against a real Docker daemon, the two drain-network facts the mail
spool depends on, with the rendered Compose file and the fixed ipam pool.

1. `docker compose config` accepts the rendered spool file (static ipam and
   the drain service's fixed ipv4_address) under a dummy token.
2. A drain network that exists with a pool OTHER than the fixed one (Docker
   auto-assigns a pool when none is given, so this is the real old state) is
   removed and recreated with the fixed pool: the new network reports exactly
   the fixed subnet and gateway and no extra pool keys.

Not proven here: that `docker compose up` recreates an existing network in
place. Compose 5.6.1 reuses a network it did not create (it warns "exists but
was not created by compose") rather than re-pooling it, so the drain procedure
must remove the old network before it runs Compose.

Usage: mail-spool-drain-network-proof.py <rendered-compose-file> <network-name>
       <subnet> <gateway> <bridge-name>

Exit 0 when both hold; a non-zero exit names the step that failed.
Needs the docker CLI and a running daemon. Never touches a host: CI only.
"""

from __future__ import annotations

import io
import ipaddress
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
from typing import Sequence


def run(
    argv: Sequence[str], *, env: dict[str, str] | None = None
) -> subprocess.CompletedProcess[str]:
    """Run one command from an argv list. Never a shell."""
    return subprocess.run(
        list(argv), capture_output=True, text=True, check=False, env=env
    )


def fail(step: str, detail: str) -> int:
    sys.stderr.write(f"FAIL {step}: {detail}\n")
    return 1


def compose_accepts(compose_file: str) -> str | None:
    """Return None when `docker compose config` accepts the file, else the error."""
    env = dict(os.environ)
    env.setdefault("SHIM_DRAIN_TOKEN", "ci-dummy-token-not-a-secret")
    env.setdefault("SHIM_DRAIN_TOKEN_SHA256", "ci-dummy-hash-not-a-secret")
    done = run(["docker", "compose", "-f", compose_file, "config", "--quiet"], env=env)
    if done.returncode != 0:
        return done.stderr.strip() or f"exit {done.returncode}"
    return None


def pool_of(network: str) -> dict[str, object] | None:
    """The network's ipam pool as Docker reports it, or None when it has none."""
    done = run(["docker", "network", "inspect", network])
    if done.returncode != 0:
        return None
    body = json.loads(done.stdout)
    configs = body[0].get("IPAM", {}).get("Config") or []
    return configs[0] if configs else None


def pool_conflict(old: dict[str, object] | None, subnet: str) -> str | None:
    """None when the old network's pool is not the fixed one, else why the proof cannot start."""
    if old is not None and old.get("Subnet") == subnet:
        return f"the old network already reports the fixed subnet {subnet}; recreating it proves nothing"
    return None


def remove(network: str) -> subprocess.CompletedProcess[str]:
    return run(["docker", "network", "rm", network])


def create_old_and_recreate(
    network: str, subnet: str, gateway: str, bridge: str
) -> int:
    # Step 2: an existing drain network with the pool Docker auto-assigns when
    # no --subnet is given. That pool must not be the fixed one.
    made = run(["docker", "network", "create", "--driver", "bridge", network])
    if made.returncode != 0:
        return fail("create-old", made.stderr.strip())
    old = pool_of(network)
    conflict = pool_conflict(old, subnet)
    if conflict is not None:
        return fail("create-old", conflict)
    print(
        f"PASS create-old: the old drain network reports {old or 'no pool'}, not {subnet}"
    )

    # Step 3: recreate it with the fixed pool and the host bridge name.
    removed = remove(network)
    if removed.returncode != 0:
        return fail("recreate-remove", removed.stderr.strip())
    recreated = run(
        [
            "docker",
            "network",
            "create",
            "--driver",
            "bridge",
            "--subnet",
            subnet,
            "--gateway",
            gateway,
            "--opt",
            f"com.docker.network.bridge.name={bridge}",
            "--opt",
            "com.docker.network.bridge.enable_ip_masquerade=false",
            network,
        ]
    )
    if recreated.returncode != 0:
        return fail("recreate-create", recreated.stderr.strip())

    # Step 4: the recreated pool is exactly the fixed subnet and gateway.
    pool = pool_of(network)
    if pool is None:
        return fail("recreate-pool", "the recreated network reports no pool")
    if set(pool) - {"Subnet", "Gateway"}:
        return fail(
            "recreate-pool",
            f"extra pool keys reported: {sorted(set(pool) - {'Subnet', 'Gateway'})}",
        )
    if pool.get("Subnet") != subnet or pool.get("Gateway") != gateway:
        return fail(
            "recreate-pool", f"pool is {pool}, want subnet {subnet} gateway {gateway}"
        )
    print(
        f"PASS recreate-pool: {network} recreated with exactly {subnet} via {gateway}"
    )
    return 0


def prove_recreate(network: str, subnet: str, gateway: str, bridge: str) -> int:
    """Steps 2-4 on a scratch network; the network is removed whatever the outcome."""
    remove(network)
    try:
        return create_old_and_recreate(network, subnet, gateway, bridge)
    finally:
        remove(network)


CUSTOMER_FILE = "mail-spool-compose.appt1.yml"
CUSTOMER_FIRST_UID = 30000
CUSTOMER_COUNT = 64
CUSTOMER_BASE = "10.231.204.0"
CUSTOMER_PROJECT = "mail-spool"
CUSTOMER_VOLUME = "branchleft-mail-spool-data"
STANDIN_IMAGE = "branchleft-mail-spool-proof-standin:ci"
IMAGE_LINE = re.compile(r"^(    image: )'[^']*'$", re.MULTILINE)


def customer_subnet(uid: int) -> str:
    """The fixed /29 a slot number gives; the same rule as render-core's."""
    base = int(ipaddress.IPv4Address(CUSTOMER_BASE))
    return f"{ipaddress.IPv4Address(base + 8 * (uid - CUSTOMER_FIRST_UID))}/29"


def make_standin_image() -> str | None:
    """A local image with no layers, so the proof runs with no registry pull.
    Returns None on success, else the error."""
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w"):
        pass
    done = subprocess.run(
        ["docker", "import", "-", STANDIN_IMAGE],
        input=buffer.getvalue(),
        capture_output=True,
        check=False,
    )
    if done.returncode != 0:
        return done.stderr.decode(errors="replace").strip() or f"exit {done.returncode}"
    return None


def inspect_json(args: Sequence[str]) -> object:
    return json.loads(run(["docker", *args]).stdout)


def create_customer_stack(compose_file: str, workdir: str) -> str | None:
    """Writes a copy of the customers' file with the stand-in image, creates the
    stack, and returns the path of the copy. Returns the error on failure."""
    text = open(compose_file, encoding="utf-8").read()
    copy = os.path.join(workdir, "compose.yml")
    with open(copy, "w", encoding="utf-8") as handle:
        handle.write(IMAGE_LINE.sub(rf"\1'{STANDIN_IMAGE}'", text))
    made = run(["docker", "volume", "create", CUSTOMER_VOLUME])
    if made.returncode != 0:
        return made.stderr.strip()
    created = run(
        [
            "docker",
            "compose",
            "-f",
            copy,
            "--project-name",
            CUSTOMER_PROJECT,
            "create",
            "--pull",
            "never",
        ]
    )
    if created.returncode != 0:
        return created.stderr.strip() or f"exit {created.returncode}"
    return None


def prove_customer(compose_file: str, drain_subnet: str) -> int:
    """The customers' file is created on real Docker with one container on all
    64 slot networks and the drain network, each network with the range it was
    given. The container is created, not started: the stand-in image has no
    process to run, so the attachment is shown, not traffic."""
    workdir = tempfile.mkdtemp(prefix="customer-spool-proof-")
    expected = {
        f"branchleft-mail-{CUSTOMER_FIRST_UID + i}": customer_subnet(CUSTOMER_FIRST_UID + i)
        for i in range(CUSTOMER_COUNT)
    }
    try:
        error = compose_accepts(compose_file)
        if error is not None:
            return fail("customer-compose-accepts", error)
        print("PASS customer-compose-accepts: docker compose config accepts the customers' file")

        error = make_standin_image()
        if error is not None:
            return fail("customer-standin", error)
        error = create_customer_stack(compose_file, workdir)
        if error is not None:
            return fail("customer-create", error)
        ids = run(
            ["docker", "compose", "-f", os.path.join(workdir, "compose.yml"),
             "--project-name", CUSTOMER_PROJECT, "ps", "-aq"]
        ).stdout.split()
        if len(ids) != 1:
            return fail("customer-create", f"expected one container, got {len(ids)}")
        container = inspect_json(["inspect", ids[0]])[0]  # type: ignore[index]
        joined = set(container["NetworkSettings"]["Networks"])
        want = set(expected) | {"branchleft-mail-spool-drain"}
        if joined != want:
            return fail(
                "customer-joined",
                f"container joined {len(joined)} networks, want {len(want)}; "
                f"missing {sorted(want - joined)[:5]}, extra {sorted(joined - want)[:5]}",
            )
        print(f"PASS customer-joined: one container on {CUSTOMER_COUNT} slot networks and the drain network")

        for name, subnet in sorted(expected.items()):
            network = inspect_json(["network", "inspect", name])[0]  # type: ignore[index]
            pools = network.get("IPAM", {}).get("Config") or []  # type: ignore[union-attr]
            if not network.get("Internal") or len(pools) != 1 or pools[0].get("Subnet") != subnet:  # type: ignore[union-attr]
                return fail("customer-range", f"{name} is not internal with exactly {subnet}: {pools}")
        print(f"PASS customer-range: each slot network is internal with its own /29")

        drain_net = inspect_json(["network", "inspect", "branchleft-mail-spool-drain"])[0]  # type: ignore[index]
        drain_pools = drain_net.get("IPAM", {}).get("Config") or []  # type: ignore[union-attr]
        if len(drain_pools) != 1 or drain_pools[0].get("Subnet") != drain_subnet:  # type: ignore[union-attr]
            return fail("customer-range", f"drain network pool is {drain_pools}, want {drain_subnet}")
        print(f"PASS customer-range-drain: the drain network has exactly {drain_subnet}")
        return 0
    finally:
        run(["docker", "compose", "-f", os.path.join(workdir, "compose.yml"),
             "--project-name", CUSTOMER_PROJECT, "down", "--remove-orphans"])
        run(["docker", "volume", "rm", CUSTOMER_VOLUME])
        run(["docker", "image", "rm", STANDIN_IMAGE])
        shutil.rmtree(workdir, ignore_errors=True)


def main(argv: Sequence[str]) -> int:
    if len(argv) != 6:
        sys.stderr.write(
            "usage: mail-spool-drain-network-proof.py <compose-file> <network> <subnet> <gateway> <bridge>\n"
        )
        return 2
    compose_file, network, subnet, gateway, bridge = argv[1:]

    # Step 1: real Compose acceptance of the static ipam and the fixed address.
    error = compose_accepts(compose_file)
    if error is not None:
        return fail("compose-accepts", error)
    print("PASS compose-accepts: docker compose config accepts the rendered file")

    status = prove_recreate(network, subnet, gateway, bridge)
    if status != 0:
        return status

    # The customers' file sits beside the demo's golden and is proven in the
    # same job, so the workflow that runs this script needs no change.
    customer = os.path.join(os.path.dirname(compose_file), CUSTOMER_FILE)
    return prove_customer(customer, subnet)


if __name__ == "__main__":
    sys.exit(main(sys.argv))

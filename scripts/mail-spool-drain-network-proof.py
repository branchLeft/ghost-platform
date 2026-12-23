#!/usr/bin/env python3
"""Prove, against a real Docker daemon, the drain-network and slot-network
facts the mail spool depends on, with the rendered Compose files.

Demo file (the step that has always run):
1. `docker compose config` accepts the rendered spool file under dummy tokens.
2. A drain network that exists with a pool OTHER than the fixed one is removed
   and recreated with the fixed pool: exactly the fixed subnet and gateway.

Customers' file (`mail-spool-compose.appt1.yml`, beside the demo file):
3. `docker compose config` accepts it under dummy tokens.
4. Its file is staged with a local stand-in image, built here from a static
   program, so no registry is needed. `docker compose up -d` starts one
   container. The container is still running a few seconds later, is attached
   to all 64 slot networks and the drain network, and its address on each one
   lies inside that network's range.

Not proven here: that `docker compose up` recreates an existing network in
place. Compose reuses a network it did not create rather than re-pooling it,
so the drain procedure must remove the old network before it runs Compose.

Usage: mail-spool-drain-network-proof.py <rendered-compose-file> <network-name>
       <subnet> <gateway> <bridge-name>

Exit 0 when every step holds; a non-zero exit names the step that failed.
Needs the docker CLI, a running daemon, and gcc. Never touches a host: CI only.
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
import time
from collections.abc import Sequence
from typing import Any

CUSTOMER_FILE = "mail-spool-compose.appt1.yml"
CUSTOMER_FIRST_UID = 30000
CUSTOMER_COUNT = 64
CUSTOMER_BASE = "10.231.204.0"
CUSTOMER_DRAIN_ADDRESS = "10.231.200.2"
CUSTOMER_PROJECT = "mail-spool"
CUSTOMER_VOLUME = "branchleft-mail-spool-data"
DRAIN_NETWORK = "branchleft-mail-spool-drain"
STANDIN_IMAGE = "branchleft-mail-spool-proof-standin:ci"
IMAGE_LINE = re.compile(r"^(    image: )'[^']*'$", re.MULTILINE)
DUMMY_TOKENS = {
    "SHIM_DRAIN_TOKEN": "ci-dummy-token-not-a-secret",
    "SHIM_DRAIN_TOKEN_SHA256": "ci-dummy-hash-not-a-secret",
}
STANDIN_SOURCE = """\
#include <unistd.h>
int main(void) {
    for (;;) pause();
}
"""


def run(argv: Sequence[str], *, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    """Run one command from an argv list. Never a shell."""
    return subprocess.run(list(argv), capture_output=True, text=True, check=False, env=env)


def fail(step: str, detail: str) -> int:
    sys.stderr.write(f"FAIL {step}: {detail}\n")
    return 1


def compose_env() -> dict[str, str]:
    """The environment every `docker compose` call in this proof gets: the same
    dummy token values, so Compose's `${VAR:?...}` references all resolve."""
    env = dict(os.environ)
    for name, value in DUMMY_TOKENS.items():
        env.setdefault(name, value)
    return env


def compose(compose_file: str, *args: str) -> subprocess.CompletedProcess[str]:
    """One `docker compose -f <file>` call with the proof's environment."""
    return run(["docker", "compose", "-f", compose_file, *args], env=compose_env())


def compose_accepts(compose_file: str) -> str | None:
    """None when `docker compose config` accepts the file, else the error."""
    done = compose(compose_file, "config", "--quiet")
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


def create_old_and_recreate(network: str, subnet: str, gateway: str, bridge: str) -> int:
    # Step 2: an existing drain network with the pool Docker auto-assigns when
    # no --subnet is given. That pool must not be the fixed one.
    made = run(["docker", "network", "create", "--driver", "bridge", network])
    if made.returncode != 0:
        return fail("create-old", made.stderr.strip())
    old = pool_of(network)
    conflict = pool_conflict(old, subnet)
    if conflict is not None:
        return fail("create-old", conflict)
    print(f"PASS create-old: the old drain network reports {old or 'no pool'}, not {subnet}")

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
        return fail("recreate-pool", f"pool is {pool}, want subnet {subnet} gateway {gateway}")
    print(f"PASS recreate-pool: {network} recreated with exactly {subnet} via {gateway}")
    return 0


def prove_recreate(network: str, subnet: str, gateway: str, bridge: str) -> int:
    """Steps 2-4 on a scratch network; the network is removed whatever the outcome."""
    remove(network)
    try:
        return create_old_and_recreate(network, subnet, gateway, bridge)
    finally:
        remove(network)


def customer_subnet(uid: int) -> str:
    """The fixed /29 a slot number gives; the same rule as render-core's."""
    base = int(ipaddress.IPv4Address(CUSTOMER_BASE))
    return f"{ipaddress.IPv4Address(base + 8 * (uid - CUSTOMER_FIRST_UID))}/29"


def build_standin(workdir: str) -> str | None:
    """Builds a static program that sleeps, and imports it as a local image with
    no layers beyond it. Returns None on success, else the error. Never skips."""
    gcc = shutil.which("gcc")
    if gcc is None:
        return "gcc is not on this runner; the proof builds its stand-in process with it and will not skip"
    source = os.path.join(workdir, "pause.c")
    binary = os.path.join(workdir, "pause")
    with open(source, "w", encoding="utf-8") as handle:
        handle.write(STANDIN_SOURCE)
    built = run([gcc, "-static", "-O2", "-o", binary, source])
    if built.returncode != 0:
        return built.stderr.strip() or f"gcc exit {built.returncode}"
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as archive:
        archive.add(binary, arcname="pause")
    imported = subprocess.run(
        ["docker", "import", "--change", 'CMD ["/pause"]', "-", STANDIN_IMAGE],
        input=buffer.getvalue(),
        capture_output=True,
        check=False,
    )
    if imported.returncode != 0:
        return imported.stderr.decode(errors="replace").strip() or f"exit {imported.returncode}"
    return None


def stage_copy(compose_file: str, copy: str) -> None:
    """Writes a copy of the customers' file with the stand-in image. The
    committed file is read only; the proof's copy is removed afterwards."""
    with open(compose_file, encoding="utf-8") as handle:
        text = handle.read()
    with open(copy, "w", encoding="utf-8") as handle:
        handle.write(IMAGE_LINE.sub(rf"\1'{STANDIN_IMAGE}'", text))


def inspect(container: str) -> dict[str, Any]:
    done = run(["docker", "inspect", container])
    if done.returncode != 0:
        raise RuntimeError(done.stderr.strip() or f"docker inspect exit {done.returncode}")
    return json.loads(done.stdout)[0]  # type: ignore[no-any-return]


def network_pool(name: str) -> tuple[bool, list[dict[str, object]]]:
    body = json.loads(run(["docker", "network", "inspect", name]).stdout)[0]
    return bool(body.get("Internal")), body.get("IPAM", {}).get("Config") or []


def prove_customer(compose_file: str, drain_subnet: str) -> int:
    """The customers' file starts on real Docker, one container attached to all
    64 slot networks and the drain network, each address inside its range."""
    workdir = tempfile.mkdtemp(prefix="customer-spool-proof-")
    copy = os.path.join(workdir, "compose.yml")
    expected = {
        f"branchleft-mail-{CUSTOMER_FIRST_UID + i}": customer_subnet(CUSTOMER_FIRST_UID + i)
        for i in range(CUSTOMER_COUNT)
    }
    try:
        error = compose_accepts(compose_file)
        if error is not None:
            return fail("customer-compose-accepts", error)
        print("PASS customer-compose-accepts: docker compose config accepts the customers' file")

        error = build_standin(workdir)
        if error is not None:
            return fail("customer-standin", error)
        stage_copy(compose_file, copy)
        made = run(["docker", "volume", "create", CUSTOMER_VOLUME])
        if made.returncode != 0:
            return fail("customer-volume", made.stderr.strip())
        up = compose(copy, "--project-name", CUSTOMER_PROJECT, "up", "-d", "--pull", "never")
        if up.returncode != 0:
            return fail("customer-up", up.stderr.strip() or f"exit {up.returncode}")

        ids = compose(copy, "--project-name", CUSTOMER_PROJECT, "ps", "-aq").stdout.split()
        if len(ids) != 1:
            return fail("customer-up", f"expected one container, got {len(ids)}")
        container = ids[0]
        state = inspect(container)["State"]
        if not (isinstance(state, dict) and state.get("Running") is True):
            return fail("customer-running", f"not running after up: {state}")
        time.sleep(5)
        state = inspect(container)["State"]
        if not (isinstance(state, dict) and state.get("Running") is True):
            return fail("customer-running", f"stopped within seconds of up: {state}")
        print("PASS customer-running: the one container is running, and still after 5 seconds")

        attached = inspect(container)["NetworkSettings"]["Networks"]
        want = set(expected) | {DRAIN_NETWORK}
        if set(attached) != want:
            return fail(
                "customer-joined",
                f"container on {len(attached)} networks, want {len(want)}; "
                f"missing {sorted(want - set(attached))[:5]}, extra {sorted(set(attached) - want)[:5]}",
            )
        for name, subnet in sorted(expected.items()):
            address = attached[name].get("IPAddress", "")
            if not address or ipaddress.IPv4Address(address) not in ipaddress.IPv4Network(subnet):
                return fail("customer-address", f"{name} gave the container {address!r}, outside {subnet}")
        drain_address = attached[DRAIN_NETWORK].get("IPAddress", "")
        if drain_address != CUSTOMER_DRAIN_ADDRESS:
            return fail("customer-address", f"drain network gave {drain_address!r}, want {CUSTOMER_DRAIN_ADDRESS}")
        print(
            f"PASS customer-joined: one running container on {CUSTOMER_COUNT} slot networks and the drain "
            "network, each address inside its range"
        )

        for name, subnet in sorted(expected.items()) + [(DRAIN_NETWORK, drain_subnet)]:
            internal, pools = network_pool(name)
            if name != DRAIN_NETWORK and not internal:
                return fail("customer-range", f"{name} is not internal")
            if len(pools) != 1 or pools[0].get("Subnet") != subnet:
                return fail("customer-range", f"{name} pool is {pools}, want {subnet}")
        print("PASS customer-range: every slot network is internal with exactly its own /29")
        return 0
    finally:
        if os.path.exists(copy):
            compose(copy, "--project-name", CUSTOMER_PROJECT, "down", "--remove-orphans")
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

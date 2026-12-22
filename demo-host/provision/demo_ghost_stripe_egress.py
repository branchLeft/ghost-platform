#!/usr/bin/env python3
"""The demo-configured Ghost's Stripe key, and whether it can reach Stripe.

Run inside the stand-in demo host by scripts/test-demo-container-egress.sh,
which mounts this directory at /policy and the render-core golden files at
/golden. Two subcommands:

- `start IMAGE`: runs the repo's Ghost base image on the demo network with the
  demo environment rendered in render-core/test/golden/demo.compose.yml,
  completes Ghost's setup through the Admin API, and saves a Stripe secret key
  through the Admin API. The key is a fake test-format value assembled at run
  time, so no literal key is in this file.
- `reach`: exit 0 if the Ghost container can open a TCP connection to
  api.stripe.com:443, 1 if it cannot. Run before the demo egress policy is
  applied it must exit 0 (outbound allowed); after, it must exit 1.

Stdlib only: the stand-in host ships Python with no packages installed.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Final
from urllib.parse import urlparse

GOLDEN_COMPOSE: Final = "/golden/demo.compose.yml"
GHOST_NAME: Final = "ghost-stripe-proof"
DEMO_NETWORK: Final = "demo"
GHOST_PORT: Final = 2368
ADMIN: Final = "/ghost/api/admin"
STRIPE_HOST: Final = "api.stripe.com"
STRIPE_PORT: Final = 443
OWNER_EMAIL: Final = "owner-demo@example.test"
# A throwaway password for the throwaway sqlite database in the test container.
OWNER_PASSWORD: Final = "Stripe-egress-proof-owner-1234"
# Ghost's own sqlite path inside the base image; the golden's path is the
# demo host's bind mount, which this container does not have.
SQLITE_PATH: Final = "/var/lib/ghost/content/data/ghost.db"
BOOT_TRIES: Final = 180
ENV_LINE: Final = re.compile(r"^      ([A-Za-z_]\w*(?:__\w+)*): (.+)$")


def fake_stripe_secret_key() -> str:
    """A test-format key that is not a real key: built from parts at run time."""
    prefix = "_".join(("sk", "test"))
    return f"{prefix}_{'0' * 24}"


def demo_environment(compose_text: str) -> dict[str, str]:
    """The first service's `environment:` block, minus every value from the host's env file.

    Values written as `${...}` are secrets the demo host reads from its own
    env file; the repo never holds them, so they are left out here.
    """
    env: dict[str, str] = {}
    in_block = False
    for line in compose_text.splitlines():
        if not in_block:
            in_block = line == "    environment:"
            continue
        found = ENV_LINE.match(line)
        if found is None:
            break
        raw = found.group(2).strip()
        if "${" in raw:
            continue
        env[found.group(1)] = raw.strip("'")
    return env


@dataclass(frozen=True)
class Reply:
    status: int
    body: str
    cookie: str


def admin_call(
    base: str, host: str, method: str, path: str, payload: object | None, cookie: str
) -> Reply:
    data = None if payload is None else json.dumps(payload).encode("utf-8")
    headers = {
        "Host": host,
        "X-Forwarded-Proto": "https",
        "Origin": f"https://{host}",
        "Content-Type": "application/json",
    }
    if cookie:
        headers["Cookie"] = cookie
    request = urllib.request.Request(
        f"{base}{ADMIN}{path}", data=data, method=method, headers=headers
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            set_cookie: list[str] | None = response.headers.get_all("Set-Cookie")
            jar = "; ".join(c.split(";")[0] for c in (set_cookie or []))
            return Reply(response.status, response.read().decode("utf-8"), jar)
    except urllib.error.HTTPError as error:
        return Reply(error.code, error.read().decode("utf-8"), "")


def docker(*args: str) -> str:
    done = subprocess.run(["docker", *args], capture_output=True, text=True, check=True)
    return done.stdout.strip()


def container_ip() -> str:
    return docker(
        "inspect",
        "-f",
        f'{{{{(index .NetworkSettings.Networks "{DEMO_NETWORK}").IPAddress}}}}',
        GHOST_NAME,
    )


def start(image: str) -> int:
    subprocess.run(["docker", "rm", "-f", GHOST_NAME], capture_output=True, check=False)
    with open(GOLDEN_COMPOSE, encoding="utf-8") as handle:
        rendered = demo_environment(handle.read())
    # The storage adapters and BRANCHLEFT_ALLOW_LOCAL_STORAGE belong to the
    # platform image, not the upstream base image this probe runs; the base has
    # no ScanningStorageAdapter, and Ghost stops at boot without it. The Stripe
    # limit, the URL and the other demo settings are kept as rendered.
    env = {
        key: value
        for key, value in rendered.items()
        if not key.startswith("storage__") and key != "BRANCHLEFT_ALLOW_LOCAL_STORAGE"
    }
    env["database__connection__filename"] = SQLITE_PATH
    url = env["url"]
    host = urlparse(url).netloc
    env_args: list[str] = []
    for key, value in env.items():
        env_args.extend(["-e", f"{key}={value}"])
    docker("run", "-d", "--name", GHOST_NAME, "--network", DEMO_NETWORK, *env_args, image)

    base = f"http://{container_ip()}:{GHOST_PORT}"
    for _ in range(BOOT_TRIES):
        try:
            if admin_call(base, host, "GET", "/site/", None, "").status == 200:
                break
        except OSError:
            pass
        time.sleep(1)
    else:
        print("the demo Ghost never answered its Admin API")
        return 1

    setup = admin_call(
        base,
        host,
        "POST",
        "/authentication/setup/",
        {
            "setup": [
                {
                    "name": "OWNER_NAME",
                    "email": OWNER_EMAIL,
                    "password": OWNER_PASSWORD,
                    "blogTitle": "SITE_TITLE",
                }
            ]
        },
        "",
    )
    if setup.status not in (200, 201):
        print(f"owner setup answered {setup.status}: {setup.body[:300]}")
        return 1

    session = admin_call(
        base,
        host,
        "POST",
        "/session/",
        {"username": OWNER_EMAIL, "password": OWNER_PASSWORD},
        "",
    )
    if session.status not in (200, 201) or not session.cookie:
        print(f"owner sign-in answered {session.status}")
        return 1

    key = fake_stripe_secret_key()
    saved = admin_call(
        base,
        host,
        "PUT",
        "/settings/",
        {"settings": [{"key": "stripe_secret_key", "value": key}]},
        session.cookie,
    )
    if saved.status != 200:
        print(f"saving the Stripe key through the Admin API answered {saved.status}: {saved.body[:300]}")
        return 1

    print(f"the demo Ghost saved a Stripe secret key through the Admin API (status {saved.status})")
    return 0


def reach() -> int:
    """Exit 0 when Ghost's container opens a TCP connection to Stripe, 1 when it cannot."""
    try:
        done = subprocess.run(
            [
                "docker",
                "exec",
                GHOST_NAME,
                "nc",
                "-z",
                "-w",
                "5",
                STRIPE_HOST,
                str(STRIPE_PORT),
            ],
            capture_output=True,
            text=True,
            check=False,
            timeout=60,
        )
    except subprocess.TimeoutExpired:
        print(f"{STRIPE_HOST}:{STRIPE_PORT} did not answer within 60s from the demo Ghost")
        return 1
    if done.returncode == 0:
        print(f"the demo Ghost reaches {STRIPE_HOST}:{STRIPE_PORT}")
        return 0
    print(f"the demo Ghost cannot reach {STRIPE_HOST}:{STRIPE_PORT} (exit {done.returncode})")
    return 1


def main(argv: list[str]) -> int:
    if len(argv) == 3 and argv[1] == "start":
        return start(argv[2])
    if len(argv) == 2 and argv[1] == "reach":
        return reach()
    print("usage: demo_ghost_stripe_egress.py start IMAGE | reach")
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))

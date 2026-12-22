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
- `reach`: run from the stand-in host. Exit 0 if the Ghost container's own
  network namespace opens a TCP connection to api.stripe.com:443; 1 if the
  policy refuses it (connection refused, or no answer within CONNECT_SECONDS);
  2 for anything else: the Ghost not running, the name not resolving, or an
  unexpected socket error, each reported on its own line. Before the demo egress
  policy is applied it must exit 0 (outbound allowed); after, it must exit 1.
- `connect HOST PORT`: the probe run inside the Ghost's network namespace by
  `reach`; exit 0 connected, 1 refused or timed out, 3 for a name or socket error.

Stdlib only: the stand-in host ships Python with no packages installed.
"""

from __future__ import annotations

import enum
import json
import os
import re
import socket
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
CONNECT_SECONDS: Final = 5
# The probe image the stand-in host has loaded; set by the proof script.
PROBE_IMAGE_ENV: Final = "DEMO_PROBE_IMAGE"
PROBE_SCRIPT: Final = "/policy/demo_ghost_stripe_egress.py"
EXIT_CONNECTED: Final = 0
EXIT_BLOCKED: Final = 1
EXIT_ERROR: Final = 2
EXIT_PROBE_ERROR: Final = 3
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


def save_succeeded(body: str) -> bool:
    """True when a settings save answered with a settings list. Ghost omits the secret key from that list, so its value is not echoed."""
    try:
        settings = json.loads(body)["settings"]
    except (ValueError, KeyError, TypeError):
        return False
    return isinstance(settings, list) and len(settings) > 0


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
    if not save_succeeded(saved.body):
        print(f"the Stripe key save answered 200 without a settings list: {saved.body[:300]}")
        return 1

    print(f"the demo Ghost saved a Stripe secret key through the Admin API (status {saved.status})")
    return 0


class Outcome(enum.Enum):
    CONNECTED = "connected"
    REFUSED = "refused"
    TIMED_OUT = "timed out"


def connect(host: str, port: int) -> Outcome:
    """Runs inside the Ghost's network namespace. Raises OSError for anything but the policy's outcomes."""
    try:
        address = str(socket.getaddrinfo(host, port, socket.AF_INET, socket.SOCK_STREAM)[0][4][0])
    except socket.gaierror as error:
        raise LookupError(f"name resolution failed for {host}: {error}") from error
    try:
        with socket.create_connection((address, port), timeout=CONNECT_SECONDS):
            return Outcome.CONNECTED
    except ConnectionRefusedError:
        return Outcome.REFUSED
    except TimeoutError:
        return Outcome.TIMED_OUT


def connect_main(host: str, port: str) -> int:
    try:
        outcome = connect(host, int(port))
    except LookupError as error:
        print(f"error: {error}")
        return EXIT_PROBE_ERROR
    except OSError as error:
        print(f"error: unexpected socket error to {host}:{port}: {error}")
        return EXIT_PROBE_ERROR
    print(outcome.value)
    return EXIT_CONNECTED if outcome is Outcome.CONNECTED else EXIT_BLOCKED


def verdict(running: str, probe_code: int, probe_output: str) -> tuple[int, str]:
    """Maps the container state and the probe's result to reach's exit code and one line of output."""
    target = f"{STRIPE_HOST}:{STRIPE_PORT}"
    if running.strip() != "true":
        return EXIT_ERROR, f"the demo Ghost is not running (state {running.strip() or 'unknown'}); cannot test {target}"
    if probe_code == EXIT_CONNECTED:
        return EXIT_CONNECTED, f"the demo Ghost reaches {target}"
    if probe_code == EXIT_BLOCKED:
        return EXIT_BLOCKED, f"the demo Ghost is refused by {target}: {probe_output.strip()}"
    return EXIT_ERROR, f"the probe could not test {target}: exit {probe_code}: {probe_output.strip()[:300]}"


def reach() -> int:
    """Run on the stand-in host: exit 0 connected, 1 blocked by the policy, 2 for any error."""
    running = container_state()
    if running != "true":
        code, line = verdict(running, EXIT_ERROR, "")
        print(line)
        return code
    image = os.environ.get(PROBE_IMAGE_ENV, "")
    if not image:
        print(f"{PROBE_IMAGE_ENV} is not set; the probe needs an image the stand-in host has loaded")
        return EXIT_ERROR
    try:
        done = subprocess.run(
            [
                "docker", "run", "--rm",
                "--network", f"container:{GHOST_NAME}",
                "-v", "/policy:/policy:ro",
                image,
                "python3", PROBE_SCRIPT, "connect", STRIPE_HOST, str(STRIPE_PORT),
            ],
            capture_output=True, text=True, check=False, timeout=CONNECT_SECONDS * 4 + 30,
        )
    except subprocess.TimeoutExpired:
        print(f"the probe did not finish testing {STRIPE_HOST}:{STRIPE_PORT}")
        return EXIT_ERROR
    code, line = verdict("true", done.returncode, done.stdout + done.stderr)
    print(line)
    return code


def container_state() -> str:
    """The Ghost container's running flag as docker reports it, or 'missing'."""
    done = subprocess.run(
        ["docker", "inspect", "-f", "{{.State.Running}}", GHOST_NAME],
        capture_output=True, text=True, check=False,
    )
    return done.stdout.strip() if done.returncode == 0 else "missing"


def main(argv: list[str]) -> int:
    if len(argv) == 3 and argv[1] == "start":
        return start(argv[2])
    if len(argv) == 2 and argv[1] == "reach":
        return reach()
    if len(argv) == 4 and argv[1] == "connect":
        return connect_main(argv[2], argv[3])
    print("usage: demo_ghost_stripe_egress.py start IMAGE | reach | connect HOST PORT")
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))

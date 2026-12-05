"""Tests for branchleft-health-collect.py. See test_health_collect.md.

The program under test learns its tenants from the portal's placement record, which
it reads through `docker exec` in the console container, asks each tenant colour's
health router `GET /healthz` over HTTP, and hands the report to the collector with
`docker exec -i`. It also runs `docker ps` once, to find the console container. Here
the health routers are real local servers laid out on the ports a tenant's app host
claims, and `docker` is a stand-in executable that logs every call, its environment
and its standard input. No Docker, no root and no estate network.

Each property is a `check_*` function over a module. The real program must pass all
of them. The sabotage tests then break the real source in one named place, require
that the break was applied exactly once, and require the matching check to go red.
"""

from __future__ import annotations

import contextlib
import dataclasses
import http.server
import importlib.util
import io
import json
import os
import pathlib
import re
import socket
import stat
import sys
import tempfile
import threading
import time
import types
import unittest
import unittest.mock
from collections.abc import Callable, Iterator
from typing import Any

HERE = pathlib.Path(__file__).resolve().parent
PROGRAM = HERE / "branchleft-health-collect.py"
SERVICE = HERE / "branchleft-health-collect.service"
TIMER = HERE / "branchleft-health-collect.timer"
CLAIM = HERE / "tenant_entry_claim.txt"

CONTAINER = "0123456789ab"
HOST = "app-t1"
ADDRESS = "127.0.0.1"


def ensure(condition: object, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def load(path: pathlib.Path, name: str = "health_collect") -> types.ModuleType:
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None, f"cannot load {path}"
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


@dataclasses.dataclass
class Answer:
    """What the router says to one colour's check."""

    status: int = 200
    delay_s: float = 0.0
    drop: bool = False


class Router:
    """A local HTTP server standing in for one tenant's health router: one port, `/healthz` only,
    the colour chosen by the `X-Colour-Upstream` header, 503 for a header it does not know."""

    def __init__(self, port: int, answers: dict[str, Answer]) -> None:
        outer = self
        self.requests: list[tuple[str, str | None]] = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802 -- the name http.server calls
                upstream = self.headers.get("X-Colour-Upstream")
                outer.requests.append((self.path, upstream))
                if self.path != "/healthz":
                    self.send_response(404)
                    self.end_headers()
                    return
                answer = answers.get(upstream or "", Answer(status=503))
                if answer.drop:
                    self.connection.close()
                    return
                time.sleep(answer.delay_s)
                with contextlib.suppress(OSError):
                    self.send_response(answer.status)
                    self.send_header("Content-Length", "0")
                    self.end_headers()

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

        self.server = http.server.ThreadingHTTPServer((ADDRESS, port), Handler)
        self.thread = threading.Thread(target=lambda: self.server.serve_forever(poll_interval=0.01), daemon=True)

    def __enter__(self) -> Router:
        self.thread.start()
        return self

    def __exit__(self, *exc: object) -> None:
        self.server.shutdown()
        self.server.server_close()


def free_base(width: int = 8) -> int:
    """The first of `width` consecutive ports nobody is listening on, so tenants' port blocks can be laid out."""
    for base in range(31000, 60000, width + 3):
        held: list[socket.socket] = []
        try:
            for port in range(base, base + width):
                probe = socket.socket()
                held.append(probe)
                probe.bind((ADDRESS, port))
            return base
        except OSError:
            continue
        finally:
            for probe in held:
                probe.close()
    raise RuntimeError("no free block of ports")


def upstream(port: int, colour: int) -> str:
    """The header value for one colour of the tenant whose first claimed port is `port`."""
    return f"{ADDRESS}:{port + colour}"


def serving_router(port: int, a: int = 200, b: int = 503) -> Router:
    """A router for the tenant at `port`, on its health port, with the two colours' statuses."""
    return Router(port + 2, {upstream(port, 0): Answer(status=a), upstream(port, 1): Answer(status=b)})


def placement(*entries: tuple[str, str, int]) -> str:
    return json.dumps({"tenants": [{"tenant": slug, "host": host, "port": port} for slug, host, port in entries]}) + "\n"


STAND_IN = """\
#!{python}
import json, os, sys
base = {base!r}
args = sys.argv[1:]
stdin = b"" if args[:1] == ["ps"] or "-i" not in args else sys.stdin.buffer.read()
with open(os.path.join(base, "calls.log"), "a") as log:
    log.write(json.dumps({{"argv": args, "env": sorted(os.environ), "stdin": stdin.decode()}}) + "\\n")
spec = json.load(open(os.path.join(base, "docker.json")))
which = "ps" if args[:1] == ["ps"] else ("placed" if args[-1:] == ["dist/collector/healthTargetsMain.js"] else "exec")
sys.stderr.write(spec[which].get("stderr", ""))
sys.stdout.write(spec[which].get("stdout", ""))
sys.exit(spec[which].get("exit", 0))
"""


class Rig:
    """A stand-in `docker` and a config over it."""

    def __init__(
        self,
        mod: types.ModuleType,
        root: pathlib.Path,
        placed: str,
        ps: dict[str, Any] | None = None,
        run: dict[str, Any] | None = None,
        placed_spec: dict[str, Any] | None = None,
        hosts: tuple[tuple[str, str], ...] | None = None,
    ) -> None:
        self.mod = mod
        self.base = root
        stand_in = root / "docker"
        stand_in.write_text(STAND_IN.format(python=sys.executable, base=str(root)))
        stand_in.chmod(stand_in.stat().st_mode | stat.S_IXUSR)
        (root / "docker.json").write_text(
            json.dumps(
                {
                    "ps": ps or {"stdout": CONTAINER + "\n"},
                    "placed": placed_spec or {"stdout": placed},
                    "exec": run or {"stderr": "health: alpha-site: recorded read\n"},
                }
            )
        )
        self.cfg = mod.Config(
            docker=str(stand_in),
            hosts=((HOST, ADDRESS),) if hosts is None else hosts,
            fetch_timeout_s=0.5,
            list_timeout_s=10.0,
            exec_timeout_s=10.0,
        )

    def calls(self) -> list[dict[str, Any]]:
        log = self.base / "calls.log"
        if not log.exists():
            return []
        return [json.loads(line) for line in log.read_text().splitlines()]

    def execs(self) -> list[dict[str, Any]]:
        return [call for call in self.calls() if call["argv"][:2] == ["exec", "-i"]]

    def placements(self) -> list[dict[str, Any]]:
        return [call for call in self.calls() if call["argv"][-1:] == ["dist/collector/healthTargetsMain.js"]]

    def reports(self) -> list[Any]:
        return [json.loads(call["stdin"]) for call in self.execs()]

    def main(self, args: list[str] | None = None) -> tuple[int, str]:
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            code: int = self.mod.main(args or [], self.cfg)
        return code, err.getvalue()


@contextlib.contextmanager
def rig(mod: types.ModuleType, placed: str, **kwargs: Any) -> Iterator[Rig]:
    with tempfile.TemporaryDirectory() as root:
        yield Rig(mod, pathlib.Path(root), placed, **kwargs)


# ---- the properties -------------------------------------------------------------------


def check_asks_each_colour_of_the_placed_tenants_and_hands_one_report_to_the_collector(mod: types.ModuleType) -> None:
    base = free_base()
    alpha, bravo = base, base + 4
    with contextlib.ExitStack() as stack:
        routers = {
            alpha: stack.enter_context(serving_router(alpha, a=200, b=503)),
            bravo: stack.enter_context(serving_router(bravo, a=503, b=200)),
        }
        r = stack.enter_context(rig(mod, placement(("alpha-site", HOST, alpha), ("bravo-site", HOST, bravo))))
        code, err = r.main()
        ensure(code == 0, f"a clean run exits 0, got {code}: {err}")
        execs = r.execs()
        ensure(
            [e["argv"] for e in execs] == [["exec", "-i", CONTAINER, "node", "dist/collector/healthMain.js"]],
            f"one docker exec -i for the whole run, nothing else on the command line: {[e['argv'] for e in execs]}",
        )
        ensure(
            r.reports()
            == [
                {
                    "tenants": [
                        {"tenant": "alpha-site", "colours": ["serving", "not-serving"]},
                        {"tenant": "bravo-site", "colours": ["not-serving", "serving"]},
                    ]
                }
            ],
            f"each colour's state goes in, colour a first, from the router two above the tenant's port: {r.reports()}",
        )
        for port, router in routers.items():
            ensure(
                router.requests == [("/healthz", upstream(port, 0)), ("/healthz", upstream(port, 1))],
                f"the router is asked once per colour, at /healthz, naming that colour's own upstream: {router.requests}",
            )
        ensure("recorded read" in err, "the collector's own run line reaches the journal")
        ps = [c for c in r.calls() if c["argv"][:1] == ["ps"]]
        ensure(len(ps) == 1, "the console container is looked up once per run")
        ensure(
            "label=com.docker.compose.project=control-plane" in ps[0]["argv"]
            and "label=com.docker.compose.service=console" in ps[0]["argv"]
            and "status=running" in ps[0]["argv"],
            f"the lookup names the project, the service and running: {ps[0]['argv']}",
        )
        placements = r.placements()
        ensure(
            [p["argv"] for p in placements] == [["exec", CONTAINER, "node", "dist/collector/healthTargetsMain.js"]],
            f"the placement is read once, in the same container, with nothing on its command line: {[p['argv'] for p in placements]}",
        )
        order = [c["argv"][0] if c["argv"][0] == "ps" else ("placed" if c in placements else "handover") for c in r.calls()]
        ensure(order == ["ps", "placed", "handover"], f"the container is found, then the placement read, then the report handed over: {order}")


def check_the_tenants_are_the_placement_of_each_run(mod: types.ModuleType) -> None:
    # No tenant is typed anywhere: a tenant the portal places is read the next run, one it no longer places is not.
    base = free_base()
    with contextlib.ExitStack() as stack:
        for port in (base, base + 4):
            stack.enter_context(serving_router(port))
        with rig(mod, placement(("alpha-site", HOST, base))) as first:
            ensure(first.main()[0] == 0, "one placed tenant is read")
            ensure([t["tenant"] for t in first.reports()[0]["tenants"]] == ["alpha-site"], f"only the placed tenant: {first.reports()}")
        with rig(mod, placement(("alpha-site", HOST, base), ("new-site", HOST, base + 4))) as second:
            ensure(second.main()[0] == 0, "a newly placed tenant is read with no step")
            ensure(
                [t["tenant"] for t in second.reports()[0]["tenants"]] == ["alpha-site", "new-site"],
                f"the new tenant is in the next report: {second.reports()}",
            )
        with rig(mod, placement(("new-site", HOST, base + 4))) as third:
            ensure(third.main()[0] == 0, "a tenant that is no longer placed is not read")
            ensure([t["tenant"] for t in third.reports()[0]["tenants"]] == ["new-site"], f"the removed tenant is not in the report: {third.reports()}")


def check_a_colour_that_cannot_be_asked_is_reported_as_null(mod: types.ModuleType) -> None:
    cases: dict[str, Answer] = {
        "answers 500": Answer(status=500),
        "answers 404": Answer(status=404),
        "answers 204": Answer(status=204),
        "answers a redirect": Answer(status=301),
        "answers 429": Answer(status=429),
        "is silent for longer than the limit": Answer(delay_s=1.0),
        "drops the connection": Answer(drop=True),
    }
    for name, answer in cases.items():
        base = free_base()
        with Router(base + 2, {upstream(base, 0): Answer(status=200), upstream(base, 1): answer}):
            with rig(mod, placement(("alpha-site", HOST, base))) as r:
                code, err = r.main()
                ensure(code == 1, f"a colour that {name} makes the run fail, got {code}")
                ensure(
                    r.reports() == [{"tenants": [{"tenant": "alpha-site", "colours": ["serving", None]}]}],
                    f"a colour that {name} is reported as null and the tenant is still handed over: {r.reports()}",
                )
                ensure("colour b not read" in err, f"the journal names the colour that {name}")
    # A router that is not listening at all: neither colour is asked.
    with rig(mod, placement(("alpha-site", HOST, free_base()))) as r:
        code, _ = r.main()
        ensure(code == 1 and r.reports() == [{"tenants": [{"tenant": "alpha-site", "colours": [None, None]}]}], "no listener reads as null, null")


def check_the_body_is_never_read_and_only_the_status_counts(mod: types.ModuleType) -> None:
    # A router that sends a long or odd body with a 200 is still just serving: the answer is the status.
    base = free_base()

    class Chatty(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            body = b"x" * 100000
            self.send_response(200 if self.headers.get("X-Colour-Upstream") == upstream(base, 0) else 503)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            with contextlib.suppress(OSError):
                self.wfile.write(body)

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

    server = http.server.ThreadingHTTPServer((ADDRESS, base + 2), Chatty)
    thread = threading.Thread(target=lambda: server.serve_forever(poll_interval=0.01), daemon=True)
    thread.start()
    try:
        with rig(mod, placement(("alpha-site", HOST, base))) as r:
            code, _ = r.main()
            ensure(code == 0, f"a long body does not matter, got {code}")
            ensure(r.reports() == [{"tenants": [{"tenant": "alpha-site", "colours": ["serving", "not-serving"]}]}], f"only the status counts: {r.reports()}")
    finally:
        server.shutdown()
        server.server_close()


def check_a_host_that_is_down_still_hands_over_so_the_old_reading_is_replaced(mod: types.ModuleType) -> None:
    base = free_base()
    with rig(mod, placement(("alpha-site", HOST, base), ("bravo-site", HOST, base + 4))) as r:
        code, _ = r.main()
        ensure(code == 1, "an unreadable estate fails the run")
        ensure(
            r.reports() == [{"tenants": [{"tenant": "alpha-site", "colours": [None, None]}, {"tenant": "bravo-site", "colours": [None, None]}]}],
            f"every colour of every tenant is reported as null, not left out: {r.reports()}",
        )


def check_a_tenant_with_no_address_is_reported_as_unread_never_skipped_or_guessed(mod: types.ModuleType) -> None:
    base = free_base()
    with serving_router(base):
        # A host the program has no address for, and a port whose health port is off the end of the range.
        with rig(mod, placement(("alpha-site", HOST, base), ("lost-site", "other-host", base), ("far-site", HOST, 65534))) as r:
            code, err = r.main()
            ensure(code == 1, f"a tenant that cannot be addressed fails the run, got {code}")
            ensure(
                r.reports()
                == [
                    {
                        "tenants": [
                            {"tenant": "alpha-site", "colours": ["serving", "not-serving"]},
                            {"tenant": "lost-site", "colours": [None, None]},
                            {"tenant": "far-site", "colours": [None, None]},
                        ]
                    }
                ],
                f"a tenant with no address is handed over as unread, so its old reading is replaced: {r.reports()}",
            )
            ensure("lost-site: colour a not read" in err, "the journal names the tenant that could not be addressed")
    # The last port that fits is still asked.
    ensure(mod.colour_target(types.SimpleNamespace(hosts=((HOST, ADDRESS),)), mod.Placed("edge-site", HOST, 65533), 0).port == 65535, "port 65533 has its health router at 65535")


def check_no_tenant_placed_hands_nothing_over(mod: types.ModuleType) -> None:
    with rig(mod, placement()) as r:
        code, _ = r.main()
        ensure(code == 0, f"nothing to read is not a failure, got {code}")
        ensure(r.execs() == [], "an empty placement hands nothing over")


def check_no_console_container_hands_nothing_over(mod: types.ModuleType) -> None:
    for ps in ({"stdout": ""}, {"stdout": CONTAINER + "\nfedcba987654\n"}, {"stdout": "not-an-id\n"}, {"exit": 1}):
        with rig(mod, placement(("alpha-site", HOST, 9300)), ps=ps) as r:
            code, _ = r.main()
            ensure(code == 1, f"{ps}: no single console container makes the run fail")
            ensure(r.execs() == [] and r.placements() == [], f"{ps}: nothing is run in a container that was not found")


def check_a_placement_that_is_not_the_contract_hands_nothing_over(mod: types.ModuleType) -> None:
    good = {"tenant": "alpha-site", "host": HOST, "port": 9300}

    def doc(*entries: Any) -> str:
        return json.dumps({"tenants": list(entries)})

    bad = {
        "not JSON": "<html>",
        "a list": json.dumps([good]),
        "an extra key": json.dumps({"tenants": [good], "more": 1}),
        "no tenants key": json.dumps({}),
        "an extra tenant key": doc({**good, "address": "10.0.0.1"}),
        "the old slot key": doc({**good, "slot": 0}),
        "a missing tenant key": doc({"tenant": "alpha-site", "host": HOST}),
        "a slug that is not a slug": doc({**good, "tenant": "Alpha Site"}),
        "a host that is not a host": doc({**good, "host": "../x"}),
        "a host that is an address": doc({**good, "host": "10.0.0.1"}),
        "a port that is a string": doc({**good, "port": "9300"}),
        "a port that is a fraction": doc({**good, "port": 9300.5}),
        "a port that is a boolean": doc({**good, "port": True}),
        "a port below the register's range": doc({**good, "port": 1023}),
        "a port above the register's range": doc({**good, "port": 65536}),
        "a tenant that is a number": doc(7),
        "a tenant named twice": doc(good, {**good, "port": 9304}),
        "too many tenants": doc(*[{"tenant": f"site-{n:04d}", "host": HOST, "port": 1024 + n} for n in range(501)]),
    }
    for name, text in bad.items():
        with rig(mod, text) as r:
            code, err = r.main()
            ensure(code == 1, f"a placement with {name} fails the run, got {code}")
            ensure(r.execs() == [], f"a placement with {name} hands nothing over")
            ensure("nothing written" in err, f"the journal says nothing was written for {name}")
    for name, spec in {
        "a failing step": {"exit": 1, "stderr": "health-targets: run failed: Error\n"},
        "a failing step that still printed a placement": {"exit": 1, "stdout": placement(("alpha-site", HOST, 9300))},
        "a step that prints too much": {"stdout": " " * (256 * 1024 + 1)},
        "a step that prints bytes that are not UTF-8": {"stdout": "\ud800"},
    }.items():
        with rig(mod, "", placed_spec=spec) as r:
            code, _ = r.main()
            ensure(code == 1 and r.execs() == [], f"{name} hands nothing over and fails the run")


def check_a_collector_that_fails_fails_the_run(mod: types.ModuleType) -> None:
    base = free_base()
    with serving_router(base):
        with rig(mod, placement(("alpha-site", HOST, base)), run={"exit": 1}) as r:
            code, err = r.main()
            ensure(code == 1, "a collector that exits non-zero fails the run")
            ensure("the collector exited 1" in err, "the journal names the exit")


def check_the_children_get_no_environment(mod: types.ModuleType) -> None:
    base = free_base()
    with serving_router(base):
        with rig(mod, placement(("alpha-site", HOST, base))) as r:
            r.main()
            ensure(len(r.calls()) == 3, "the container lookup, the placement and the hand-over all ran")
            for call in r.calls():
                extra = [name for name in call["env"] if name not in ("PATH", "LC_CTYPE", "__CF_USER_TEXT_ENCODING")]
                ensure(extra == [], f"the children get PATH alone, got {extra}")


def check_no_tenant_can_be_typed_and_only_private_hosts_are_taken(mod: types.ModuleType) -> None:
    for arguments in (["alpha-site=http://10.20.1.30:9300/healthz"], [""], ["x", "y"]):
        with rig(mod, placement(("alpha-site", HOST, 9300))) as r:
            code, _ = r.main(arguments)
            ensure(code == 2, f"{arguments!r} is a usage error, got {code}")
            ensure(r.calls() == [], f"{arguments!r} runs nothing")

    good_hosts = "app-t1=10.20.1.201 app-t2=10.20.1.202"
    ensure(mod.parse_hosts(good_hosts) == (("app-t1", "10.20.1.201"), ("app-t2", "10.20.1.202")), "private hosts parse")
    ensure(mod.parse_hosts("") == (), "no host is allowed: every tenant then reads as unknown")
    for bad in (
        "app-t1=8.8.8.8",
        "app-t1=example.com",
        "app-t1=::1",
        "app-t1=10.20.1.201:80",
        "app-t1=",
        "=10.20.1.201",
        "App_T1=10.20.1.201",
        "10.20.1.201",
        "app-t1=10.20.1.201 app-t1=10.20.1.202",
    ):
        try:
            mod.parse_hosts(bad)
        except mod.UsageError:
            continue
        raise AssertionError(f"{bad!r} is not a list of private hosts")

    # The program as the unit runs it: the environment is the only configuration, and a bad one stops it.
    for env in ({"HEALTH_HOSTS": "app-t1=8.8.8.8"}, {"HEALTH_HOSTS": "app-t1"}):
        with unittest.mock.patch.dict(os.environ, env, clear=True):
            err = io.StringIO()
            with contextlib.redirect_stderr(err):
                code = mod.main([])
            ensure(code == 2, f"{env}: an unusable setting is a usage error, got {code}")
    ensure(not hasattr(mod, "PORT_BASE_ENV") and not hasattr(mod, "PORTS_PER_SLOT"), "no port base or per-slot rule is left: the register's own port is used")
    with unittest.mock.patch.dict(os.environ, {"HEALTH_HOSTS": good_hosts}, clear=True):
        config = mod.config_from_environment(dict(os.environ))
        ensure(dict(config.hosts)["app-t2"] == "10.20.1.202", "the one setting makes the configuration")


def claim_offsets(claim_text: str) -> tuple[int, int, int]:
    """The offsets of colour a, colour b and the health port from the first claimed port, as the claim line prints them."""
    line = next((entry for entry in claim_text.splitlines() if "port_a=" in entry and not entry.lstrip().startswith("#")), "")
    found = re.search(r"port_a=\{port(?: \+ (\d+))?\} port_b=\{port(?: \+ (\d+))?\} port_health=\{port(?: \+ (\d+))?\}", line)
    ensure(found is not None, f"the claim line is not the tenant_entry shape: {line!r}")
    assert found is not None
    return tuple(int(group or 0) for group in found.groups())  # type: ignore[return-value]


def check_the_port_offsets_are_the_tenant_entry_claim(mod: types.ModuleType, claim_text: str | None = None) -> None:
    offsets = claim_offsets(CLAIM.read_text() if claim_text is None else claim_text)
    ensure(
        (mod.PORT_A_OFFSET, mod.PORT_B_OFFSET, mod.PORT_HEALTH_OFFSET) == offsets,
        f"the program's offsets {(mod.PORT_A_OFFSET, mod.PORT_B_OFFSET, mod.PORT_HEALTH_OFFSET)} are not the claim line's {offsets}",
    )
    ensure(tuple(mod.COLOUR_OFFSETS) == offsets[:2], "the colours asked are colour a and colour b, at the claim line's offsets")


def check_the_units(_mod: types.ModuleType) -> None:
    service = SERVICE.read_text()
    ensure("Type=oneshot" in service, "the service is a oneshot")
    ensure(
        "ExecStart=/usr/local/sbin/branchleft-health-collect\n" in service,
        "the service runs the installed program with no argument: no tenant is passed to it",
    )
    ensure("$HEALTH_TENANTS" not in service and "HEALTH_TENANTS" not in PROGRAM.read_text(), "no tenant list is anywhere in the unit or the program")
    ensure("EnvironmentFile=/etc/branchleft/health-collect.env" in service, "the host setting comes from the host file")
    ensure("User=" not in service, "it runs as root, as the Docker socket needs")
    timer = TIMER.read_text()
    ensure("OnUnitActiveSec=60s" in timer, "the timer fires 60 seconds after the last run finished")
    ensure("Persistent=" not in timer.replace("Not Persistent", ""), "a missed minute is not replayed")
    ensure("WantedBy=timers.target" in timer, "the timer is enabled on the timers target")


def service_directives(service_text: str) -> dict[str, list[str]]:
    """The [Service] section's settings by name, each name's values in order; comments and blanks dropped."""
    found: dict[str, list[str]] = {}
    in_service = False
    for raw in service_text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("["):
            in_service = line == "[Service]"
            continue
        if in_service:
            name, _, value = line.partition("=")
            found.setdefault(name.strip(), []).append(value.strip())
    return found


def check_the_service_is_hardened_and_keeps_the_docker_socket(_mod: types.ModuleType, service_text: str | None = None) -> None:
    given = service_directives(SERVICE.read_text() if service_text is None else service_text)

    def one(name: str) -> str | None:
        values = given.get(name, [])
        ensure(len(values) <= 1, f"{name} is set more than once: {values}")
        return values[0] if values else None

    for name in (
        "PrivateDevices", "ProtectKernelTunables", "ProtectKernelModules", "ProtectKernelLogs",
        "ProtectControlGroups", "LockPersonality", "RestrictNamespaces", "NoNewPrivileges",
    ):
        ensure(one(name) == "yes", f"{name}=yes is set, got {one(name)!r}")
    ensure(one("ProtectSystem") == "strict", "the whole file system is read-only")
    # The program writes no file, so no path is writable. A write it later needs is added here on purpose.
    ensure("ReadWritePaths" not in given and "BindPaths" not in given, "no path is writable and none is bound in")
    # An empty home, not a hidden one: the docker client reads ~/.docker/config.json and warns on "permission denied".
    ensure(one("ProtectHome") == "tmpfs", f"the home directories are empty, got {one('ProtectHome')!r}")
    ensure(one("CapabilityBoundingSet") == "", f"the capability bounding set is empty, got {one('CapabilityBoundingSet')!r}")
    families = (one("RestrictAddressFamilies") or "").split()
    ensure(sorted(families) == ["AF_INET", "AF_INET6", "AF_UNIX"], f"only unix, IPv4 and IPv6 sockets are allowed, got {families}")
    ensure(one("SystemCallFilter") == "@system-service", f"the system call filter is @system-service, got {one('SystemCallFilter')!r}")
    # What the program needs and the hardening must leave: the Docker socket and the network to each tenant host.
    ensure(one("PrivateNetwork") in (None, "no"), "the network is not private: each tenant host's router is asked over it")
    ensure(one("InaccessiblePaths") is None and one("TemporaryFileSystem") is None, "no path the Docker socket is under is hidden")
    ensure(one("User") is None and one("DynamicUser") is None, "it runs as root, as the Docker socket needs")


CHECKS: dict[str, Callable[[types.ModuleType], None]] = {
    "hands_over": check_asks_each_colour_of_the_placed_tenants_and_hands_one_report_to_the_collector,
    "placement_is_the_tenants": check_the_tenants_are_the_placement_of_each_run,
    "unread_colour": check_a_colour_that_cannot_be_asked_is_reported_as_null,
    "status_only": check_the_body_is_never_read_and_only_the_status_counts,
    "host_down": check_a_host_that_is_down_still_hands_over_so_the_old_reading_is_replaced,
    "no_address": check_a_tenant_with_no_address_is_reported_as_unread_never_skipped_or_guessed,
    "no_tenants": check_no_tenant_placed_hands_nothing_over,
    "no_container": check_no_console_container_hands_nothing_over,
    "placement_contract": check_a_placement_that_is_not_the_contract_hands_nothing_over,
    "collector_fails": check_a_collector_that_fails_fails_the_run,
    "env": check_the_children_get_no_environment,
    "settings": check_no_tenant_can_be_typed_and_only_private_hosts_are_taken,
    "offsets": check_the_port_offsets_are_the_tenant_entry_claim,
    "units": check_the_units,
    "hardening": check_the_service_is_hardened_and_keeps_the_docker_socket,
}


class RealProgram(unittest.TestCase):
    module: types.ModuleType

    @classmethod
    def setUpClass(cls) -> None:
        cls.module = load(PROGRAM)

    def test_the_program_passes_every_check(self) -> None:
        for name, check in CHECKS.items():
            with self.subTest(check=name):
                check(self.module)

    def test_the_program_is_installed_to_run_isolated(self) -> None:
        self.assertEqual(PROGRAM.read_text().splitlines()[0], "#!/usr/bin/python3 -I")

    def test_the_program_runs_only_docker_ps_and_docker_exec(self) -> None:
        source = PROGRAM.read_text()
        self.assertEqual(source.count("subprocess.run("), 1)
        self.assertNotIn("shell=True", source)
        self.assertNotIn("open(", source)


class Sabotage(unittest.TestCase):
    """The real source, broken in one named place, must turn the matching check red."""

    source: str

    @classmethod
    def setUpClass(cls) -> None:
        cls.source = PROGRAM.read_text()

    def broken(self, target: str, replacement: str) -> types.ModuleType:
        found = self.source.count(target)
        self.assertEqual(found, 1, f"the sabotage target must occur exactly once, found {found}: {target!r}")
        module = types.ModuleType("sabotaged_health_collect")
        module.__file__ = str(PROGRAM)
        sys.modules[module.__name__] = module
        exec(compile(self.source.replace(target, replacement), str(PROGRAM), "exec"), module.__dict__)  # noqa: S102
        return module

    def assert_red(self, module: types.ModuleType, check: str) -> None:
        # A check goes red by failing an assertion or by the broken program raising.
        with self.assertRaises(Exception):  # noqa: B017
            CHECKS[check](module)

    def test_the_helper_refuses_a_target_that_is_not_there(self) -> None:
        with self.assertRaises(AssertionError):
            self.broken("text that is not in the program", "x")

    def test_a_program_that_leaves_an_unread_colour_out_is_red(self) -> None:
        # The colour that did answer would then be read alone, and a stopped colour would look healthy.
        module = self.broken("            states.append(None)\n", "            pass\n")
        self.assert_red(module, "unread_colour")
        self.assert_red(module, "host_down")

    def test_a_program_that_skips_a_tenant_it_could_not_read_is_red(self) -> None:
        module = self.broken(
            "        entries.append({'tenant': tenant.slug, 'colours': colours})",
            "        if complete:\n            entries.append({'tenant': tenant.slug, 'colours': colours})",
        )
        self.assert_red(module, "unread_colour")
        self.assert_red(module, "host_down")
        self.assert_red(module, "no_address")

    def test_a_program_that_hands_nothing_over_is_red(self) -> None:
        self.assert_red(self.broken("return 0 if hand_over(cfg, container, report) and ok else 1", "return 0"), "hands_over")

    def test_a_program_that_reports_success_with_an_unread_colour_is_red(self) -> None:
        self.assert_red(self.broken("and ok else 1", "else 1"), "unread_colour")

    def test_a_program_that_takes_any_status_as_an_answer_is_red(self) -> None:
        self.assert_red(self.broken("    raise NotRead(f'the health router answered {status}')", "    return NOT_SERVING"), "unread_colour")

    def test_a_program_that_reads_the_body_is_red(self) -> None:
        self.assert_red(self.broken("        status = response.status\n", "        status = response.status if len(response.read()) < 1000 else 0\n"), "status_only")

    def test_a_program_with_no_timeout_is_red(self) -> None:
        self.assert_red(self.broken("HTTPConnection(target.host, target.port, timeout=cfg.fetch_timeout_s)", "HTTPConnection(target.host, target.port)"), "unread_colour")

    def test_a_program_that_runs_in_any_container_is_red(self) -> None:
        self.assert_red(self.broken("if len(ids) != 1 or", "if len(ids) < 1 or"), "no_container")

    def test_a_program_that_forgets_a_failed_collector_is_red(self) -> None:
        self.assert_red(self.broken("    if done.returncode != 0:\n        log(f'the collector exited", "    if False:\n        log(f'the collector exited"), "collector_fails")

    def test_a_program_that_passes_its_environment_on_is_red(self) -> None:
        self.assert_red(self.broken("env=CHILD_ENV", "env=None"), "env")

    def test_a_program_that_takes_a_public_host_is_red(self) -> None:
        self.assert_red(self.broken("            raise UsageError(f'{HOSTS_ENV} must give private addresses')", "            pass"), "settings")

    def test_a_program_that_takes_a_tenant_on_its_command_line_is_red(self) -> None:
        self.assert_red(self.broken("    if argv:\n        # Nothing per tenant is typed", "    if False:\n        # Nothing per tenant is typed"), "settings")

    def test_a_program_that_reads_the_tenants_from_nowhere_is_red(self) -> None:
        # A program whose tenants do not come from the placement reads none, however many are placed.
        module = self.broken("        placed = list_placed(cfg, container)", "        placed = []")
        self.assert_red(module, "hands_over")
        self.assert_red(module, "placement_is_the_tenants")

    def test_a_program_that_reads_the_placement_once_and_remembers_it_is_red(self) -> None:
        # A tenant list kept from an earlier run would keep a removed tenant and miss a new one.
        module = self.broken(
            "def list_placed(cfg: Config, container: str) -> list[Placed]:",
            "_KEPT: list[list[Placed]] = []\n\n\ndef list_placed(cfg: Config, container: str) -> list[Placed]:\n"
            "    if not _KEPT:\n        _KEPT.append(_read_placed(cfg, container))\n    return _KEPT[0]\n\n\n"
            "def _read_placed(cfg: Config, container: str) -> list[Placed]:",
        )
        self.assert_red(module, "placement_is_the_tenants")

    def test_a_program_that_leaves_the_colour_out_of_the_check_is_red(self) -> None:
        # The router answers 503 to a check that names no colour, so both would read as not serving.
        self.assert_red(self.broken("headers={COLOUR_HEADER: target.upstream}", "headers={}"), "hands_over")

    def test_a_program_that_names_the_same_colour_twice_is_red(self) -> None:
        self.assert_red(self.broken("f'{ip}:{port + colour_offset}'", "f'{ip}:{port}'"), "hands_over")

    def test_a_program_that_asks_the_wrong_port_is_red(self) -> None:
        module = self.broken("PORT_HEALTH_OFFSET = 2", "PORT_HEALTH_OFFSET = 1")
        self.assert_red(module, "hands_over")
        self.assert_red(module, "offsets")

    def test_a_program_whose_offsets_drift_from_the_claim_line_is_red(self) -> None:
        # The invariant is held in two copies, the program's and the vendored claim line; each is broken in turn.
        self.assert_red(self.broken("PORT_B_OFFSET = 1", "PORT_B_OFFSET = 2"), "offsets")
        self.assert_red(self.broken("PORT_A_OFFSET = 0", "PORT_A_OFFSET = 1"), "offsets")
        real = load(PROGRAM, "health_collect_for_claim")
        text = CLAIM.read_text()
        check_the_port_offsets_are_the_tenant_entry_claim(real, text)
        for target, replacement in (
            ("port_b={port + 1}", "port_b={port + 2}"),
            ("port_health={port + 2}", "port_health={port + 3}"),
            ("port_a={port}", "port_a={port + 1}"),
        ):
            self.assertEqual(text.count(target), 1, f"the claim sabotage target must occur exactly once: {target!r}")
            with self.assertRaises(AssertionError):
                check_the_port_offsets_are_the_tenant_entry_claim(real, text.replace(target, replacement))

    def test_a_program_that_guesses_an_address_for_an_unknown_host_is_red(self) -> None:
        self.assert_red(self.broken("dict(cfg.hosts).get(placed.host)", "dict(cfg.hosts).get(placed.host, '127.0.0.1')"), "no_address")

    def test_a_program_that_refuses_a_port_that_fits_is_red(self) -> None:
        # The range's last port is allowed; a program that shortens it would never ask a tenant at the end.
        self.assert_red(self.broken("health_port > PORT_MAX", "health_port > PORT_MAX - 5"), "no_address")

    def test_a_program_that_takes_any_placement_is_red(self) -> None:
        self.assert_red(self.broken("or type(port) is not int or not PORT_MIN <= port <= PORT_MAX", ""), "placement_contract")
        self.assert_red(self.broken("    if len({entry.slug for entry in placed}) != len(placed):", "    if False:"), "placement_contract")
        self.assert_red(self.broken("or set(document) != {'tenants'}", ""), "placement_contract")

    def test_a_program_that_runs_the_placement_without_checking_its_exit_is_red(self) -> None:
        self.assert_red(self.broken("    if done.returncode != 0:\n        # The step's own line", "    if False:\n        # The step's own line"), "placement_contract")


class ServiceSabotage(unittest.TestCase):
    """The real service unit, broken in one named place, must turn the hardening check red."""

    text: str

    @classmethod
    def setUpClass(cls) -> None:
        cls.text = SERVICE.read_text()
        cls.module = load(PROGRAM, "health_collect_for_service")

    def assert_red(self, target: str, replacement: str) -> None:
        found = self.text.count(target)
        self.assertEqual(found, 1, f"the sabotage target must occur exactly once, found {found}: {target!r}")
        with self.assertRaises(AssertionError):
            check_the_service_is_hardened_and_keeps_the_docker_socket(self.module, self.text.replace(target, replacement))

    def test_the_real_unit_passes(self) -> None:
        check_the_service_is_hardened_and_keeps_the_docker_socket(self.module, self.text)

    def test_a_unit_with_a_writable_file_system_is_red(self) -> None:
        self.assert_red("ProtectSystem=strict\n", "ProtectSystem=full\n")
        self.assert_red("ProtectSystem=strict\n", "ProtectSystem=strict\nReadWritePaths=/var/lib\n")

    def test_a_unit_that_can_see_the_homes_is_red(self) -> None:
        self.assert_red("ProtectHome=tmpfs\n", "")
        self.assert_red("ProtectHome=tmpfs\n", "ProtectHome=read-only\n")

    def test_a_unit_that_keeps_a_capability_is_red(self) -> None:
        self.assert_red("CapabilityBoundingSet=\n", "CapabilityBoundingSet=CAP_DAC_OVERRIDE\n")
        self.assert_red("CapabilityBoundingSet=\n", "")

    def test_a_unit_that_opens_other_socket_families_is_red(self) -> None:
        self.assert_red("AF_UNIX AF_INET AF_INET6", "AF_UNIX AF_INET AF_INET6 AF_NETLINK")
        self.assert_red("AF_UNIX AF_INET AF_INET6", "AF_INET AF_INET6")

    def test_a_unit_that_cannot_reach_the_docker_socket_or_the_network_is_red(self) -> None:
        self.assert_red("PrivateDevices=yes\n", "PrivateDevices=yes\nPrivateNetwork=yes\n")
        self.assert_red("PrivateDevices=yes\n", "PrivateDevices=yes\nInaccessiblePaths=/run\n")
        self.assert_red("PrivateDevices=yes\n", "PrivateDevices=yes\nUser=nobody\n")

    def test_a_unit_that_drops_one_protection_is_red(self) -> None:
        for name in (
            "PrivateDevices", "ProtectKernelTunables", "ProtectKernelModules", "ProtectKernelLogs",
            "ProtectControlGroups", "LockPersonality", "RestrictNamespaces",
        ):
            with self.subTest(directive=name):
                self.assert_red(f"{name}=yes\n", "")
        self.assert_red("SystemCallFilter=@system-service\n", "")


if __name__ == "__main__":
    unittest.main()

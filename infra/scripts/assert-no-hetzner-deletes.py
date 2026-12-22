#!/usr/bin/env python3
"""Refuse a Pulumi plan that destroys a protected Hetzner resource.

Usage:
    assert-no-hetzner-deletes.py <preview.json>
    assert-no-hetzner-deletes.py --self-test
    assert-no-hetzner-deletes.py --verify-coverage <program-dir>

Exit 0/1/2 for clean/finding/usage-error.
See assert-no-hetzner-deletes.md#module-overview for what this cannot prove.
"""

import contextlib
import io
import json
import pathlib
import re
import sys

# Every instance of these types is protected, in every Hetzner stack. The
# comment on each is what deleting one costs.
PROTECTED_TYPES = {
    # app1 is the Ghost compute host; db1 holds every tenant's database.
    "hcloud:index/server:Server",
    # Replacing the network detaches every attached server in one operation,
    # and a network cannot be moved or resized in place.
    "hcloud:index/network:Network",
    # The subnet type exposes no `deleteProtection` input, so Pulumi's
    # `protect: true` and this gate are the only things standing in the way.
    "hcloud:index/networkSubnet:NetworkSubnet",
    # Deleting a firewall leaves its host open to the internet with nothing
    # else noticing.
    "hcloud:index/firewall:Firewall",
    # A released primary IP is a DNS change at the registrar before anything
    # serves again. app1's pair are first-class resources of this very stack.
    "hcloud:index/primaryIp:PrimaryIp",
}

# What `--verify-coverage` expects to find declared in each program directory,
# keyed by the directory's basename. Deliberately not derived from
# PROTECTED_TYPES: the hosts arrive via `Host` from @branchleft/hetzner-host
# rather than a bare `hcloud.Server` constructor, and the primary IPs are the
# component's own children.
COVERAGE_BY_DIR = {
    # infra/hosts/index.ts declares app1 and db1 through the Host component.
    "hosts": {"Host"},
    # infra/demo-host/index.ts declares demo1 from bare hcloud resources.
    "demo-host": {"hcloud.Server", "hcloud.Firewall", "hcloud.PrimaryIp"},
}

# The Pulumi step ops that leave a protected resource as it is. Default deny:
# any op not listed here, including one this guard has never seen, is reported
# on a protected type. A new Pulumi op name therefore fails closed until someone
# reviews it and adds it here.
HARMLESS_OPS = frozenset({"same", "create", "update", "read", "refresh", "import"})


def _split_urn(urn: str) -> tuple[str, str]:
    """Return (type token, logical name) from a Pulumi URN.

    A URN is `urn:pulumi:<stack>::<project>::<type>::<name>`, and `<type>` is
    itself `::`-free while a parent chain would appear as `<parent>$<type>`.
    Splitting from the right is therefore correct for both shapes -- and the
    parent-chain shape is the normal one here, because `Host` parents its
    server, firewall and primary IPs.
    """
    parts = urn.rsplit("::", 2)
    if len(parts) != 3:
        raise ValueError(f"not a resource URN: {urn!r}")
    return parts[1].rsplit("$", 1)[-1], parts[2]


def destructive_steps(plan: dict) -> list[tuple[str, str]]:
    """Return (name, op) for every protected resource this plan would destroy.

    Raises ValueError if `plan` is not a preview plan, rather than returning
    an empty list -- "I could not find any steps" and "there are no
    destructive steps" must not share an exit code.
    """
    steps = plan.get("steps")
    if not isinstance(steps, list):
        raise ValueError("no 'steps' array in the preview JSON")

    found: list[tuple[str, str]] = []
    for step in steps:
        if not isinstance(step, dict):
            raise ValueError(f"malformed step entry: {step!r}")
        op = step.get("op")
        urn = step.get("urn")
        if not isinstance(op, str) or not isinstance(urn, str):
            raise ValueError(f"step missing op/urn: {step!r}")
        type_token, name = _split_urn(urn)
        if type_token in PROTECTED_TYPES and op not in HARMLESS_OPS:
            found.append((name, op))
    return sorted(found)


def _declaration_pattern(constructor: str) -> re.Pattern[str]:
    """Match a resource *declaration*, not a mention of the same text.

    A bare substring search reports a false pass: a constructor that has been
    refactored away usually survives elsewhere as a comment or an import.
    """
    return re.compile(rf"\bnew\s+{re.escape(constructor)}\s*\(")


def verify_coverage(program_dir: str) -> int:
    """Fail if a directory's expected constructors are no longer declared.

    The quiet way this gate dies: a resource migrates out of the program (into
    a package, into another project) while the plan check keeps passing on
    whatever is left. Nothing errors, and the type the map promised this
    directory declares is no longer anything this repository reviews. Failing
    here forces the map -- and therefore the guard's actual coverage -- to be
    updated in the same change that moves the resource.
    """
    directory = pathlib.Path(program_dir)
    if not directory.is_dir():
        print(f"::error::not a directory: {program_dir}")
        return 1

    expected = COVERAGE_BY_DIR.get(directory.resolve().name)
    if expected is None:
        print(
            f"::error::no coverage expectations recorded for {program_dir!r} "
            f"(known: {', '.join(sorted(COVERAGE_BY_DIR))}). A program dir this "
            "guard has never heard of must be added to COVERAGE_BY_DIR, not "
            "waved through."
        )
        return 1

    sources = sorted(directory.glob("*.ts"))
    if not sources:
        print(f"::error::no .ts files found in {program_dir}; nothing was checked")
        return 1

    blob = "\n".join(path.read_text(encoding="utf-8") for path in sources)

    missing = [
        ctor for ctor in sorted(expected) if not _declaration_pattern(ctor).search(blob)
    ]
    if missing:
        print(
            f"::error::these constructors are expected in {program_dir}/*.ts but "
            f"no longer appear: {', '.join(missing)}. Either the resource moved "
            "and COVERAGE_BY_DIR was not updated -- in which case the guard's "
            "coverage map is stale -- or it was removed on purpose and belongs "
            "out of the map in the same change. A mention in a comment or an "
            "import does not count."
        )
        return 1

    print(
        f"OK: all {len(expected)} expected constructors still declared across "
        f"{len(sources)} program files in {program_dir}."
    )
    return 0


_STACK = "urn:pulumi:production::branchleft-ghost-platform-hosts::"
# The hosts are children of the Host component, so their type segments carry
# the parent chain the URN splitter has to see through.
_URN_APP1 = f"{_STACK}branchleft:hetzner:Host$hcloud:index/server:Server::app1"
_URN_DB1 = f"{_STACK}branchleft:hetzner:Host$hcloud:index/server:Server::db1"
_URN_APP1_FW = f"{_STACK}branchleft:hetzner:Host$hcloud:index/firewall:Firewall::app1-firewall"
_URN_APP1_IPV4 = f"{_STACK}branchleft:hetzner:Host$hcloud:index/primaryIp:PrimaryIp::app1-ipv4"
# app1, not db1: a private-only host carries its network inline on the server
# and declares no separate attachment resource, so app1's is the only
# attachment this stack can ever plan a delete for.
_URN_ATTACH = (
    f"{_STACK}branchleft:hetzner:Host$hcloud:index/serverNetwork:ServerNetwork::app1-network"
)
_NET_STACK = "urn:pulumi:production::branchleft-hetzner-network::"
_URN_NETWORK = f"{_NET_STACK}hcloud:index/network:Network::platform"


def _plan(*steps: tuple[str, str]) -> dict:
    return {"steps": [{"op": op, "urn": urn} for op, urn in steps]}


def _quarantine(fn, *args):
    """Run fn with stdout captured, returning its result and what it printed.

    `verify_coverage` emits `::error::`-prefixed lines on the failure fixtures
    by design, and that prefix is a GitHub Actions annotation trigger. Letting
    it through would flag a fully passing self-test run as an error in the
    Actions UI, indistinguishable from a real one.
    """
    buffer = io.StringIO()
    with contextlib.redirect_stdout(buffer):
        result = fn(*args)
    return result, buffer.getvalue()


def _print_quarantined(output: str, ok: bool) -> None:
    label = (
        "fixture output, expected -- not a gate failure"
        if ok
        else "fixture output -- this case FAILED, inspect"
    )
    lines = output.rstrip("\n").splitlines()
    if not lines:
        if not ok:
            print(f"    ({label}, but nothing was captured -- inspect verify_coverage)")
        return
    for line in lines:
        print(f"    {label}: {line}")


_HOSTS_SOURCE = (
    "export const app1 = new Host({ name: 'app1' });\n"
    "export const db1 = new Host({ name: 'db1' });\n"
)


def _coverage_self_test() -> int:
    """Prove `--verify-coverage` still tells a declaration from a mention."""
    import tempfile

    refactored = _HOSTS_SOURCE.replace("new Host(", "new somethingElse(", 2) + (
        # The old constructor survives as a comment and an import -- the exact
        # shape that made a substring check report a clean pass.
        "\n// was new Host before the refactor\n"
        "import { Host } from '@branchleft/hetzner-host';\n"
    )

    cases = [
        ("hosts", "hosts, everything declared", _HOSTS_SOURCE, 0),
        ("hosts", "hosts, Host no longer constructed", refactored, 1),
    ]

    failed = False
    with tempfile.TemporaryDirectory() as root:
        for dirname, name, source, expected in cases:
            directory = pathlib.Path(root) / name.replace(" ", "_").replace(",", "") / dirname
            directory.mkdir(parents=True)
            (directory / "program.ts").write_text(source, encoding="utf-8")
            actual, output = _quarantine(verify_coverage, str(directory))
            ok = actual == expected
            failed |= not ok
            print(f"{'PASS' if ok else 'FAIL'}: coverage, {name} -> exit {actual} (expected {expected})")
            _print_quarantined(output, ok)

        unknown = pathlib.Path(root) / "some-new-project"
        unknown.mkdir()
        (unknown / "program.ts").write_text(_HOSTS_SOURCE, encoding="utf-8")
        actual, output = _quarantine(verify_coverage, str(unknown))
        ok = actual == 1
        failed |= not ok
        print(f"{'PASS' if ok else 'FAIL'}: coverage, unknown program dir -> exit {actual} (expected 1)")
        _print_quarantined(output, ok)

        empty = pathlib.Path(root) / "hosts"
        empty.mkdir()
        actual, output = _quarantine(verify_coverage, str(empty))
        ok = actual == 1
        failed |= not ok
        print(f"{'PASS' if ok else 'FAIL'}: coverage, no .ts files -> exit {actual} (expected 1)")
        _print_quarantined(output, ok)

    return 1 if failed else 0


def self_test() -> int:
    cases: list[tuple[str, dict, list[tuple[str, str]]]] = [
        ("clean create-only plan", _plan(("create", _URN_APP1), ("create", _URN_DB1)), []),
        ("no-op plan", _plan(("same", _URN_APP1), ("same", _URN_APP1_FW)), []),
        ("updating the firewall's rules is not a destroy", _plan(("update", _URN_APP1_FW)), []),
        ("outright delete", _plan(("delete", _URN_DB1)), [("db1", "delete")]),
        (
            "replacement, which a regex gate keyed on '(delete)' would miss",
            _plan(("replace", _URN_APP1)),
            [("app1", "replace")],
        ),
        (
            "the create half of a replacement still counts",
            _plan(("create-replacement", _URN_APP1_IPV4)),
            [("app1-ipv4", "create-replacement")],
        ),
        (
            "another stack's network is caught if it ever appears here",
            _plan(("delete", _URN_NETWORK)),
            [("platform", "delete")],
        ),
        (
            "a network attachment is deliberately deletable",
            _plan(("delete", _URN_ATTACH)),
            [],
        ),
        (
            "one protected delete hidden among permitted churn",
            _plan(
                ("create", _URN_ATTACH),
                ("delete", _URN_ATTACH),
                ("update", _URN_APP1),
                ("delete", _URN_APP1_FW),
            ),
            [("app1-firewall", "delete")],
        ),
        (
            "a step kind this guard does not know is reported on a protected type",
            _plan(("zz-unknown-kind", _URN_APP1)),
            [("app1", "zz-unknown-kind")],
        ),
        (
            "a step kind this guard does not know is not reported on an unprotected type",
            _plan(("zz-unknown-kind", _URN_ATTACH)),
            [],
        ),
        *(
            (
                f"{op} on a protected type is reported",
                _plan((op, _URN_APP1)),
                [("app1", op)],
            )
            for op in (
                "delete",
                "replace",
                "create-replacement",
                "delete-replaced",
                "read-replacement",
                "import-replacement",
                "discard",
                "discard-replaced",
                "remove-pending-replace",
            )
        ),
        *(
            (
                f"{op} on a protected type is not reported",
                _plan((op, _URN_APP1)),
                [],
            )
            for op in ("same", "create", "update", "read", "refresh", "import")
        ),
        ("empty plan", _plan(), []),
    ]

    failed = False
    for name, plan, expected in cases:
        actual = destructive_steps(plan)
        ok = actual == expected
        failed |= not ok
        print(f"{'PASS' if ok else 'FAIL'}: {name} -> {actual!r} (expected {expected!r})")

    for name, bad in [
        ("plan with no steps key", {}),
        ("steps is not a list", {"steps": "nope"}),
        ("step missing urn", {"steps": [{"op": "delete"}]}),
        ("urn is not a resource urn", {"steps": [{"op": "delete", "urn": "urn:pulumi:x"}]}),
    ]:
        try:
            destructive_steps(bad)
        except ValueError:
            print(f"PASS: {name} raises rather than reporting clean")
        else:
            failed = True
            print(f"FAIL: {name} returned clean instead of raising")

    failed |= _coverage_self_test() != 0

    if failed:
        print("\nThis gate no longer behaves as written. It would report success")
        print("against a plan that destroys a Hetzner production resource.")
    return 1 if failed else 0


def main(argv: list[str]) -> int:
    if len(argv) == 2 and argv[1] == "--self-test":
        return self_test()
    if len(argv) == 3 and argv[1] == "--verify-coverage":
        return verify_coverage(argv[2])
    if len(argv) != 2:
        print(__doc__)
        return 2

    try:
        with open(argv[1], encoding="utf-8") as handle:
            plan = json.load(handle)
    except (OSError, json.JSONDecodeError) as error:
        # Must fail. Treating an unreadable plan as an empty one would report
        # "nothing will be destroyed" without having looked at anything.
        print(f"::error::cannot read preview JSON: {error}")
        return 1

    try:
        found = destructive_steps(plan)
    except ValueError as error:
        print(f"::error::preview JSON is not a plan this gate understands: {error}")
        return 1

    if found:
        detail = ", ".join(f"{name} ({op})" for name, op in found)
        print(
            f"::error::this apply would DESTROY Hetzner production infrastructure: {detail}. "
            "Nothing has been applied. If the destruction is genuinely intended it "
            "is a gated migration run by the platform owner, not a merge."
        )
        return 1

    steps = plan.get("steps", [])
    summary = plan.get("changeSummary", {})
    print(
        "OK: no protected Hetzner resource is destroyed by this plan "
        f"({len(steps)} steps checked, changeSummary={summary})."
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

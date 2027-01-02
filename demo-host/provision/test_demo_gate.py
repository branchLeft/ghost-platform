#!/usr/bin/env python3
"""Tests for demo_gate.py, branchleft-demo-gate.service and
branchleft-demo-gate.tmpfiles. Run: python3 -m unittest test_demo_gate."""

from __future__ import annotations

import grp
import json
import os
import re
import stat
import unittest
from pathlib import Path

import demo_gate as dg
import render_demo_site

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
UNIT = (HERE / "branchleft-demo-gate.service").read_text(encoding="utf-8")
TMPFILES = (HERE / "branchleft-demo-gate.tmpfiles").read_text(encoding="utf-8")
GOLDEN = json.loads((HERE / "state-dirs.golden.json").read_text(encoding="utf-8"))

IMAGE = f"{dg.GATE_IMAGE_NAME}@sha256:" + "d6" * 32


def _stat(mode: int, uid: int, size: int = 0) -> os.stat_result:
    return os.stat_result((mode, 0, 0, 1, uid, 0, size, 0, 0, 0))


class FakeHost:
    """An lstat over a dict of path -> stat result; anything else is missing."""

    def __init__(self, **overrides: os.stat_result | None) -> None:
        self.entries: dict[str, os.stat_result | None] = {
            dg.SIGNING_KEY_DIR: _stat(stat.S_IFDIR | 0o755, 0),
            dg.SIGNING_KEY_FILE: _stat(stat.S_IFREG | 0o400, dg.GATE_UID, 32),
            dg.TRAFFIC_COUNTER_DIR: _stat(stat.S_IFDIR | 0o755, dg.GATE_UID),
        }
        for key, value in overrides.items():
            self.entries[getattr(dg, key)] = value

    def lstat(self, path: str) -> os.stat_result:
        found = self.entries.get(path)
        if found is None:
            raise FileNotFoundError(2, "No such file or directory", path)
        return found


def _group(gid: int):
    return lambda name: grp.struct_group((name, "x", gid, []))


def _no_group(name: str) -> grp.struct_group:
    raise KeyError(name)


class ValidateImageTests(unittest.TestCase):
    def test_the_gate_pinned_by_digest_is_accepted(self):
        self.assertEqual(dg.validate_image(IMAGE), IMAGE)

    def test_anything_else_is_refused(self):
        for bad in (
            None,
            "",
            f"{dg.GATE_IMAGE_NAME}:latest",
            f"{dg.GATE_IMAGE_NAME}:sha256-" + "d6" * 32,
            f"ghcr.io/{IMAGE}",
            IMAGE.replace(dg.GATE_IMAGE_NAME, "branchleft/drain-sidecar"),
            IMAGE.replace(dg.GATE_IMAGE_NAME, "branchleft/demo-gate-arrival"),
            IMAGE.replace(dg.GATE_IMAGE_NAME, "ghcr.io/branchleft/ghost-tenant"),
            IMAGE.upper(),
            IMAGE + "\n",
            IMAGE[:-1],
            f" {IMAGE}",
        ):
            with self.subTest(bad=bad), self.assertRaises(dg.GateError):
                dg.validate_image(bad)


class SigningKeyTests(unittest.TestCase):
    def test_a_0400_key_of_the_gates_uid_in_a_root_directory_is_accepted(self):
        dg.verify_signing_key(FakeHost().lstat)

    def test_a_missing_key_refuses(self):
        with self.assertRaisesRegex(dg.GateError, "cannot be inspected"):
            dg.verify_signing_key(FakeHost(SIGNING_KEY_FILE=None).lstat)

    def test_a_key_that_is_not_exactly_right_refuses(self):
        for name, entry in (
            ("symlink", _stat(stat.S_IFLNK | 0o777, dg.GATE_UID, 32)),
            ("directory", _stat(stat.S_IFDIR | 0o400, dg.GATE_UID, 32)),
            ("root-owned", _stat(stat.S_IFREG | 0o400, 0, 32)),
            ("another uid", _stat(stat.S_IFREG | 0o400, dg.GATE_UID + 1, 32)),
            ("group-readable", _stat(stat.S_IFREG | 0o440, dg.GATE_UID, 32)),
            ("owner-writable", _stat(stat.S_IFREG | 0o600, dg.GATE_UID, 32)),
            ("world-readable", _stat(stat.S_IFREG | 0o404, dg.GATE_UID, 32)),
            ("31 bytes", _stat(stat.S_IFREG | 0o400, dg.GATE_UID, 31)),
            ("empty", _stat(stat.S_IFREG | 0o400, dg.GATE_UID, 0)),
        ):
            with self.subTest(name), self.assertRaises(dg.GateError):
                dg.verify_signing_key(FakeHost(SIGNING_KEY_FILE=entry).lstat)

    def test_a_key_directory_others_could_write_or_own_refuses(self):
        for name, entry in (
            ("missing", None),
            ("group-writable", _stat(stat.S_IFDIR | 0o775, 0)),
            ("world-writable", _stat(stat.S_IFDIR | 0o757, 0)),
            ("gate-owned", _stat(stat.S_IFDIR | 0o755, dg.GATE_UID)),
            ("a file", _stat(stat.S_IFREG | 0o755, 0)),
            ("a symlink", _stat(stat.S_IFLNK | 0o777, 0)),
        ):
            with self.subTest(name), self.assertRaises(dg.GateError):
                dg.verify_signing_key(FakeHost(SIGNING_KEY_DIR=entry).lstat)


class TrafficCounterDirTests(unittest.TestCase):
    def test_the_gates_own_0755_directory_is_accepted(self):
        dg.verify_traffic_counter_dir(FakeHost().lstat)

    def test_anything_else_refuses(self):
        for name, entry in (
            ("missing", None),
            ("root-owned", _stat(stat.S_IFDIR | 0o755, 0)),
            ("group-writable", _stat(stat.S_IFDIR | 0o775, dg.GATE_UID)),
            ("a symlink", _stat(stat.S_IFLNK | 0o777, dg.GATE_UID)),
            ("a file", _stat(stat.S_IFREG | 0o755, dg.GATE_UID)),
        ):
            with self.subTest(name), self.assertRaises(dg.GateError):
                dg.verify_traffic_counter_dir(FakeHost(TRAFFIC_COUNTER_DIR=entry).lstat)


class RunArgumentsTests(unittest.TestCase):
    ARGS = dg.run_arguments(image=IMAGE, group=997)

    def _option(self, flag: str) -> list[str]:
        return [self.ARGS[i + 1] for i, a in enumerate(self.ARGS) if a == flag]

    def test_it_runs_the_pinned_image_last_and_never_pulls(self):
        self.assertEqual(self.ARGS[:3], [dg.DOCKER, "run", "--rm"])
        self.assertEqual(self.ARGS[-1], IMAGE)
        self.assertEqual(self._option("--pull"), ["never"])

    def test_it_is_in_the_host_network_namespace_and_publishes_nothing(self):
        self.assertEqual(self._option("--network"), ["host"])
        for flag in ("-p", "--publish", "-P", "--publish-all"):
            self.assertNotIn(flag, self.ARGS)

    def test_it_runs_as_uid_1000_with_only_the_brokers_group_added(self):
        self.assertEqual(self._option("--user"), [f"{dg.GATE_UID}:{dg.GATE_UID}"])
        self.assertEqual(self._option("--group-add"), ["997"])

    def test_it_is_read_only_with_every_capability_dropped_and_no_new_privileges(self):
        self.assertIn("--read-only", self.ARGS)
        self.assertEqual(self._option("--cap-drop"), ["ALL"])
        self.assertNotIn("--cap-add", self.ARGS)
        self.assertEqual(self._option("--security-opt"), ["no-new-privileges:true"])
        for flag in ("--privileged", "--pid", "--ipc", "--userns", "-v", "--volume"):
            self.assertNotIn(flag, self.ARGS)

    def test_it_mounts_exactly_the_four_paths_and_only_the_counter_writable(self):
        self.assertEqual(
            sorted(self._option("--mount")),
            sorted([
                f"type=bind,src={dg.SLOTS_DIR},dst={dg.SLOTS_DIR},readonly",
                f"type=bind,src={dg.LEASE_DIR},dst={dg.LEASE_DIR},readonly",
                f"type=bind,src={dg.TRAFFIC_COUNTER_DIR},dst={dg.TRAFFIC_COUNTER_DIR}",
                f"type=bind,src={dg.SIGNING_KEY_FILE},dst={dg.SIGNING_KEY_FILE},readonly",
            ]),
        )

    def test_its_environment_is_exactly_the_gates_settings(self):
        env = dict(item.split("=", 1) for item in self._option("-e"))
        self.assertEqual(
            env,
            {
                "LISTEN_HOST": "127.0.0.1",
                "PORT": "8080",
                "GATE_TRUSTED_PROXIES": "127.0.0.1",
                "GATE_SIGNING_KEY_FILE": dg.SIGNING_KEY_FILE,
                "GATE_SLOTS_FILE": dg.SLOTS_FILE,
                "GATE_LEASE_DIR": dg.LEASE_DIR,
                "GATE_TRAFFIC_COUNTER_DIR": dg.TRAFFIC_COUNTER_DIR,
            },
        )

    def test_the_trial_page_address_is_passed_through_when_given(self):
        trial = "https://portal.example/trial"
        args = dg.run_arguments(image=IMAGE, group=997, trial_page_url=trial)
        self.assertIn(f"GATE_TRIAL_PAGE_URL={trial}", args)
        self.assertEqual(args[-1], IMAGE)

    def test_the_trial_page_address_is_absent_when_not_given(self):
        self.assertFalse(any(a.startswith("GATE_TRIAL_PAGE_URL=") for a in self.ARGS))

    def test_the_container_name_is_the_one_the_unit_removes(self):
        self.assertEqual(self._option("--name"), [dg.CONTAINER_NAME])
        self.assertIn(f"ExecStartPre=-/usr/bin/docker rm -f {dg.CONTAINER_NAME}\n", UNIT)
        self.assertIn(f"ExecStopPost=-/usr/bin/docker rm -f {dg.CONTAINER_NAME}\n", UNIT)


class MainTests(unittest.TestCase):
    def _main(self, environ, host=None, lookup=None):
        calls: list[tuple[str, list[str]]] = []
        original = dg.checked_arguments

        def checked(env):
            return original(
                env, lstat=(host or FakeHost()).lstat, lookup=lookup or _group(997)
            )

        dg.checked_arguments = checked  # type: ignore[assignment]
        try:
            code = dg.main(["run"], environ=environ, execv=lambda p, a: calls.append((p, a)))
        finally:
            dg.checked_arguments = original  # type: ignore[assignment]
        return code, calls

    def test_every_check_passing_execs_docker_with_the_checked_arguments(self):
        code, calls = self._main({dg.IMAGE_VARIABLE: IMAGE})
        self.assertEqual(code, 0)
        self.assertEqual(calls, [(dg.DOCKER, dg.run_arguments(image=IMAGE, group=997))])

    def test_the_trial_page_address_comes_from_the_launchers_environment(self):
        trial = "https://portal.example/trial"
        _, calls = self._main({dg.IMAGE_VARIABLE: IMAGE, "GATE_TRIAL_PAGE_URL": trial})
        self.assertIn(f"GATE_TRIAL_PAGE_URL={trial}", calls[0][1])

    def test_an_empty_or_unset_trial_page_address_is_not_passed(self):
        cases = (
            {dg.IMAGE_VARIABLE: IMAGE},
            {dg.IMAGE_VARIABLE: IMAGE, "GATE_TRIAL_PAGE_URL": ""},
        )
        for environ in cases:
            with self.subTest(environ=sorted(environ)):
                _, calls = self._main(environ)
                self.assertFalse(any(a.startswith("GATE_TRIAL_PAGE_URL=") for a in calls[0][1]))

    def test_a_refusal_exits_1_and_execs_nothing(self):
        for name, environ, host, lookup in (
            ("no pin", {}, None, None),
            ("a tag", {dg.IMAGE_VARIABLE: f"{dg.GATE_IMAGE_NAME}:latest"}, None, None),
            ("no key", {dg.IMAGE_VARIABLE: IMAGE}, FakeHost(SIGNING_KEY_FILE=None), None),
            ("no counter", {dg.IMAGE_VARIABLE: IMAGE}, FakeHost(TRAFFIC_COUNTER_DIR=None), None),
            ("no broker group", {dg.IMAGE_VARIABLE: IMAGE}, None, _no_group),
        ):
            with self.subTest(name):
                code, calls = self._main(environ, host, lookup)
                self.assertEqual(code, 1)
                self.assertEqual(calls, [])


class UnitFileTests(unittest.TestCase):
    def _lines(self, key: str) -> list[str]:
        return [line.split("=", 1)[1] for line in UNIT.splitlines() if line.startswith(f"{key}=")]

    def test_the_unit_refuses_to_start_without_the_pin_or_the_key(self):
        self.assertEqual(
            sorted(self._lines("AssertPathExists")),
            sorted([dg.IMAGE_ENV_PATH, dg.SIGNING_KEY_FILE]),
        )

    def test_the_pin_file_is_the_one_environment_file(self):
        self.assertEqual(
            self._lines("EnvironmentFile"),
            [dg.IMAGE_ENV_PATH, "-/etc/branchleft/demo-gate.sign-in.env"],
        )

    def test_it_runs_the_installed_launcher_isolated(self):
        self.assertEqual(
            self._lines("ExecStart"),
            ["/usr/bin/python3 -I /usr/local/lib/branchleft/demo_gate.py run"],
        )

    def test_it_needs_docker_and_restarts_on_failure(self):
        self.assertEqual(self._lines("Requires"), ["docker.service"])
        self.assertEqual(self._lines("After"), ["docker.service"])
        self.assertEqual(self._lines("Restart"), ["on-failure"])


class TmpfilesTests(unittest.TestCase):
    def _entries(self) -> dict[str, list[str]]:
        rows = [line.split() for line in TMPFILES.splitlines() if line and not line.startswith("#")]
        return {row[1]: row for row in rows}

    def test_the_counter_is_the_gates_and_readable_by_the_broker(self):
        self.assertEqual(
            self._entries()[dg.TRAFFIC_COUNTER_DIR], ["d", dg.TRAFFIC_COUNTER_DIR, "0755", "1000", "1000", "-"]
        )

    def test_the_counters_parent_and_the_key_directory_are_roots(self):
        for path in (os.path.dirname(dg.TRAFFIC_COUNTER_DIR), dg.SIGNING_KEY_DIR):
            with self.subTest(path):
                self.assertEqual(self._entries()[path], ["d", path, "0755", "root", "root", "-"])

    def test_it_creates_no_key(self):
        self.assertNotIn(dg.SIGNING_KEY_FILE, self._entries())


class DriftGuardTests(unittest.TestCase):
    """This file runs alone on the host, so every shared value is a copy; each
    is held to the file that owns it."""

    def test_listen_and_trust_are_the_edges_gate_environment(self):
        env = dict(
            line.split("=", 1)
            for line in render_demo_site.render_gate_environment().splitlines()
            if line and not line.startswith("#")
        )
        self.assertEqual(env["LISTEN_HOST"], dg.LISTEN_HOST)
        self.assertEqual(env["PORT"], str(dg.PORT))
        self.assertEqual(env["GATE_TRUSTED_PROXIES"], dg.TRUSTED_PROXIES)

    def test_the_shared_paths_are_the_golden_ones(self):
        self.assertEqual(dg.SLOTS_FILE, GOLDEN["brokerSlotsFile"])
        self.assertEqual(dg.SLOTS_DIR, GOLDEN["brokerSlotsDir"])
        self.assertEqual(dg.LEASE_DIR, GOLDEN["brokerLeaseDir"])
        self.assertEqual(dg.TRAFFIC_COUNTER_DIR, GOLDEN["gateTrafficCounterDir"])

    def test_the_uid_is_the_images_own_user(self):
        dockerfile = (ROOT / "services/demo-gate/Dockerfile").read_text(encoding="utf-8")
        self.assertRegex(dockerfile, rf"(?m)^USER {dg.GATE_UID}:{dg.GATE_UID}$")

    def test_the_key_minimum_is_the_gates_own(self):
        cookie = (ROOT / "services/demo-gate/src/cookie.ts").read_text(encoding="utf-8")
        self.assertIn(f"export const MIN_KEY_BYTES = {dg.MIN_KEY_BYTES};", cookie)

    def test_every_variable_passed_is_one_the_gate_reads(self):
        source = "".join(
            (ROOT / "services/demo-gate/src" / name).read_text(encoding="utf-8")
            for name in ("config.ts", "app.ts", "server.ts")
        )
        for item in dg.run_arguments(image=IMAGE, group=0):
            match = re.fullmatch(r"([A-Z_]+)=.*", item)
            if match:
                with self.subTest(match.group(1)):
                    self.assertIn(match.group(1), source)

    def test_the_broker_group_is_the_brokers_unit_group(self):
        unit = (ROOT / "services/broker/systemd/branchleft-broker.service").read_text(
            encoding="utf-8"
        )
        self.assertIn(f"\nGroup={dg.BROKER_GROUP}\n", unit)


class PortalSignInTests(unittest.TestCase):
    URL = "https://portal.example.test/trial/open"

    def _lstat(self, mode: int = 0o700):
        return lambda _path: _stat(stat.S_IFDIR | mode, dg.GATE_UID)

    def test_unset_passes_no_sign_in_setting(self) -> None:
        self.assertIsNone(dg.sign_in_url({}, self._lstat()))
        arguments = dg.run_arguments(image=IMAGE, group=1)
        self.assertFalse([a for a in arguments if "INVITE" in a or "SIGN_IN" in a])

    def test_set_mounts_the_folder_and_passes_both_settings(self) -> None:
        url = dg.sign_in_url({dg.SIGN_IN_VARIABLE: self.URL}, self._lstat())
        arguments = dg.run_arguments(image=IMAGE, group=1, sign_in=url)
        self.assertIn(f"{dg.SIGN_IN_VARIABLE}={self.URL}", arguments)
        self.assertIn(f"GATE_INVITE_STATE_DIR={dg.INVITE_STATE_DIR}", arguments)
        self.assertIn(f"type=bind,src={dg.INVITE_STATE_DIR},dst={dg.INVITE_STATE_DIR}", arguments)
        self.assertEqual(arguments[-1], IMAGE)

    def test_a_bad_address_or_an_open_folder_starts_nothing(self) -> None:
        for url, mode in (("http://portal.example.test", 0o700), (self.URL + "?a=1", 0o700), (self.URL, 0o755)):
            with self.subTest(url=url, mode=mode), self.assertRaises(dg.GateError):
                dg.sign_in_url({dg.SIGN_IN_VARIABLE: url}, self._lstat(mode))


if __name__ == "__main__":
    unittest.main()

#!/usr/bin/env python3
"""Real-Docker proof that `demo_sidecar` finds and stops a Ghost by its Compose labels.

The unit tests in `test_demo_sidecar.py` use a stand-in `docker`. This file
builds a throwaway image `FROM scratch` (one static program, no base image,
so nothing is pulled), starts it as Compose services under the project names
a slot can run under, then asks the real engine through `demo_sidecar`:

- a started service is found by its labels under `demo-<slot>` and under
  `slot-<slot>` (slot 0's project), and `stop-ghost` stops it;
- a container of another slot's project is never found and never stopped;
- a stopped container is found by `ps -a`, and stopping it succeeds.

It runs when `CI=true` or `BRANCHLEFT_REAL_DOCKER=1`, and is skipped
otherwise. Where it runs, a Docker that cannot run `docker compose version`
is a failure, not a skip. Every container and the image are removed in a
cleanup, also when a case fails. The project names are fixed by the slot
naming that `demo_sidecar` looks up, so the cleanup removes anything carrying
those labels before and after each case.
"""

from __future__ import annotations

import os
import platform
import struct
import subprocess
import tempfile
import unittest
import uuid

import demo_sidecar as ds

IMAGE_NAME = "branchleft-sidecar-proof"
COMMAND_TIMEOUT_SECONDS = 180
COMPOSE_LABEL_PROJECT = "com.docker.compose.project"
COMPOSE_LABEL_SERVICE = "com.docker.compose.service"
PROJECTS = ("demo-3", "slot-0", "demo-4")


def pause_program() -> bytes:
    """A static x86-64 Linux ELF that loops on pause(2): 129 bytes, no libc."""
    base = 0x400000
    code = bytes.fromhex("b822000000" "0f05" "ebf7")  # mov eax,34; syscall; jmp to the mov
    size = 64 + 56 + len(code)
    ident = b"\x7fELF" + bytes([2, 1, 1]) + bytes(9)
    header = struct.pack(
        "<16sHHIQQQIHHHHHH", ident, 2, 62, 1, base + 120, 64, 0, 0, 64, 56, 1, 64, 0, 0
    )
    segment = struct.pack("<IIQQQQQQ", 1, 5, 0, base, base, size, size, 0x1000)
    return header + segment + code


def _docker(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [ds.DOCKER, *args],
        capture_output=True,
        text=True,
        timeout=COMMAND_TIMEOUT_SECONDS,
        check=False,
    )


def _compose(directory: str, project: str, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [ds.DOCKER, "compose", "-p", project, "-f", os.path.join(directory, "compose.yml"), *args],
        capture_output=True,
        text=True,
        timeout=COMMAND_TIMEOUT_SECONDS,
        check=False,
    )


def _compose_works() -> bool:
    try:
        return _docker("compose", "version").returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def _enabled() -> bool:
    return os.environ.get("CI") == "true" or os.environ.get("BRANCHLEFT_REAL_DOCKER") == "1"


class StopGhostByLabelRealTests(unittest.TestCase):
    image: str

    @classmethod
    def setUpClass(cls) -> None:
        if not _enabled():
            raise unittest.SkipTest("set CI=true or BRANCHLEFT_REAL_DOCKER=1")
        ci = os.environ.get("CI") == "true"
        if not _compose_works():
            if ci:
                raise AssertionError("docker compose version failed on a CI runner")
            raise unittest.SkipTest("docker compose is not available here")
        if platform.machine() not in ("x86_64", "AMD64"):
            if ci:
                raise AssertionError("the proof program is x86-64; this runner is not")
            raise unittest.SkipTest("the proof program is x86-64 only")
        cls.image = f"{IMAGE_NAME}:{uuid.uuid4().hex[:12]}"
        cls._build_image()
        cls.addClassCleanup(_docker, "rmi", "-f", cls.image)

    @classmethod
    def _build_image(cls) -> None:
        with tempfile.TemporaryDirectory() as context:
            with open(os.path.join(context, "pause"), "wb") as handle:
                handle.write(pause_program())
            os.chmod(os.path.join(context, "pause"), 0o755)
            with open(os.path.join(context, "Dockerfile"), "w", encoding="ascii") as handle:
                # SIGKILL as the stop signal: PID 1 ignores SIGTERM without a handler,
                # so `docker stop` would otherwise wait its full grace period.
                handle.write(
                    "FROM scratch\nCOPY pause /pause\nSTOPSIGNAL SIGKILL\n"
                    'ENTRYPOINT ["/pause"]\n'
                )
            built = _docker("build", "-q", "-t", cls.image, context)
        if built.returncode != 0:
            raise AssertionError(f"building the proof image failed: {built.stderr}")

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.directory = self._tmp.name
        with open(os.path.join(self.directory, "compose.yml"), "w", encoding="ascii") as handle:
            handle.write(
                "services:\n"
                f"  ghost-a:\n    image: '{self.image}'\n    pull_policy: never\n"
                f"  ghost-b:\n    image: '{self.image}'\n    pull_policy: never\n"
            )
        self.addCleanup(self._remove_everything)
        self._remove_everything()

    def _remove_everything(self) -> None:
        for project in PROJECTS:
            _compose(self.directory, project, "down", "-v", "--timeout", "1")
            listed = _docker(
                "ps", "-aq", "--no-trunc", "--filter", f"label={COMPOSE_LABEL_PROJECT}={project}"
            )
            ids = listed.stdout.split()
            if ids:
                _docker("rm", "-f", *ids)

    def _up(self, project: str, service: str) -> str:
        up = _compose(self.directory, project, "up", "-d", "--wait", service)
        self.assertEqual(up.returncode, 0, up.stderr)
        found = _docker(
            "ps", "-q", "--no-trunc",
            "--filter", f"label={COMPOSE_LABEL_PROJECT}={project}",
            "--filter", f"label={COMPOSE_LABEL_SERVICE}={service}",
        )  # fmt: skip
        ids = found.stdout.split()
        self.assertEqual(len(ids), 1, found.stdout)
        return ids[0]

    def _running(self, container_id: str) -> str:
        shown = _docker("inspect", "--format", "{{.State.Running}}", container_id)
        self.assertEqual(shown.returncode, 0, shown.stderr)
        return shown.stdout.strip()

    def test_a_started_ghost_is_found_by_its_labels_under_demo_and_slot_projects(self) -> None:
        for project, slot in (("demo-3", "3"), ("slot-0", "0")):
            with self.subTest(project=project):
                started = self._up(project, "ghost-a")
                found = ds.ghost_container_id(slot, "a", run=subprocess.run)
                self.assertEqual(found, started)
                self.assertEqual(self._running(found), "true")
                _docker("rm", "-f", started)

    def test_stop_ghost_verb_stops_the_started_ghost(self) -> None:
        started = self._up("demo-3", "ghost-a")

        code = ds.main(["stop-ghost", "3", "a"])

        self.assertEqual(code, 0)
        self.assertEqual(self._running(started), "false")

    def test_a_container_of_another_project_is_never_found_or_stopped(self) -> None:
        mine = self._up("demo-3", "ghost-a")
        other = self._up("demo-4", "ghost-a")

        self.assertEqual(ds.ghost_container_id("3", "a", run=subprocess.run), mine)
        ds.stop_ghost("3", "a", run=subprocess.run)

        self.assertEqual(self._running(mine), "false")
        self.assertEqual(self._running(other), "true")

    def test_a_stopped_ghost_is_found_by_ps_a_and_stopping_it_succeeds(self) -> None:
        started = self._up("demo-3", "ghost-a")
        _docker("stop", started)
        self.assertEqual(self._running(started), "false")

        found = ds._ghost_ids("3", "a", run=subprocess.run, docker=ds.DOCKER, every_state=True)
        self.assertEqual(found, [started])
        ds.stop_ghost("3", "a", run=subprocess.run)

        self.assertEqual(self._running(started), "false")


if __name__ == "__main__":
    unittest.main()

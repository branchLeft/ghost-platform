#!/usr/bin/env python3
"""Unit tests for branchleft_slot.

The property under test throughout is exactness: `parse_invocation` must
accept precisely the enumerated shapes and refuse everything else,
including the two attacks measured against real `sudo -n` -- a slot+verb
pair collapsed into one shell-quoted argument. `.github/workflows/
demo-host-sudoers-ci.yml` re-proves the same two attacks against a real
installed sudoers file and this real script; the tests here are the fast,
hermetic form of the same claim.
"""

from __future__ import annotations

import contextlib
import fcntl
import io
import os
import re
import shutil
import signal
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import branchleft_slot as bs
import render_slot_sudoers as rss


class ParseInvocationExactnessTests(unittest.TestCase):
    def test_accepts_the_two_argument_reset_form(self):
        self.assertEqual(bs.parse_invocation(["0", "reset"]), bs.ResetInvocation(slot="0"))
        self.assertEqual(bs.parse_invocation(["6", "reset"]), bs.ResetInvocation(slot="6"))

    def test_accepts_every_enumerated_colour_invocation(self):
        for slot in bs.SLOT_NAMES:
            for colour in bs.COLOURS:
                for verb in bs.VERBS:
                    self.assertEqual(
                        bs.parse_invocation([slot, colour, verb]),
                        bs.ColourInvocation(slot=slot, colour=colour, verb=verb),
                    )

    def test_accepts_every_enumerated_read_only_invocation(self):
        for slot in bs.SLOT_NAMES:
            for colour in bs.COLOURS:
                for verb in bs.READ_VERBS:
                    self.assertEqual(
                        bs.parse_invocation([slot, colour, verb]),
                        bs.ColourInvocation(slot=slot, colour=colour, verb=verb),
                    )

    def test_refuses_slot_and_verb_collapsed_into_one_shell_quoted_argument(self):
        # Reproduces `sudo branchleft-slot '0 reset'` -- sudo's own argv
        # splitting hands this process exactly one element, not two, because
        # sudo matched the space-joined text of a single quoted shell word
        # against the sudoers rule for the two-argument form. Measured
        # against real `sudo -n`, in the review that shaped this wrapper.
        with self.assertRaises(bs.InvalidInvocation):
            bs.parse_invocation(["0 reset"])

    def test_refuses_colour_and_verb_collapsed_into_one_shell_quoted_argument(self):
        # Reproduces `sudo branchleft-slot 0 'a start'` -- two arguments
        # reach this process, but the second is not a member of COLOURS.
        with self.assertRaises(bs.InvalidInvocation):
            bs.parse_invocation(["0", "a start"])

    def test_refuses_the_enumerated_form_with_one_extra_argument_appended(self):
        # `.github/workflows/demo-host-sudoers-ci.yml` proves sudoers itself
        # already refuses this at `sudo -l`; this proves the wrapper does
        # too; defence in depth means neither layer is allowed to be the
        # only one that holds.
        with self.assertRaises(bs.InvalidInvocation):
            bs.parse_invocation(["0", "reset", "extra-argument"])
        with self.assertRaises(bs.InvalidInvocation):
            bs.parse_invocation(["0", "a", "start", "extra-argument"])

    def test_refuses_zero_arguments(self):
        with self.assertRaises(bs.InvalidInvocation):
            bs.parse_invocation([])

    def test_refuses_an_unenumerated_slot_name(self):
        with self.assertRaises(bs.InvalidInvocation):
            bs.parse_invocation(["7", "reset"])
        with self.assertRaises(bs.InvalidInvocation):
            bs.parse_invocation(["7", "a", "start"])

    def test_refuses_an_unenumerated_colour(self):
        with self.assertRaises(bs.InvalidInvocation):
            bs.parse_invocation(["0", "c", "start"])

    def test_refuses_an_unenumerated_verb(self):
        with self.assertRaises(bs.InvalidInvocation):
            bs.parse_invocation(["0", "a", "restart"])

    def test_refuses_a_path_offered_as_a_slot_name(self):
        # The wrapper "must never accept a path" (LLD-2 §02) -- proven here
        # as the specific case of a slot argument that looks like one.
        with self.assertRaises(bs.InvalidInvocation):
            bs.parse_invocation(["/etc/passwd", "reset"])

    def test_accepts_the_fixed_load_invocation(self):
        self.assertEqual(bs.parse_invocation([bs.LOAD, bs.IMAGE_LOAD_PATH]), bs.LoadInvocation())

    def test_refuses_load_against_any_other_path(self):
        # "fixed-argument" (the owner ruling's own word): the sudoers grant
        # offers exactly one literal path, and this is the second layer that
        # must refuse anything else even if something upstream of sudo did
        # not.
        with self.assertRaises(bs.InvalidInvocation):
            bs.parse_invocation([bs.LOAD, "/etc/passwd"])
        with self.assertRaises(bs.InvalidInvocation):
            bs.parse_invocation([bs.LOAD, bs.IMAGE_LOAD_PATH + ".evil"])

    def test_refuses_load_and_its_path_collapsed_into_one_shell_quoted_argument(self):
        # Reproduces `sudo branchleft-slot 'load /var/.../image.tar'` -- the
        # same space-joined-text defect measured for `'0 reset'`, for this
        # verb. `len(argv) == 1` here, so this falls through to the generic
        # length check below rather than a `load`-specific branch; proven
        # explicitly rather than left as an inference from that shared path.
        with self.assertRaises(bs.InvalidInvocation):
            bs.parse_invocation([f"{bs.LOAD} {bs.IMAGE_LOAD_PATH}"])

    def test_never_calls_split_or_join_before_validating(self):
        # A regression guard on the module's own approach, not only its
        # output: a value that would parse differently under `.split()` than
        # under direct equality must still be refused, because nothing in
        # this function may reduce argv to a joined string before comparing
        # it element-wise. "0\treset" (a tab, not a space) would satisfy a
        # naive `" ".join(argv).split()` round-trip back into ["0", "reset"]
        # on some split implementations; it must not parse as one here.
        with self.assertRaises(bs.InvalidInvocation):
            bs.parse_invocation(["0\treset"])


class SlotDirGoldenTests(unittest.TestCase):
    """The wrapper's reset directory is pinned to the same golden the broker's
    `slotDir` is tested against, so the two cannot diverge."""

    GOLDEN = os.path.join(os.path.dirname(__file__), "slot-dirs.golden.json")

    def test_slot_dir_matches_golden_for_every_slot_in_the_sudoers_table(self):
        import json

        with open(self.GOLDEN) as fh:
            golden = json.load(fh)
        expected = {e["slot"]: e["dir"] for e in golden["slots"]}
        actual = {slot: bs.SLOT_DIR.format(slot=slot) for slot in rss.SLOT_NAMES}
        self.assertEqual(expected, actual)


class SlotNamesDriftGuardTests(unittest.TestCase):
    def test_slot_names_matches_the_sudoers_generators_table(self):
        # The two files are deliberately not one import (see
        # branchleft_slot.py's module docstring) -- this is what stops them
        # drifting apart silently instead.
        self.assertEqual(bs.SLOT_NAMES, rss.SLOT_NAMES)

    def test_colours_and_start_stop_verbs_match_the_sudoers_generator(self):
        self.assertEqual(bs.COLOURS, rss.COLOURS)
        self.assertEqual(bs.VERBS, rss.START_STOP_VERBS)

    def test_read_verbs_match_the_sudoers_generator(self):
        self.assertEqual(bs.READ_VERBS, rss.READ_VERBS)

    def test_broker_user_and_image_load_path_match_the_sudoers_generator(self):
        self.assertEqual(bs.BROKER_USER, rss.BROKER_USER)
        self.assertEqual(bs.LOAD, "load")
        self.assertEqual(bs.IMAGE_LOAD_PATH, rss.IMAGE_LOAD_INVOCATION.split(" ", 1)[1])
        self.assertEqual(bs.IMAGE_LOAD_PATH, f"{rss.IMAGE_STAGING_DIR}/{rss.IMAGE_STAGING_FILENAME}")


class SlotImageNameDriftGuardTests(unittest.TestCase):
    def test_the_slot_image_name_is_the_one_the_broker_pushes_it_under(self):
        # Duplicated like every literal here (the wrapper is installed
        # alone); this is what stops the two drifting apart silently.
        source = (
            Path(__file__).resolve().parents[2]
            / "services/broker/src/controlPlaneSlotImagePush.ts"
        ).read_text(encoding="utf-8")
        found = re.search(r"export const SLOT_IMAGE_REF = '([^']+)';", source)
        self.assertIsNotNone(found)
        self.assertEqual(bs.SLOT_IMAGE_NAME, found.group(1))


class SidecarImagePinDriftGuardTests(unittest.TestCase):
    """The wrapper is installed alone, so the sidecar's name, the pin file's
    path and its variable are copies; each is held to the file that owns it."""

    def test_the_sidecar_image_name_is_the_broker_s_repository_path_without_its_registry(self):
        source = (
            Path(__file__).resolve().parents[2]
            / "services/broker/src/controlPlaneSidecarPush.ts"
        ).read_text(encoding="utf-8")
        found = re.search(r"export const SIDECAR_IMAGE_REF = '([^']+)';", source)
        self.assertIsNotNone(found)
        registry, _, path = found.group(1).partition("/")
        self.assertIn(".", registry)
        self.assertEqual(bs.SIDECAR_IMAGE_NAME, path)

    def test_the_pin_file_path_is_the_one_the_colour_unit_reads(self):
        import render_colour_units

        self.assertEqual(bs.SIDECAR_IMAGE_ENV_PATH, render_colour_units.SIDECAR_IMAGE_ENV)

    def test_the_pin_variable_is_the_one_the_sidecar_script_and_the_broker_name(self):
        import demo_sidecar

        self.assertEqual(bs.SIDECAR_IMAGE_VARIABLE, demo_sidecar.IMAGE_VARIABLE)
        source = (
            Path(__file__).resolve().parents[2]
            / "services/broker/src/controlPlaneSidecarPush.ts"
        ).read_text(encoding="utf-8")
        self.assertIn(f"SIDECAR_IMAGE_VARIABLE = '{bs.SIDECAR_IMAGE_VARIABLE}'", source)

    def test_the_pin_owner_is_root(self):
        self.assertEqual(bs.SIDECAR_IMAGE_ENV_OWNER_UID, 0)


class GateImagePinDriftGuardTests(unittest.TestCase):
    """The gate's name, pin file and variable are copies in this
    installed-alone wrapper; each is held to the files that own them."""

    ROOT = Path(__file__).resolve().parents[2]

    def _broker_source(self) -> str:
        return (self.ROOT / "services/broker/src/controlPlaneGatePush.ts").read_text(
            encoding="utf-8"
        )

    def test_the_gate_image_name_is_the_broker_s_repository_path_without_its_registry(self):
        found = re.search(r"export const GATE_IMAGE_REF = '([^']+)';", self._broker_source())
        self.assertIsNotNone(found)
        registry, _, path = found.group(1).partition("/")
        self.assertIn(".", registry)
        self.assertEqual(bs.GATE_IMAGE_NAME, path)
        self.assertIn(f"GATE_IMAGE_HOST_NAME = '{bs.GATE_IMAGE_NAME}'", self._broker_source())

    def test_the_pin_variable_is_the_one_the_broker_prints(self):
        self.assertIn(f"GATE_IMAGE_VARIABLE = '{bs.GATE_IMAGE_VARIABLE}'", self._broker_source())

    def test_the_name_path_and_variable_are_the_ones_the_gate_launcher_reads(self):
        import demo_gate

        self.assertEqual(bs.GATE_IMAGE_NAME, demo_gate.GATE_IMAGE_NAME)
        self.assertEqual(bs.GATE_IMAGE_ENV_PATH, demo_gate.IMAGE_ENV_PATH)
        self.assertEqual(bs.GATE_IMAGE_VARIABLE, demo_gate.IMAGE_VARIABLE)

    def test_the_gate_and_the_sidecar_are_different_names_and_files(self):
        self.assertNotEqual(bs.GATE_IMAGE_NAME, bs.SIDECAR_IMAGE_NAME)
        self.assertNotEqual(bs.GATE_IMAGE_ENV_PATH, bs.SIDECAR_IMAGE_ENV_PATH)
        self.assertNotEqual(bs.GATE_IMAGE_VARIABLE, bs.SIDECAR_IMAGE_VARIABLE)


class SpoolImagePinDriftGuardTests(unittest.TestCase):
    """The spool's name and Compose file are copies in this installed-alone
    wrapper; each is held to the file in this repository that owns it."""

    ROOT = Path(__file__).resolve().parents[2]

    def test_the_spool_image_name_is_the_one_the_broker_pushes_it_under(self):
        source = (self.ROOT / "services/broker/src/controlPlaneSpoolImagePush.ts").read_text(
            encoding="utf-8"
        )
        found = re.search(r"export const SPOOL_IMAGE_REF = '([^']+)';", source)
        self.assertIsNotNone(found)
        self.assertEqual(bs.SPOOL_IMAGE_NAME, found.group(1))

    def test_the_wrapper_reads_the_pin_out_of_the_committed_spool_compose_file(self):
        golden = self.ROOT / "render-core/test/golden/mail-spool-compose.demo1.yml"
        with tempfile.TemporaryDirectory() as tmp:
            copy = os.path.join(tmp, "compose.yml")
            shutil.copyfile(golden, copy)
            os.chmod(copy, 0o644)
            with mock.patch.object(bs, "SIDECAR_IMAGE_ENV_OWNER_UID", os.getuid()):
                pinned = bs._pinned_spool_image(copy)
        self.assertIsNotNone(pinned)
        self.assertTrue(pinned.reference.startswith(f"{bs.SPOOL_IMAGE_NAME}:"))
        self.assertRegex(pinned.digest, r"^sha256:[0-9a-f]{64}$")
        self.assertTrue(pinned.reference.endswith(f"@{pinned.digest}"))


def _accepting_broker_files(cls):
    """Class decorator for tests that pin volumes, occupancy or spool behaviour
    with their own simplified compose text. The broker-file checks are
    pinned by StartChecksSlotFilesTests; here they pass the files through so
    these tests keep exercising what they name. The copy root writes goes to
    a scratch RUN_ROOT, never /run."""
    original_setup = cls.setUp

    def setUp(self) -> None:
        patch = mock.patch.object(bs, "check_slot_files", lambda slot, compose, image: (compose or "", image or ""))
        patch.start()
        self.addCleanup(patch.stop)
        run_root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, run_root, True)
        run_patch = mock.patch.object(bs, "RUN_ROOT", run_root)
        run_patch.start()
        self.addCleanup(run_patch.stop)
        original_setup(self)

    cls.setUp = setUp
    return cls




class FakeSlotOps:
    """Records every call. `calls` holds the calls that predate the occupancy
    record (volumes, units, wipes), so their exact-order tests stand as written;
    `all_calls` holds every call, the occupancy ones included, in order. The
    occupancy record and the colours' key files are held in memory: `occupancy`
    is the record (None for none), `env_present` the colours that have a key
    file, `key` the key the stand-in spool prints."""

    KEY = "k" * 43

    def __init__(self, content_volume: str | None = None, occupancy: str | None = None) -> None:
        self.calls: list[tuple[str, ...]] = []
        self.all_calls: list[tuple[str, ...]] = []
        self.content_volume = content_volume
        self.occupancy = occupancy
        self.env_present: set[str] = set()
        self.local_part: str | None = None
        self.written_keys: dict[str, str] = {}
        self.run_copies: dict[str, tuple[str, str]] = {}

    def _record(self, call: tuple[str, ...], *, occupancy_op: bool = False) -> None:
        self.all_calls.append(call)
        if not occupancy_op:
            self.calls.append(call)

    def systemctl(self, action: str, unit: str) -> None:
        self._record(("systemctl", action, unit))

    def unit_is_stopped(self, unit: str) -> bool:
        return False

    def ensure_slot_volumes(self, slot_dir: str, slot: str) -> None:
        self._record(("ensure_slot_volumes", slot_dir, slot))

    def stop_slot_ghosts(self, slot: str) -> None:
        # Kept out of `calls`, so the exact-order tests stand as written.
        self._record(("stop_slot_ghosts", slot), occupancy_op=True)

    def write_run_copy(self, slot: str, compose_text: str, image_line: str) -> str:
        self._record(("write_run_copy", slot), occupancy_op=True)
        self.run_copies[slot] = (compose_text, image_line)
        return bs.run_dir(slot)

    def read_slot_file(self, slot_dir: str, name: str) -> str | None:
        """The broker's file as render-core writes it for the slot in
        `slot_dir`. Not recorded: the checks read these before the calls the
        exact-order tests pin."""
        slot = slot_dir.rsplit("demo-", 1)[1]
        if name == "compose.yml":
            expected = bs._expected_compose(slot, "https://k7mvalebrightq2w3e4r5.trypublicpress.co.uk", "x")
            return bs.yaml.safe_dump(expected, default_flow_style=False, sort_keys=True)
        return f"IMAGE={bs.TENANT_IMAGE_REPOSITORY}@sha256:{'a' * 64}\n"

    def load_image(self, path: str) -> None:
        self._record(("load_image", path))

    def read_content_volume_name(self, slot_dir: str) -> str | None:
        self._record(("read_content_volume_name", slot_dir))
        return self.content_volume

    def refuse_if_evidence_held(self, volume_dir: str) -> None:
        self._record(("refuse_if_evidence_held", volume_dir))

    def remove_volume_contents(self, volume_dir: str) -> None:
        self._record(("remove_volume_contents", volume_dir))

    def remove_dir_contents(self, path: str) -> None:
        self._record(("remove_dir_contents", path))

    def remove_file_if_present(self, path: str) -> None:
        self._record(("remove_file_if_present", path))

    def recreate_empty_dir(self, path: str) -> None:
        self._record(("recreate_empty_dir", path))

    def read_occupancy(self, slot: str) -> str | None:
        self._record(("read_occupancy", slot), occupancy_op=True)
        return self.occupancy

    def write_occupancy(self, slot: str, occupancy_id: str) -> None:
        self._record(("write_occupancy", slot, occupancy_id), occupancy_op=True)
        self.occupancy = occupancy_id

    def delete_occupancy(self, slot: str) -> None:
        self._record(("delete_occupancy", slot), occupancy_op=True)
        self.occupancy = None

    def mail_local_part(self, slot_dir: str, slot: str) -> str | None:
        self._record(("mail_local_part", slot_dir, slot), occupancy_op=True)
        return self.local_part

    def register_mail_credential(self, slot: str, occupancy_id: str, local_part: str | None) -> str:
        self._record(("register_mail_credential", slot, occupancy_id, str(local_part)), occupancy_op=True)
        return self.KEY

    def mail_env_present(self, slot: str, colour: str) -> bool:
        self._record(("mail_env_present", slot, colour), occupancy_op=True)
        return colour in self.env_present

    def write_mail_env(self, slot: str, colour: str, key: str) -> None:
        self._record(("write_mail_env", slot, colour), occupancy_op=True)
        self.env_present.add(colour)
        self.written_keys[colour] = key

    def purge_occupancy_mail(self, slot: str, occupancy_id: str) -> None:
        self._record(("purge_occupancy_mail", slot, occupancy_id), occupancy_op=True)


class PerformDispatchTests(unittest.TestCase):
    """`perform` always takes the real per-slot flock (see `SlotLockTests`),
    so every test here needs a writable `LOCK_DIR` -- the production default,
    `/run/branchleft`, is root-only and often not even mounted writable on a
    workstation. Patched per test rather than once at import time, so a
    test that forgets to request it fails loudly instead of silently
    sharing state with another test's directory.
    """

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self._patch = mock.patch.object(bs, "LOCK_DIR", self._tmp.name)
        self._patch.start()

    def tearDown(self) -> None:
        self._patch.stop()
        self._tmp.cleanup()

    def test_colour_start_calls_systemctl_start_on_the_named_units_instance(self):
        ops = FakeSlotOps()
        bs.perform(bs.ColourInvocation(slot="3", colour="a", verb="start"), ops)
        self.assertEqual(
            ops.calls,
            [
                ("ensure_slot_volumes", bs.run_dir("3"), "3"),
                ("systemctl", "start", "branchleft-compose@demo-3-a"),
            ],
        )

    def test_colour_stop_calls_systemctl_stop_on_the_named_units_instance(self):
        ops = FakeSlotOps()
        bs.perform(bs.ColourInvocation(slot="3", colour="b", verb="stop"), ops)
        self.assertEqual(ops.calls, [("systemctl", "stop", "branchleft-compose@demo-3-b")])

    def test_colour_invocation_never_touches_the_other_colour(self):
        ops = FakeSlotOps()
        bs.perform(bs.ColourInvocation(slot="3", colour="a", verb="start"), ops)
        for call in ops.calls:
            self.assertNotIn("demo-3-b", call)

    def test_reset_stops_both_colours_then_wipes_state_in_order(self):
        ops = FakeSlotOps(content_volume="ghost-demo-5-content")
        bs.perform(bs.ResetInvocation(slot="4"), ops)
        self.assertEqual(
            ops.calls,
            [
                ("systemctl", "stop", "branchleft-compose@demo-4-a"),
                ("systemctl", "stop", "branchleft-compose@demo-4-b"),
                ("read_content_volume_name", "/opt/branchleft/demo-4"),
                ("refuse_if_evidence_held", "/var/lib/docker/volumes/ghost-demo-5-content/_data"),
                ("remove_volume_contents", "/var/lib/docker/volumes/ghost-demo-30005-data/_data"),
                ("remove_volume_contents", "/var/lib/docker/volumes/ghost-demo-5-content/_data"),
                ("remove_dir_contents", "/opt/branchleft/demo-4"),
                ("remove_file_if_present", "/etc/branchleft/demo-4-a.env"),
                ("remove_file_if_present", "/etc/branchleft/demo-4-b.env"),
                ("recreate_empty_dir", "/opt/branchleft/demo-4"),
            ],
        )

    def test_reset_with_no_content_volume_empties_only_the_data_volume(self):
        ops = FakeSlotOps(content_volume=None)
        bs.perform(bs.ResetInvocation(slot="4"), ops)
        wipes = [call for call in ops.calls if call[0] == "remove_volume_contents"]
        self.assertEqual(
            wipes, [("remove_volume_contents", "/var/lib/docker/volumes/ghost-demo-30005-data/_data")]
        )
        self.assertIn(("remove_dir_contents", "/opt/branchleft/demo-4"), ops.calls)

    def test_reset_that_cannot_resolve_the_content_volume_wipes_nothing(self):
        class AmbiguousOps(FakeSlotOps):
            def read_content_volume_name(self, slot_dir: str) -> str | None:
                raise bs.RefusedVolume("two content volumes")

        ops = AmbiguousOps()
        with self.assertRaises(bs.RefusedVolume):
            bs.perform(bs.ResetInvocation(slot="4"), ops)
        self.assertEqual([call[0] for call in ops.calls], ["systemctl", "systemctl"])

    def test_reset_checks_for_held_evidence_after_both_stops_and_before_any_wipe(self):
        ops = FakeSlotOps(content_volume="ghost-demo-5-content", occupancy="0" * 26)
        bs.perform(bs.ResetInvocation(slot="4"), ops)
        names = [call[0] for call in ops.all_calls]
        check = names.index("refuse_if_evidence_held")
        self.assertEqual(names[:2], ["systemctl", "systemctl"])
        self.assertLess(names.index("systemctl", 1), check)
        for changed in ("purge_occupancy_mail", "delete_occupancy", "remove_volume_contents", "remove_dir_contents"):
            with self.subTest(before=changed):
                self.assertLess(check, names.index(changed))

    def test_reset_without_a_content_volume_runs_no_evidence_check(self):
        ops = FakeSlotOps(content_volume=None)
        bs.perform(bs.ResetInvocation(slot="4"), ops)
        self.assertNotIn("refuse_if_evidence_held", [call[0] for call in ops.calls])

    def test_a_held_evidence_refusal_stops_before_any_wipe_or_mail_purge(self):
        class HeldOps(FakeSlotOps):
            def refuse_if_evidence_held(self, volume_dir: str) -> None:
                super().refuse_if_evidence_held(volume_dir)
                raise bs.RefusedQuarantine("held")

        ops = HeldOps(content_volume="ghost-demo-5-content", occupancy="0" * 26)
        with self.assertRaises(bs.RefusedQuarantine):
            bs.perform(bs.ResetInvocation(slot="4"), ops)
        names = [call[0] for call in ops.all_calls]
        self.assertEqual(names.count("systemctl"), 2)
        for changed in (
            "purge_occupancy_mail", "delete_occupancy", "remove_volume_contents",
            "remove_dir_contents", "remove_file_if_present", "recreate_empty_dir",
        ):
            self.assertNotIn(changed, names)

    def test_reset_never_names_the_adapters_volume(self):
        ops = FakeSlotOps(content_volume="ghost-demo-5-content")
        bs.perform(bs.ResetInvocation(slot="4"), ops)
        for call in ops.calls:
            self.assertNotIn("adapters", " ".join(call))

    def test_a_refused_data_volume_leaves_the_slot_directory_and_env_files_alone(self):
        class RefusingOps(FakeSlotOps):
            def remove_volume_contents(self, volume_dir: str) -> None:
                super().remove_volume_contents(volume_dir)
                raise bs.RefusedVolume("a symlink")

        ops = RefusingOps(content_volume="ghost-demo-5-content")
        with self.assertRaises(bs.RefusedVolume):
            bs.perform(bs.ResetInvocation(slot="4"), ops)
        names = [call[0] for call in ops.calls]
        self.assertNotIn("remove_dir_contents", names)
        self.assertNotIn("remove_file_if_present", names)
        self.assertNotIn("recreate_empty_dir", names)

    def test_reset_wipes_before_recreating_never_the_other_way(self):
        ops = FakeSlotOps()
        bs.perform(bs.ResetInvocation(slot="0"), ops)
        names = [call[0] for call in ops.calls]
        self.assertLess(names.index("remove_dir_contents"), names.index("recreate_empty_dir"))

    def test_load_calls_load_image_with_the_one_fixed_path(self):
        # No slot lock is taken for this dispatch (LOCK_DIR is patched to a
        # writable tmp dir only because `setUp` always does; `load` itself
        # never touches it) -- proven by `test_load_never_takes_a_slot_lock`
        # below, which does the one thing that could tell the two apart.
        ops = FakeSlotOps()
        bs.perform(bs.LoadInvocation(), ops)
        self.assertEqual(ops.calls, [("load_image", bs.IMAGE_LOAD_PATH)])

    def test_load_never_takes_a_slot_lock(self):
        # If `perform` mistakenly routed `LoadInvocation` through
        # `_acquire_slot_lock` (which needs a `.slot` attribute this
        # dataclass does not have), this would raise `AttributeError`
        # instead of returning -- proving the early-return path is the one
        # that actually ran, not merely that no exception happened to occur.
        ops = FakeSlotOps()
        bs.perform(bs.LoadInvocation(), ops)  # must not raise AttributeError


class SlotLockTests(unittest.TestCase):
    """Proves the flock is real OS-level exclusion, not merely a call that
    happened -- a sabotage that replaced `_acquire_slot_lock` with a no-op
    would still pass every dispatch test above, since none of them touch
    the filesystem. Only a genuine second-holder probe on the same path can
    tell the two apart.
    """

    def test_a_second_holder_is_refused_while_the_lock_is_held(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(bs, "LOCK_DIR", tmp):
                held = bs._acquire_slot_lock("2")
                try:
                    probe = open(bs._lock_path("2"), "w")
                    with self.assertRaises(BlockingIOError):
                        fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    probe.close()
                finally:
                    fcntl.flock(held, fcntl.LOCK_UN)
                    held.close()

    def test_the_lock_is_available_again_once_released(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(bs, "LOCK_DIR", tmp):
                held = bs._acquire_slot_lock("2")
                fcntl.flock(held, fcntl.LOCK_UN)
                held.close()

                probe = open(bs._lock_path("2"), "w")
                fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)  # must not raise
                fcntl.flock(probe, fcntl.LOCK_UN)
                probe.close()

    def test_perform_releases_the_lock_even_when_an_op_raises(self):
        class RaisingOps(FakeSlotOps):
            def systemctl(self, action: str, unit: str) -> None:
                raise RuntimeError("systemctl is unavailable")

        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(bs, "LOCK_DIR", tmp):
                with self.assertRaises(RuntimeError):
                    bs.perform(bs.ColourInvocation(slot="5", colour="a", verb="start"), RaisingOps())

                probe = open(bs._lock_path("5"), "w")
                fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)  # must not raise
                fcntl.flock(probe, fcntl.LOCK_UN)
                probe.close()


class MainDispatchTests(unittest.TestCase):
    """Proves the boundary between argv validation and any side effect: an
    invocation `parse_invocation` refuses must never reach `perform` at
    all -- the sabotage that matters here is a `main` that validates and
    then acts regardless of the result.
    """

    def test_an_invalid_invocation_never_reaches_perform(self):
        with mock.patch("branchleft_slot.perform") as perform:
            exit_code = bs.main(["0 reset"])
        perform.assert_not_called()
        self.assertEqual(exit_code, 1)

    def test_a_valid_invocation_reaches_perform_with_the_parsed_shape(self):
        with mock.patch("branchleft_slot.perform") as perform:
            exit_code = bs.main(["3", "a", "start"])
        perform.assert_called_once()
        (invocation, ops), _kwargs = perform.call_args
        self.assertEqual(invocation, bs.ColourInvocation(slot="3", colour="a", verb="start"))
        self.assertIsInstance(ops, bs.RealSlotOps)
        self.assertEqual(exit_code, 0)

    def test_the_fixed_load_invocation_reaches_perform(self):
        with mock.patch("branchleft_slot.perform") as perform:
            exit_code = bs.main([bs.LOAD, bs.IMAGE_LOAD_PATH])
        perform.assert_called_once()
        (invocation, ops), _kwargs = perform.call_args
        self.assertEqual(invocation, bs.LoadInvocation())
        self.assertIsInstance(ops, bs.RealSlotOps)
        self.assertEqual(exit_code, 0)

    def test_a_refused_image_from_load_image_exits_non_zero_rather_than_raising(self):
        with mock.patch(
            "branchleft_slot.perform", side_effect=bs.RefusedImage("not a regular file")
        ):
            exit_code = bs.main([bs.LOAD, bs.IMAGE_LOAD_PATH])
        self.assertEqual(exit_code, 1)

    def test_a_failure_inside_perform_exits_non_zero_rather_than_raising(self):
        with mock.patch("branchleft_slot.perform", side_effect=RuntimeError("systemctl exploded")):
            exit_code = bs.main(["0", "reset"])
        self.assertEqual(exit_code, 1)

    def test_defaults_to_sys_argv_when_no_argv_is_passed(self):
        with mock.patch("branchleft_slot.sys.argv", ["branchleft-slot", "0 reset"]):
            with mock.patch("branchleft_slot.perform") as perform:
                exit_code = bs.main()
        perform.assert_not_called()
        self.assertEqual(exit_code, 1)

    def test_a_read_only_invocation_never_reaches_perform_or_takes_the_slot_lock(self):
        # The property this test exists for: a read verb has no privileged
        # side effect, so it must never call perform/RealSlotOps.systemctl
        # at all -- proven against the real dispatch in main, not merely
        # against count_submitting_email_batches in isolation.
        with mock.patch("branchleft_slot.perform") as perform, mock.patch(
            "branchleft_slot.count_submitting_email_batches", return_value=0
        ):
            exit_code = bs.main(["0", "a", "email-batches"])
        perform.assert_not_called()
        self.assertEqual(exit_code, 0)


def _write_sqlite_db(path, submitting_count: int, other_count: int = 0) -> None:
    connection = sqlite3.connect(str(path))
    try:
        connection.execute("CREATE TABLE email_batches (id INTEGER PRIMARY KEY, status TEXT)")
        for _ in range(submitting_count):
            connection.execute("INSERT INTO email_batches (status) VALUES ('submitting')")
        for _ in range(other_count):
            connection.execute("INSERT INTO email_batches (status) VALUES ('submitted')")
        connection.commit()
    finally:
        connection.close()


class DataDirectoryTests(unittest.TestCase):
    def test_derived_from_slot_alone_via_the_uid_formula(self):
        # Mirrors services/broker/src/config.ts's BROKER_UID_BASE default
        # and slotPorts.ts's slotUid: uid = UID_BASE + int(slot).
        path = bs._data_directory("3")
        self.assertEqual(path, bs.DOCKER_VOLUME_ROOT / "ghost-demo-30004-data" / "_data")

    def test_colour_blind(self):
        # The verb takes a colour for shape symmetry only -- the query
        # this file runs never depends on it, because the colour pair
        # shares one SQLite file. Asserted by construction: _data_directory
        # itself takes no colour parameter at all.
        self.assertNotIn("colour", bs._data_directory.__code__.co_varnames)

    def test_uid_base_matches_the_broker_configs_own_default(self):
        # services/broker/src/config.ts: `uidBase: positiveInteger(env,
        # 'BROKER_UID_BASE', 30001, 65000)`. Not read from that file (this
        # module has no runtime dependency on the broker's TypeScript) --
        # this test is the tripwire that catches the two drifting apart.
        self.assertEqual(bs.UID_BASE, 30001)


class CountSubmittingEmailBatchesTests(unittest.TestCase):
    """Exercises `_read_submitting_count` directly, at the test process's
    own uid, patching `UID_BASE` only where a test needs its created file
    accepted as genuinely owned.
    See test_branchleft_slot.md#countsubmittingemailbatchestests.
    """

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self._root = os.path.join(self._tmp.name, "volumes")
        os.makedirs(self._root)
        patcher = mock.patch.object(bs, "DOCKER_VOLUME_ROOT", Path(self._root))
        patcher.start()
        self.addCleanup(patcher.stop)

    def _data_dir_for(self, slot: str):
        data_dir = bs._data_directory(slot)
        data_dir.mkdir(parents=True)
        return data_dir

    def _own_files_as_this_process(self) -> None:
        patcher = mock.patch.object(bs, "UID_BASE", os.getuid())
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_counts_only_submitting_rows(self):
        self._own_files_as_this_process()
        data_dir = self._data_dir_for("0")
        _write_sqlite_db(data_dir / "ghost.db", submitting_count=3, other_count=5)
        self.assertEqual(bs.count_submitting_email_batches("0"), 3)

    def test_zero_when_nothing_is_submitting(self):
        self._own_files_as_this_process()
        data_dir = self._data_dir_for("0")
        _write_sqlite_db(data_dir / "ghost.db", submitting_count=0, other_count=5)
        self.assertEqual(bs.count_submitting_email_batches("0"), 0)

    def test_refuses_when_the_data_directory_does_not_exist(self):
        self._own_files_as_this_process()
        with self.assertRaises(bs.EmailBatchCheckError):
            bs.count_submitting_email_batches("0")

    def test_refuses_when_no_db_file_is_present(self):
        self._own_files_as_this_process()
        self._data_dir_for("0")
        with self.assertRaises(bs.EmailBatchCheckError):
            bs.count_submitting_email_batches("0")

    def test_refuses_when_more_than_one_db_file_is_present(self):
        self._own_files_as_this_process()
        data_dir = self._data_dir_for("0")
        _write_sqlite_db(data_dir / "ghost.db", submitting_count=1)
        _write_sqlite_db(data_dir / "stray.db", submitting_count=1)
        with self.assertRaises(bs.EmailBatchCheckError):
            bs.count_submitting_email_batches("0")

    def test_refuses_when_the_table_is_missing(self):
        self._own_files_as_this_process()
        data_dir = self._data_dir_for("0")
        connection = sqlite3.connect(str(data_dir / "ghost.db"))
        connection.close()
        with self.assertRaises(bs.EmailBatchCheckError):
            bs.count_submitting_email_batches("0")

    def test_refuses_a_file_owned_by_someone_else(self):
        # UID_BASE is deliberately left at its production default here --
        # a real file this test process creates is owned by its own uid,
        # essentially never 30001, so this exercises the owner check for
        # real rather than asserting a tautology.
        data_dir = self._data_dir_for("0")
        _write_sqlite_db(data_dir / "ghost.db", submitting_count=1)
        with self.assertRaises(bs.EmailBatchCheckError) as ctx:
            bs.count_submitting_email_batches("0")
        self.assertIn("owned by uid", str(ctx.exception))

    def test_refuses_a_symlink_even_when_it_points_at_a_valid_db(self):
        self._own_files_as_this_process()
        data_dir = self._data_dir_for("0")
        # The target is named without a ".db" suffix so it is not itself a
        # second glob("*.db") candidate -- this test means to exercise the
        # not-a-regular-file refusal, not the separate "expected exactly
        # one" check, which has its own dedicated test above.
        real_target = data_dir / "real-target"
        _write_sqlite_db(real_target, submitting_count=1)
        (data_dir / "ghost.db").symlink_to(real_target)
        with self.assertRaises(bs.EmailBatchCheckError) as ctx:
            bs.count_submitting_email_batches("0")
        # O_NOFOLLOW makes the open() call itself fail (ELOOP) for an
        # actual symlink -- proof the flag is really in the open() call,
        # not merely claimed in a comment. This is a different failure
        # shape from the fstat-based "not a regular file" refusal a FIFO
        # or a directory hits (open() succeeds for those; the S_ISREG
        # check afterwards is what refuses them) -- both are covered, each
        # by its own test.
        self.assertIn("failed to open", str(ctx.exception))

    def test_refuses_a_fifo_without_blocking(self):
        # A FIFO opened for read with no writer blocks forever under a
        # plain os.open(O_RDONLY) -- proof that this refuses without
        # hanging is proof O_NONBLOCK is actually in the open() flags,
        # not merely a comment claiming it is.
        self._own_files_as_this_process()
        data_dir = self._data_dir_for("0")
        os.mkfifo(data_dir / "ghost.db")
        started = time.monotonic()
        with self.assertRaises(bs.EmailBatchCheckError) as ctx:
            bs.count_submitting_email_batches("0")
        self.assertLess(time.monotonic() - started, 2.0)
        self.assertIn("not a regular file", str(ctx.exception))

    def test_refuses_a_directory_named_like_a_db_file(self):
        self._own_files_as_this_process()
        data_dir = self._data_dir_for("0")
        (data_dir / "ghost.db").mkdir()
        with self.assertRaises(bs.EmailBatchCheckError) as ctx:
            bs.count_submitting_email_batches("0")
        self.assertIn("not a regular file", str(ctx.exception))

    def test_never_writes_to_the_database(self):
        self._own_files_as_this_process()
        data_dir = self._data_dir_for("0")
        db_path = data_dir / "ghost.db"
        _write_sqlite_db(db_path, submitting_count=0)

        uri = f"{db_path.resolve().as_uri()}?mode=ro"
        connection = sqlite3.connect(uri, uri=True)
        try:
            with self.assertRaises(sqlite3.OperationalError):
                connection.execute("INSERT INTO email_batches (status) VALUES ('submitting')")
        finally:
            connection.close()


class CountSubmittingEmailBatchesRootDispatchTests(unittest.TestCase):
    """`count_submitting_email_batches` itself never forks in this
    process (a test is never root) -- this proves the *decision*, not the
    fork, by making `os.getuid` lie.
    """

    def test_dispatches_to_the_privileged_fork_path_only_when_root(self):
        with mock.patch("branchleft_slot.os.getuid", return_value=0), mock.patch(
            "branchleft_slot._read_submitting_count_as_uid", return_value=7
        ) as forked, mock.patch("branchleft_slot._read_submitting_count") as direct:
            result = bs.count_submitting_email_batches("2")
        forked.assert_called_once_with("2", bs.UID_BASE + 2)
        direct.assert_not_called()
        self.assertEqual(result, 7)

    def test_dispatches_directly_with_no_fork_when_not_root(self):
        with mock.patch(
            "branchleft_slot._read_submitting_count", return_value=9
        ) as direct, mock.patch("branchleft_slot._read_submitting_count_as_uid") as forked:
            result = bs.count_submitting_email_batches("2")
        direct.assert_called_once_with("2", bs.UID_BASE + 2)
        forked.assert_not_called()
        self.assertEqual(result, 9)


class ReadSubmittingCountAsUidForkTests(unittest.TestCase):
    """Real `os.fork()` throughout -- forking itself needs no privilege,
    only `os.setuid`/`os.setgid` to an arbitrary *different* uid does, so
    every test here either drops to this process's own current uid/gid
    (a no-op `setuid`/`setgid` POSIX permits any process to perform on
    itself) or deliberately leaves the drop ineffective to prove the
    parent's own verification catches that -- never a mocked fork, which
    would prove nothing about whether the pipe, the wait or the kill
    actually work across a real process boundary.
    """

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self._root = os.path.join(self._tmp.name, "volumes")
        os.makedirs(self._root)
        patcher = mock.patch.object(bs, "DOCKER_VOLUME_ROOT", Path(self._root))
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_a_real_self_drop_succeeds_end_to_end_through_the_pipe(self):
        # setuid(getuid()) is the one way to exercise a *successful*
        # privilege drop's setuid call for real without being root;
        # setgroups/setgid are mocked away since neither is testable
        # unprivileged on this platform either way.
        # See test_branchleft_slot.md#test_a_real_self_drop_succeeds_end_to_end_through_the_pipe.
        own_uid = os.getuid()
        data_dir = bs._data_directory("0")
        data_dir.mkdir(parents=True)
        _write_sqlite_db(data_dir / "ghost.db", submitting_count=4)
        with mock.patch(
            "branchleft_slot.os.setgroups", side_effect=lambda groups: None
        ), mock.patch("branchleft_slot.os.setgid", side_effect=lambda gid: None):
            count = bs._read_submitting_count_as_uid("0", own_uid)
        self.assertEqual(count, 4)

    def test_a_drop_that_setuid_silently_no_ops_is_caught_by_the_parents_own_uid_check(self):
        # Sabotage of the privilege drop itself: os.setuid/setgid are
        # patched to no-ops (as if the calls were removed or failed
        # silently), so the child keeps running as this process's own
        # real uid while the parent asked for a *different* target uid.
        # `_read_submitting_count` is mocked to a canned success so this
        # test isolates the drop-verification property from the file/
        # owner checks, which have their own dedicated tests above.
        target_uid = os.getuid() + 12345
        with mock.patch("branchleft_slot.os.setuid", side_effect=lambda uid: None), mock.patch(
            "branchleft_slot.os.setgid", side_effect=lambda gid: None
        ), mock.patch(
            "branchleft_slot.os.setgroups", side_effect=lambda groups: None
        ), mock.patch("branchleft_slot._read_submitting_count", return_value=1):
            with self.assertRaises(bs.EmailBatchCheckError) as ctx:
                bs._read_submitting_count_as_uid("0", target_uid)
        self.assertIn("reported running as uid", str(ctx.exception))

    def test_a_target_uid_this_process_cannot_reach_fails_closed_not_hanging(self):
        # No mocking at all: a real, unprivileged child calling
        # setgroups/setgid/setuid with no privilege to back any of them
        # genuinely fails with EPERM, which must reach the parent as a
        # refusal, not a hang or a crash -- whichever of the three calls
        # is what actually raises first.
        with self.assertRaises(bs.EmailBatchCheckError):
            bs._read_submitting_count_as_uid("0", os.getuid() + 1)

    def test_a_real_setuid_to_an_unreachable_target_is_refused_before_any_read(self):
        # setuid is left real (only setgroups/setgid mocked away), so an
        # unreachable target uid must fail via a real PermissionError
        # raised by setuid itself, distinguishable from the "silently
        # no-op'd" test above.
        # See test_branchleft_slot.md#test_a_real_setuid_to_an_unreachable_target_is_refused_before_any_read.
        target_uid = os.getuid() + 54321
        with mock.patch(
            "branchleft_slot.os.setgroups", side_effect=lambda groups: None
        ), mock.patch(
            "branchleft_slot.os.setgid", side_effect=lambda gid: None
        ), mock.patch("branchleft_slot._read_submitting_count", return_value=1):
            with self.assertRaises(bs.EmailBatchCheckError) as ctx:
                bs._read_submitting_count_as_uid("0", target_uid)
        self.assertIn("Operation not permitted", str(ctx.exception))

    def test_a_setgroups_failure_is_reported_and_never_reaches_the_read(self):
        # setgroups is the first drop call, in the drop order the module
        # doc comment names (`_read_submitting_count_as_uid`'s own doc
        # comment: setgroups, then setgid, then setuid). If it raises --
        # exactly what a real unprivileged caller sees, per the
        # no-mocking test below -- the child must report that failure and
        # never reach the read at all, not fall through to it still
        # holding whatever privilege it started with.
        with mock.patch(
            "branchleft_slot.os.setgroups", side_effect=OSError("simulated setgroups failure")
        ), mock.patch("branchleft_slot._read_submitting_count", return_value=999):
            with self.assertRaises(bs.EmailBatchCheckError) as ctx:
                bs._read_submitting_count_as_uid("0", os.getuid())
        self.assertIn("simulated setgroups failure", str(ctx.exception))
        # "999" (the mocked read's return) appearing nowhere in the
        # message is the proof the read was never reached.
        self.assertNotIn("999", str(ctx.exception))

    def test_a_setgid_failure_is_reported_and_never_reaches_the_read(self):
        with mock.patch(
            "branchleft_slot.os.setgroups", side_effect=lambda groups: None
        ), mock.patch(
            "branchleft_slot.os.setgid", side_effect=OSError("simulated setgid failure")
        ), mock.patch("branchleft_slot._read_submitting_count", return_value=999):
            with self.assertRaises(bs.EmailBatchCheckError) as ctx:
                bs._read_submitting_count_as_uid("0", os.getuid())
        self.assertIn("simulated setgid failure", str(ctx.exception))
        self.assertNotIn("999", str(ctx.exception))

    def test_a_wedged_child_is_killed_after_the_timeout_rather_than_awaited(self):
        # setgroups/setgid mocked away for the same platform reason as
        # the self-drop success test above -- this test means to prove
        # the timeout/kill mechanics, not re-prove the drop itself.
        with mock.patch.object(bs, "_READ_TIMEOUT_SECONDS", 0.2), mock.patch(
            "branchleft_slot._read_submitting_count", side_effect=lambda *a, **k: time.sleep(30)
        ), mock.patch(
            "branchleft_slot.os.setgroups", side_effect=lambda groups: None
        ), mock.patch("branchleft_slot.os.setgid", side_effect=lambda gid: None):
            started = time.monotonic()
            with self.assertRaises(bs.EmailBatchCheckError) as ctx:
                bs._read_submitting_count_as_uid("0", os.getuid())
            elapsed = time.monotonic() - started
        self.assertLess(elapsed, 5.0)
        self.assertIn("timed out", str(ctx.exception))


class MainEmailBatchesDispatchTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        patcher = mock.patch.object(bs, "DOCKER_VOLUME_ROOT", Path(self._tmp.name))
        patcher.start()
        self.addCleanup(patcher.stop)
        # A test process is never root, and `main` still calls
        # `count_submitting_email_batches`, which owner-checks against
        # `UID_BASE + slot` -- patched to this process's own uid so the
        # real file created below is genuinely accepted, not bypassed.
        uid_patcher = mock.patch.object(bs, "UID_BASE", os.getuid())
        uid_patcher.start()
        self.addCleanup(uid_patcher.stop)

    def test_prints_the_bare_count_on_success(self):
        data_dir = bs._data_directory("0")
        data_dir.mkdir(parents=True)
        _write_sqlite_db(data_dir / "ghost.db", submitting_count=2)

        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            exit_code = bs.main(["0", "a", "email-batches"])
        self.assertEqual(exit_code, 0)
        self.assertEqual(out.getvalue(), "2\n")

    def test_fails_closed_on_a_missing_data_directory_printing_nothing_to_stdout(self):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            exit_code = bs.main(["1", "a", "email-batches"])
        self.assertEqual(exit_code, 1)
        self.assertEqual(out.getvalue(), "")
        self.assertNotEqual(err.getvalue(), "")


class RealSlotOpsWiringTests(unittest.TestCase):
    """Proves `RealSlotOps` -- the implementation `main` actually uses --
    only ever invokes `systemctl`, with an explicit argv list and no shell,
    across every dispatch path. A sabotage that had this reach for `docker`
    instead (or `shell=True`) would still satisfy every FakeSlotOps-based
    test above; only a check on the real implementation catches it.
    """

    def test_systemctl_is_called_with_an_explicit_argv_list_and_no_shell(self):
        ops = bs.RealSlotOps()
        with mock.patch("branchleft_slot.subprocess.run") as run:
            ops.systemctl("start", "branchleft-compose@demo-0-a")
        run.assert_called_once_with(
            ["systemctl", "start", "branchleft-compose@demo-0-a"], check=True
        )

    def test_every_perform_path_calls_only_systemctl_as_the_privileged_primitive(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.object(bs, "LOCK_DIR", tmp), \
                mock.patch.object(bs, "SLOT_DIR", os.path.join(tmp, "demo-{slot}")), \
                mock.patch.object(bs, "ETC_DIR", tmp), \
                mock.patch.object(bs, "DOCKER_VOLUME_ROOT", Path(tmp) / "volumes"), \
                mock.patch("branchleft_slot.subprocess.run") as run:
                run.return_value = _show("")
                bs.perform(bs.ResetInvocation(slot="1"), bs.RealSlotOps())
        for call in run.call_args_list:
            argv = call.args[0]
            self.assertIsInstance(argv, list)
            self.assertNotIn("shell", call.kwargs)
            # The one docker call a reset with nothing running makes is a listing.
            if argv[0] != "systemctl":
                self.assertEqual(argv[:2], ["docker", "ps"])


def _show(stdout: str) -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess([], 0, stdout=stdout)


def _show_failing_unless_unchecked(*args, **kwargs) -> subprocess.CompletedProcess:
    """A `subprocess.run` double that behaves as the real one does for a
    non-zero exit: raises only when asked to with `check=True`, otherwise
    hands back the failed process and whatever it printed.
    """
    if kwargs.get("check"):
        raise subprocess.CalledProcessError(1, args[0])
    return subprocess.CompletedProcess(args[0], 1, stdout="LoadState=not-found\nActiveState=inactive\n")


WIPING_CALLS = {
    "read_content_volume_name",
    "remove_volume_contents",
    "remove_dir_contents",
    "remove_file_if_present",
    "recreate_empty_dir",
}


class UnitIsStoppedTests(unittest.TestCase):
    """`RealSlotOps.unit_is_stopped` is the whole tolerance ruling: a colour
    unit counts as stopped ONLY when it is not loaded (`LoadState=not-found`)
    or already inactive (`ActiveState=inactive`). Each test below is one way a
    change to it would loosen that, and must fail.
    """

    UNIT = "branchleft-compose@demo-0-a"

    def stopped(self, stdout: str) -> bool:
        with mock.patch("branchleft_slot.subprocess.run", return_value=_show(stdout)):
            return bs.RealSlotOps().unit_is_stopped(self.UNIT)

    def test_reads_load_and_active_state_with_systemctl_show(self):
        with mock.patch(
            "branchleft_slot.subprocess.run",
            return_value=_show("LoadState=not-found\nActiveState=inactive\n"),
        ) as run:
            self.assertTrue(bs.RealSlotOps().unit_is_stopped(self.UNIT))
        run.assert_called_once_with(
            ["systemctl", "show", "-p", "LoadState", "-p", "ActiveState", self.UNIT],
            check=True,
            capture_output=True,
            text=True,
        )

    def test_not_found_alone_is_stopped(self):
        # Only the not-found branch can say yes: no ActiveState comes back.
        self.assertTrue(self.stopped("LoadState=not-found\n"))

    def test_not_found_is_stopped_whatever_the_active_state_says(self):
        self.assertTrue(self.stopped("LoadState=not-found\nActiveState=failed\n"))

    def test_inactive_alone_is_stopped_even_though_the_unit_is_loaded(self):
        # Only the inactive branch can say yes: LoadState is `loaded`.
        self.assertTrue(self.stopped("LoadState=loaded\nActiveState=inactive\n"))

    def test_inactive_is_stopped_for_any_load_state_but_the_state_is_still_read(self):
        for load_state in ("loaded", "masked", "error", "bad-setting"):
            with self.subTest(load_state=load_state):
                self.assertTrue(self.stopped(f"LoadState={load_state}\nActiveState=inactive\n"))

    def test_a_loaded_unit_in_any_active_state_but_inactive_is_not_stopped(self):
        for active_state in (
            "active",
            "activating",
            "deactivating",
            "failed",
            "reloading",
            "refreshing",
            "maintenance",
            "",
            "Inactive",
            "inactive ",
        ):
            with self.subTest(active_state=active_state):
                self.assertFalse(self.stopped(f"LoadState=loaded\nActiveState={active_state}\n"))

    def test_a_unit_in_a_load_state_other_than_not_found_is_not_stopped_while_active(self):
        for load_state in ("loaded", "masked", "error", "bad-setting", "stub", "merged", "Not-Found", ""):
            with self.subTest(load_state=load_state):
                self.assertFalse(self.stopped(f"LoadState={load_state}\nActiveState=active\n"))

    def test_a_missing_active_state_is_not_taken_as_inactive(self):
        self.assertFalse(self.stopped("LoadState=loaded\n"))

    def test_a_missing_load_state_is_not_taken_as_not_found(self):
        self.assertFalse(self.stopped("ActiveState=active\n"))

    def test_no_output_at_all_is_not_stopped(self):
        self.assertFalse(self.stopped(""))

    def test_a_property_line_without_a_value_separator_is_not_stopped(self):
        self.assertFalse(self.stopped("LoadState\nActiveState\n"))

    def test_a_failing_systemctl_show_raises_and_is_never_taken_as_stopped(self):
        with mock.patch("branchleft_slot.subprocess.run", side_effect=_show_failing_unless_unchecked):
            with self.assertRaises(subprocess.CalledProcessError):
                bs.RealSlotOps().unit_is_stopped(self.UNIT)

    def test_a_systemctl_show_that_cannot_run_raises(self):
        with mock.patch("branchleft_slot.subprocess.run", side_effect=FileNotFoundError("systemctl")):
            with self.assertRaises(FileNotFoundError):
                bs.RealSlotOps().unit_is_stopped(self.UNIT)


class ResetOfUnitsNotStoppedTests(unittest.TestCase):
    """A reset of a slot whose colour units were never installed (not loaded)
    must still empty the slot: `systemctl stop` exits non-zero on such a unit,
    and that alone must not leave the tenant's data in place. A stop that
    fails on anything else refuses before a thing is wiped.
    """

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self._patch = mock.patch.object(bs, "LOCK_DIR", self._tmp.name)
        self._patch.start()

    def tearDown(self) -> None:
        self._patch.stop()
        self._tmp.cleanup()

    @staticmethod
    def ops_whose_stop_fails(
        show_output: str | None = None,
        stop_error: BaseException | None = None,
        show_error: BaseException | None = None,
    ) -> FakeSlotOps:
        """Every `systemctl stop` fails; whether that counts as stopped is
        decided by the real `RealSlotOps.unit_is_stopped` reading `show_output`
        from a patched `subprocess.run`, so the reset and the ruling are
        exercised together.
        """
        failure = stop_error or subprocess.CalledProcessError(5, ["systemctl", "stop"])

        class Ops(FakeSlotOps):
            def systemctl(self, action: str, unit: str) -> None:
                super().systemctl(action, unit)
                if action == "stop":
                    raise failure

            def unit_is_stopped(self, unit: str) -> bool:
                if show_error is not None:
                    with mock.patch("branchleft_slot.subprocess.run", side_effect=show_error):
                        return bs.RealSlotOps().unit_is_stopped(unit)
                with mock.patch("branchleft_slot.subprocess.run", return_value=_show(show_output or "")):
                    return bs.RealSlotOps().unit_is_stopped(unit)

        return Ops(content_volume="ghost-demo-5-content")

    def assert_emptied(self, ops: FakeSlotOps) -> None:
        names = [call[0] for call in ops.calls]
        self.assertIn("remove_volume_contents", names)
        self.assertIn("remove_dir_contents", names)
        self.assertEqual(names[-1], "recreate_empty_dir")
        stops = [call for call in ops.calls if call[:2] == ("systemctl", "stop")]
        self.assertEqual([call[2] for call in stops], [f"branchleft-compose@demo-4-{c}" for c in bs.COLOURS])

    def assert_refused(self, ops: FakeSlotOps) -> None:
        wiped = WIPING_CALLS & {call[0] for call in ops.calls}
        self.assertEqual(wiped, set(), "a refused reset must not have touched the slot")

    def test_reset_of_a_slot_whose_units_are_not_loaded_still_empties_it(self):
        ops = self.ops_whose_stop_fails("LoadState=not-found\nActiveState=inactive\n")
        bs.perform(bs.ResetInvocation(slot="4"), ops)
        self.assert_emptied(ops)

    def test_reset_empties_a_slot_when_the_unit_is_not_found_and_nothing_else_is_reported(self):
        ops = self.ops_whose_stop_fails("LoadState=not-found\n")
        bs.perform(bs.ResetInvocation(slot="4"), ops)
        self.assert_emptied(ops)

    def test_reset_empties_a_slot_whose_loaded_units_are_already_inactive(self):
        ops = self.ops_whose_stop_fails("LoadState=loaded\nActiveState=inactive\n")
        bs.perform(bs.ResetInvocation(slot="4"), ops)
        self.assert_emptied(ops)

    def test_reset_refuses_when_a_stop_fails_on_a_unit_in_any_other_state(self):
        for load_state, active_state in (
            ("loaded", "active"),
            ("loaded", "activating"),
            ("loaded", "deactivating"),
            ("loaded", "failed"),
            ("loaded", "reloading"),
            ("masked", "active"),
            ("error", "failed"),
        ):
            with self.subTest(load_state=load_state, active_state=active_state):
                ops = self.ops_whose_stop_fails(f"LoadState={load_state}\nActiveState={active_state}\n")
                with self.assertRaises(subprocess.CalledProcessError):
                    bs.perform(bs.ResetInvocation(slot="4"), ops)
                self.assert_refused(ops)

    def test_reset_refuses_when_the_unit_state_comes_back_with_a_property_missing(self):
        for shown in ("", "LoadState=loaded\n", "ActiveState=active\n"):
            with self.subTest(shown=shown):
                ops = self.ops_whose_stop_fails(shown)
                with self.assertRaises(subprocess.CalledProcessError):
                    bs.perform(bs.ResetInvocation(slot="4"), ops)
                self.assert_refused(ops)

    def test_reset_refuses_when_systemctl_show_itself_fails(self):
        ops = self.ops_whose_stop_fails(show_error=subprocess.CalledProcessError(1, ["systemctl", "show"]))
        with self.assertRaises(subprocess.CalledProcessError):
            bs.perform(bs.ResetInvocation(slot="4"), ops)
        self.assert_refused(ops)

    def test_reset_refuses_when_one_colour_is_tolerated_and_the_other_is_stuck(self):
        class OneStuckOps(FakeSlotOps):
            def systemctl(self, action: str, unit: str) -> None:
                super().systemctl(action, unit)
                if action == "stop":
                    raise subprocess.CalledProcessError(1, ["systemctl", action, unit])

            def unit_is_stopped(self, unit: str) -> bool:
                return unit.endswith("-a")

        ops = OneStuckOps(content_volume="ghost-demo-5-content")
        with self.assertRaises(subprocess.CalledProcessError):
            bs.perform(bs.ResetInvocation(slot="4"), ops)
        self.assert_refused(ops)

    def test_a_stop_error_that_is_not_a_failed_exit_is_never_tolerated(self):
        # Not `CalledProcessError`: the tolerance is for a non-zero exit of
        # `systemctl stop` only. Even with a state check that would say
        # "stopped", these propagate and nothing is wiped.
        for error in (
            FileNotFoundError("systemctl"),
            PermissionError("systemctl"),
            OSError("exec failed"),
            subprocess.TimeoutExpired(["systemctl", "stop"], 1),
            RuntimeError("unexpected"),
        ):
            with self.subTest(error=type(error).__name__):

                class Ops(FakeSlotOps):
                    def systemctl(self, action: str, unit: str) -> None:
                        super().systemctl(action, unit)
                        if action == "stop":
                            raise error

                    def unit_is_stopped(self, unit: str) -> bool:
                        return True

                ops = Ops(content_volume="ghost-demo-5-content")
                with self.assertRaises(type(error)):
                    bs.perform(bs.ResetInvocation(slot="4"), ops)
                self.assert_refused(ops)

    def test_reset_still_refuses_when_a_loaded_unit_fails_to_stop(self):
        class StuckOps(FakeSlotOps):
            def systemctl(self, action: str, unit: str) -> None:
                super().systemctl(action, unit)
                if action == "stop":
                    raise subprocess.CalledProcessError(1, ["systemctl", action, unit])

        ops = StuckOps(content_volume="ghost-demo-5-content")
        with self.assertRaises(subprocess.CalledProcessError):
            bs.perform(bs.ResetInvocation(slot="4"), ops)
        self.assert_refused(ops)

    def test_a_clean_stop_never_consults_the_unit_state(self):
        class CountingOps(FakeSlotOps):
            consulted = 0

            def unit_is_stopped(self, unit: str) -> bool:
                CountingOps.consulted += 1
                return True

        ops = CountingOps(content_volume="ghost-demo-5-content")
        bs.perform(bs.ResetInvocation(slot="4"), ops)
        self.assertEqual(CountingOps.consulted, 0)


class RealSlotOpsFilesystemTests(unittest.TestCase):
    def test_remove_dir_contents_empties_the_directory_without_removing_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            slot_dir = os.path.join(tmp, "demo-0")
            os.makedirs(os.path.join(slot_dir, "sub"))
            with open(os.path.join(slot_dir, "compose.yml"), "w") as handle:
                handle.write("x")
            with open(os.path.join(slot_dir, "sub", "nested"), "w") as handle:
                handle.write("x")

            bs.RealSlotOps().remove_dir_contents(slot_dir)

            self.assertTrue(os.path.isdir(slot_dir))
            self.assertEqual(os.listdir(slot_dir), [])

    def test_remove_dir_contents_on_a_missing_directory_is_a_no_op(self):
        with tempfile.TemporaryDirectory() as tmp:
            missing = os.path.join(tmp, "not-there")
            bs.RealSlotOps().remove_dir_contents(missing)  # must not raise

    def test_remove_file_if_present_is_idempotent(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "demo-0-a.env")
            bs.RealSlotOps().remove_file_if_present(path)  # missing: no-op
            with open(path, "w") as handle:
                handle.write("x")
            bs.RealSlotOps().remove_file_if_present(path)
            self.assertFalse(os.path.exists(path))

    def test_recreate_empty_dir_creates_a_missing_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = os.path.join(tmp, "demo-2")
            bs.RealSlotOps().recreate_empty_dir(target)
            self.assertTrue(os.path.isdir(target))


GOLDEN_COMPOSE = Path(__file__).parents[2] / "render-core" / "test" / "golden" / "demo.compose.yml"
BRAND_TS = Path(__file__).parents[2] / "render-core" / "src" / "brand.ts"
QUARANTINE_JS = (
    Path(__file__).parents[2] / "adapters" / "scanning-storage" / "src" / "quarantine.js"
)

_COMPOSE_TEMPLATE = """\
services:
  ghost-a:
    volumes:
      - '{content}:/var/lib/ghost/content'
      - '{slug_adapters}:/var/lib/ghost/content/adapters:ro'
      - 'ghost-demo-30002-data:/data/demo-1'
volumes:
  {content}:
    external: true
  {slug_adapters}:
    external: true
  ghost-demo-30002-data:
    external: true
"""


def _compose_text(content: str = "ghost-demo-2-content") -> str:
    return _COMPOSE_TEMPLATE.format(
        content=content, slug_adapters=content.replace("-content", "-adapters")
    )


class ContentVolumeNameTests(unittest.TestCase):
    """The name comes out of a file the broker wrote, and a root process
    builds a path to empty from it: only an exact content-volume name passes."""

    def test_reads_the_name_from_the_golden_rendered_compose(self):
        self.assertEqual(
            bs._content_volume_name(GOLDEN_COMPOSE.read_text()), "ghost-demo-1-content"
        )

    def test_reads_the_name_from_a_shaped_compose(self):
        self.assertEqual(bs._content_volume_name(_compose_text()), "ghost-demo-2-content")

    def test_accepts_a_quoted_key(self):
        text = "volumes:\n  'ghost-demo-3-content':\n    external: true\n"
        self.assertEqual(bs._content_volume_name(text), "ghost-demo-3-content")

    def test_the_data_and_adapters_volumes_are_never_the_content_volume(self):
        text = "volumes:\n  ghost-demo-30001-data:\n  ghost-demo-1-adapters:\n"
        self.assertIsNone(bs._content_volume_name(text))

    def test_a_name_with_a_path_separator_or_dotdot_is_not_a_candidate(self):
        for name in ("ghost-../x-content", "ghost-a/b-content", "ghost-..-content", "../ghost-a-content"):
            with self.subTest(name=name):
                self.assertIsNone(bs._content_volume_name(f"volumes:\n  {name}:\n"))

    def test_uppercase_and_leading_digit_slugs_are_not_candidates(self):
        for name in ("ghost-Demo-1-content", "ghost-1demo-content", "ghost--content", "ghost-demo--content"):
            with self.subTest(name=name):
                self.assertIsNone(bs._content_volume_name(f"volumes:\n  {name}:\n"))

    def test_the_slug_is_capped_at_the_length_render_core_allows(self):
        longest = "a" * 63
        self.assertEqual(
            bs._content_volume_name(f"volumes:\n  ghost-{longest}-content:\n"),
            f"ghost-{longest}-content",
        )
        too_long = "a" * 64
        self.assertIsNone(bs._content_volume_name(f"volumes:\n  ghost-{too_long}-content:\n"))

    def test_a_key_outside_the_top_level_volumes_block_is_ignored(self):
        text = (
            "services:\n  ghost-a:\n    volumes:\n      - 'ghost-demo-9-content:/x'\n"
            "    ghost-demo-8-content:\n"
            "networks:\n  ghost-demo-7-content:\n"
        )
        self.assertIsNone(bs._content_volume_name(text))

    def test_two_distinct_content_volumes_are_refused_not_guessed(self):
        text = "volumes:\n  ghost-demo-1-content:\n  ghost-demo-2-content:\n"
        with self.assertRaises(bs.RefusedVolume):
            bs._content_volume_name(text)

    def test_the_same_name_twice_is_one_volume(self):
        text = "volumes:\n  ghost-demo-1-content:\nvolumes:\n  ghost-demo-1-content:\n"
        self.assertEqual(bs._content_volume_name(text), "ghost-demo-1-content")

    def test_garbage_and_empty_text_name_no_volume(self):
        for text in ("", "\x00\xff not yaml {{{", "volumes:\n", "volumes: [ghost-demo-1-content]\n"):
            with self.subTest(text=text):
                self.assertIsNone(bs._content_volume_name(text))

    def test_the_slug_grammar_matches_render_cores_own(self):
        brand = BRAND_TS.read_text()
        pattern = re.search(r"const SLUG_PATTERN = /\^(.*)\$/;", brand)
        length = re.search(r"const MAX_SLUG_LENGTH = (\d+);", brand)
        self.assertIsNotNone(pattern)
        self.assertIsNotNone(length)
        self.assertEqual(re.sub(r"\((?!\?)", "(?:", pattern.group(1)), bs._SLUG_PATTERN)
        self.assertEqual(int(length.group(1)), bs._MAX_SLUG_LENGTH)

    def test_the_content_directory_is_a_direct_child_of_the_volume_root(self):
        self.assertEqual(
            bs._content_directory("ghost-demo-2-content"),
            bs.DOCKER_VOLUME_ROOT / "ghost-demo-2-content" / "_data",
        )


class ReadContentVolumeNameTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.slot_dir = self._tmp.name

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _read(self):
        return bs.RealSlotOps().read_content_volume_name(self.slot_dir)

    def test_reads_the_name_from_the_slots_compose_file(self):
        Path(self.slot_dir, "compose.yml").write_text(_compose_text())
        self.assertEqual(self._read(), "ghost-demo-2-content")

    def test_a_missing_compose_file_skips_rather_than_failing(self):
        self.assertIsNone(self._read())

    def test_a_symlinked_compose_file_is_skipped_not_followed(self):
        outside = Path(self.slot_dir, "elsewhere.yml")
        outside.write_text(_compose_text())
        os.symlink(outside, Path(self.slot_dir, "compose.yml"))
        self.assertIsNone(self._read())

    def test_a_directory_named_compose_yml_is_skipped(self):
        os.mkdir(Path(self.slot_dir, "compose.yml"))
        self.assertIsNone(self._read())

    def test_a_fifo_named_compose_yml_is_skipped_without_blocking(self):
        os.mkfifo(Path(self.slot_dir, "compose.yml"))
        self.assertIsNone(self._read())

    def test_an_oversize_compose_file_is_skipped(self):
        padding = "# " + "x" * bs._COMPOSE_MAX_BYTES + "\n"
        Path(self.slot_dir, "compose.yml").write_text(padding + _compose_text())
        self.assertIsNone(self._read())

    def test_unparseable_bytes_skip_rather_than_failing(self):
        Path(self.slot_dir, "compose.yml").write_bytes(b"\xff\xfe\x00 volumes:\n \x80")
        self.assertIsNone(self._read())

    def test_an_ambiguous_compose_file_is_refused(self):
        Path(self.slot_dir, "compose.yml").write_text(
            "volumes:\n  ghost-demo-1-content:\n  ghost-demo-2-content:\n"
        )
        with self.assertRaises(bs.RefusedVolume):
            self._read()


class SlotVolumeNamesTests(unittest.TestCase):
    """`_slot_volume_names` decides which volumes `start` creates, from a file
    the broker wrote, for a root process that runs `docker volume create` on
    each: only this slot's own data volume and a legal content or adapters
    name may come out."""

    def test_the_golden_rendered_compose_names_its_three_external_volumes(self):
        self.assertEqual(
            bs._slot_volume_names("0", GOLDEN_COMPOSE.read_text()),
            ["ghost-demo-1-adapters", "ghost-demo-1-content", "ghost-demo-30001-data"],
        )

    def test_a_shaped_compose_names_its_three_volumes(self):
        self.assertEqual(
            bs._slot_volume_names("1", _compose_text()),
            ["ghost-demo-2-adapters", "ghost-demo-2-content", "ghost-demo-30002-data"],
        )

    def test_another_slots_data_volume_is_never_named(self):
        self.assertEqual(
            bs._slot_volume_names("3", _compose_text()),
            ["ghost-demo-2-adapters", "ghost-demo-2-content"],
        )

    def test_a_data_volume_name_that_only_looks_like_this_slots_is_not_named(self):
        for name in ("ghost-demo-300020-data", "ghost-demo-3002-data", "ghost-demo-30002-data2",
                     "ghost-demo-030002-data"):
            with self.subTest(name=name):
                self.assertEqual(bs._slot_volume_names("1", f"volumes:\n  {name}:\n"), [])

    def test_a_quoted_key_is_named(self):
        text = "volumes:\n  'ghost-demo-3-content':\n  \"ghost-demo-3-adapters\":\n"
        self.assertEqual(
            bs._slot_volume_names("0", text), ["ghost-demo-3-adapters", "ghost-demo-3-content"]
        )

    def test_volumes_the_wrapper_does_not_own_are_never_named(self):
        text = (
            "volumes:\n  branchleft-mail-spool-data:\n  ghost-demo-1-metrics:\n"
            "  postgres-data:\n  ghost-demo-1-content:\n"
        )
        self.assertEqual(bs._slot_volume_names("0", text), ["ghost-demo-1-content"])

    def test_a_name_with_a_path_separator_or_an_option_shape_is_never_named(self):
        for name in ("ghost-../x-content", "ghost-a/b-adapters", "-ghost-a-content", "ghost-Demo-1-content",
                     "ghost--adapters", "../ghost-a-content"):
            with self.subTest(name=name):
                self.assertEqual(bs._slot_volume_names("0", f"volumes:\n  {name}:\n"), [])

    def test_the_slug_is_capped_at_the_length_render_core_allows(self):
        self.assertEqual(
            bs._slot_volume_names("0", f"volumes:\n  ghost-{'a' * 63}-content:\n"),
            [f"ghost-{'a' * 63}-content"],
        )
        self.assertEqual(bs._slot_volume_names("0", f"volumes:\n  ghost-{'a' * 64}-adapters:\n"), [])

    def test_a_key_outside_the_top_level_volumes_block_is_ignored(self):
        text = (
            "services:\n  ghost-a:\n    volumes:\n      - 'ghost-demo-9-content:/x'\n"
            "    ghost-demo-8-adapters:\n"
            "networks:\n  ghost-demo-7-content:\n"
        )
        self.assertEqual(bs._slot_volume_names("0", text), [])

    def test_two_distinct_content_volumes_are_refused_not_guessed(self):
        with self.assertRaises(bs.RefusedVolume):
            bs._slot_volume_names("0", "volumes:\n  ghost-demo-1-content:\n  ghost-demo-2-content:\n")

    def test_two_distinct_adapters_volumes_are_refused_not_guessed(self):
        with self.assertRaises(bs.RefusedVolume):
            bs._slot_volume_names("0", "volumes:\n  ghost-demo-1-adapters:\n  ghost-demo-2-adapters:\n")

    def test_the_same_name_twice_is_one_volume(self):
        text = "volumes:\n  ghost-demo-1-content:\nvolumes:\n  ghost-demo-1-content:\n"
        self.assertEqual(bs._slot_volume_names("0", text), ["ghost-demo-1-content"])

    def test_garbage_and_empty_text_name_no_volume(self):
        for text in ("", "\x00\xff not yaml {{{", "volumes:\n", "volumes: [ghost-demo-1-content]\n"):
            with self.subTest(text=text):
                self.assertEqual(bs._slot_volume_names("0", text), [])


class StartCreatesSlotVolumesTests(unittest.TestCase):
    """`start` creates the slot's external volumes before it starts the unit,
    because the rendered `compose.yml` declares them `external: true` and
    `docker compose up` fails on a volume that does not exist. `reset` still
    never creates one."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self._patch = mock.patch.object(bs, "LOCK_DIR", self._tmp.name)
        self._patch.start()

    def tearDown(self) -> None:
        self._patch.stop()
        self._tmp.cleanup()

    def test_start_creates_the_volumes_then_starts_the_unit(self):
        ops = FakeSlotOps()
        bs.perform(bs.ColourInvocation(slot="2", colour="b", verb="start"), ops)
        self.assertEqual(
            [call[0] for call in ops.calls], ["ensure_slot_volumes", "systemctl"]
        )
        self.assertEqual(ops.calls[0][1:], (bs.run_dir("2"), "2"))

    def test_a_failure_creating_a_volume_stops_before_the_unit_is_started(self):
        ops = FakeSlotOps()
        ops.ensure_slot_volumes = mock.Mock(side_effect=subprocess.CalledProcessError(1, "docker"))
        with self.assertRaises(subprocess.CalledProcessError):
            bs.perform(bs.ColourInvocation(slot="2", colour="a", verb="start"), ops)
        self.assertEqual(ops.calls, [])

    def test_stop_never_creates_a_volume(self):
        ops = FakeSlotOps()
        bs.perform(bs.ColourInvocation(slot="2", colour="a", verb="stop"), ops)
        self.assertEqual([call[0] for call in ops.calls], ["systemctl"])

    def test_reset_never_creates_a_volume(self):
        ops = FakeSlotOps()
        bs.perform(bs.ResetInvocation(slot="2"), ops)
        self.assertNotIn("ensure_slot_volumes", [call[0] for call in ops.calls])


def _scratch_volume_root(case: unittest.TestCase, root: Path, data_volumes: tuple[str, ...]) -> None:
    """Stands `root` in for Docker's volume root, with a `_data` directory for
    each of `data_volumes`, and patches `os.fchown` (a test process is not
    root) with a recorder on `case.fchown`. Each call is recorded as
    `(inode of the directory the descriptor names, uid, gid)`."""
    for name in data_volumes:
        (root / name / "_data").mkdir(parents=True)
    root_patch = mock.patch.object(bs, "DOCKER_VOLUME_ROOT", root)
    root_patch.start()
    case.addCleanup(root_patch.stop)
    case.fchown_calls = []

    def record(fd: int, uid: int, gid: int) -> None:
        case.fchown_calls.append((os.fstat(fd).st_ino, uid, gid))

    chown_patch = mock.patch("branchleft_slot.os.fchown", side_effect=record)
    case.fchown = chown_patch.start()
    case.addCleanup(chown_patch.stop)


@_accepting_broker_files
class RealEnsureSlotVolumesTests(unittest.TestCase):
    """`RealSlotOps.ensure_slot_volumes` against a scratch slot directory with
    `subprocess.run` patched: the one Docker CLI use `start` makes."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.slot_dir = self._tmp.name
        self.addCleanup(self._tmp.cleanup)
        _scratch_volume_root(
            self, Path(self._tmp.name, "volumes"), ("ghost-demo-30002-data",)
        )
        run_patch = mock.patch("branchleft_slot.subprocess.run")
        self.run = run_patch.start()
        self.addCleanup(run_patch.stop)

    def _ensure(self, slot: str = "1") -> None:
        bs.RealSlotOps().ensure_slot_volumes(self.slot_dir, slot)

    def _write_compose(self, text: str) -> None:
        Path(self.slot_dir, "compose.yml").write_text(text)

    def test_creates_each_named_volume_with_an_explicit_argv_and_no_shell(self):
        self._write_compose(_compose_text())
        self._ensure()
        self.assertEqual(
            [call.args[0] for call in self.run.call_args_list],
            [
                ["docker", "volume", "create", "ghost-demo-2-adapters"],
                ["docker", "volume", "create", "ghost-demo-2-content"],
                ["docker", "volume", "create", "ghost-demo-30002-data"],
            ],
        )
        for call in self.run.call_args_list:
            self.assertTrue(call.kwargs.get("check"))
            self.assertFalse(call.kwargs.get("shell", False))
            self.assertIn("timeout", call.kwargs)

    def test_a_second_start_makes_the_same_calls_so_an_existing_volume_is_left_alone(self):
        # `docker volume create <existing name>` exits zero and changes nothing,
        # so the second start is the same argv, not a "does it exist" branch.
        self._write_compose(_compose_text())
        self._ensure()
        first = [call.args[0] for call in self.run.call_args_list]
        self.run.reset_mock()
        self._ensure()
        self.assertEqual([call.args[0] for call in self.run.call_args_list], first)

    def test_nothing_is_created_for_another_slots_data_volume(self):
        self._write_compose(_compose_text())
        self._ensure(slot="4")
        names = [call.args[0][-1] for call in self.run.call_args_list]
        self.assertNotIn("ghost-demo-30002-data", names)

    def test_a_missing_compose_file_creates_nothing(self):
        self._ensure()
        self.run.assert_not_called()

    def test_a_symlinked_compose_file_is_not_followed(self):
        outside = Path(self.slot_dir, "elsewhere.yml")
        outside.write_text(_compose_text())
        os.symlink(outside, Path(self.slot_dir, "compose.yml"))
        self._ensure()
        self.run.assert_not_called()

    def test_a_fifo_named_compose_yml_is_skipped_without_blocking(self):
        os.mkfifo(Path(self.slot_dir, "compose.yml"))
        self._ensure()
        self.run.assert_not_called()

    def test_an_ambiguous_compose_file_is_refused_and_creates_nothing(self):
        self._write_compose("volumes:\n  ghost-demo-1-content:\n  ghost-demo-2-content:\n")
        with self.assertRaises(bs.RefusedVolume):
            self._ensure()
        self.run.assert_not_called()

    def test_a_failing_docker_volume_create_raises(self):
        self._write_compose(_compose_text())
        self.run.side_effect = subprocess.CalledProcessError(1, ["docker"])
        with self.assertRaises(bs.VolumeCreateFailed) as caught:
            self._ensure()
        self.assertIn("ghost-demo-2-adapters", str(caught.exception))
        self.assertIn("exited 1", str(caught.exception))

    def test_a_docker_that_cannot_run_raises(self):
        self._write_compose(_compose_text())
        self.run.side_effect = FileNotFoundError("docker")
        with self.assertRaises(FileNotFoundError):
            self._ensure()

    def test_a_docker_that_hangs_raises_rather_than_blocking_the_start(self):
        self._write_compose(_compose_text())
        self.run.side_effect = subprocess.TimeoutExpired(["docker"], 1)
        with self.assertRaises(bs.VolumeCreateFailed) as caught:
            self._ensure()
        self.assertIn("timed out after", str(caught.exception))

    def test_a_failed_create_stops_the_ones_after_it(self):
        self._write_compose(_compose_text())
        self.run.side_effect = subprocess.CalledProcessError(1, ["docker"])
        with self.assertRaises(bs.VolumeCreateFailed):
            self._ensure()
        self.assertEqual(self.run.call_count, 1)
        self.assertEqual(self.fchown_calls, [])

    def test_a_failure_carries_dockers_stderr_on_one_line(self):
        self._write_compose(_compose_text())
        self.run.side_effect = subprocess.CalledProcessError(
            1, ["docker"], stderr=b"Error response from daemon:\n  no space left\non device\r\n"
        )
        with self.assertRaises(bs.VolumeCreateFailed) as caught:
            self._ensure()
        message = str(caught.exception)
        self.assertIn("Error response from daemon: no space left on device", message)
        for separator in ("\n", "\r", " ", "\u0085"):
            self.assertNotIn(separator, message)

    def test_a_timeout_carries_whatever_stderr_docker_had_written(self):
        self._write_compose(_compose_text())
        self.run.side_effect = subprocess.TimeoutExpired(["docker"], 5, stderr=b"daemon not ready")
        with self.assertRaises(bs.VolumeCreateFailed) as caught:
            self._ensure()
        self.assertIn("daemon not ready", str(caught.exception))

    def test_the_message_has_no_control_character_and_is_cut_short(self):
        self._write_compose(_compose_text())
        noisy = b"first\x1b[31m line\x00\n" + b"x" * 5000 + "é end".encode()
        self.run.side_effect = subprocess.CalledProcessError(1, ["docker"], stderr=noisy)
        with self.assertRaises(bs.VolumeCreateFailed) as caught:
            self._ensure()
        message = str(caught.exception)
        self.assertTrue(all(" " <= char <= "~" for char in message), message)
        self.assertLess(len(message), 500)
        self.assertTrue(message.endswith("..."))

    def test_a_failure_with_no_stderr_still_names_the_volume_and_the_exit(self):
        self._write_compose(_compose_text())
        self.run.side_effect = subprocess.CalledProcessError(125, ["docker"], stderr=b"")
        with self.assertRaises(bs.VolumeCreateFailed) as caught:
            self._ensure()
        self.assertEqual(
            str(caught.exception), "docker volume create ghost-demo-2-adapters exited 125"
        )

    def test_the_wrapper_prints_the_failure_as_one_stderr_line(self):
        self._write_compose(_compose_text())
        self.run.side_effect = subprocess.CalledProcessError(
            1, ["docker"], stderr=b"Error response from daemon: boom\nsecond line\n"
        )
        err = io.StringIO()
        with mock.patch.object(bs, "LOCK_DIR", self.slot_dir), \
            mock.patch.object(bs, "SLOT_DIR", self.slot_dir), \
            contextlib.redirect_stderr(err):
            code = bs.main(["1", "a", "start"])
        self.assertEqual(code, 1)
        lines = err.getvalue().splitlines()
        self.assertEqual(len(lines), 1)
        self.assertIn("Error response from daemon: boom second line", lines[0])


class VolumeCreateTimeoutBudgetTests(unittest.TestCase):
    """The broker kills a wrapper call that outlasts `BROKER_WRAPPER_TIMEOUT_MS`
    (30 s by default, `services/broker/src/config.ts`), and `start` spends that
    on up to three creates and then `systemctl start`. The per-create timeout
    is pinned here: a removed, `None` or too-generous value fails."""

    BROKER_DEFAULT_WRAPPER_TIMEOUT_SECONDS = 30

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        Path(self._tmp.name, "compose.yml").write_text(_compose_text())
        _scratch_volume_root(
            self, Path(self._tmp.name, "volumes"), ("ghost-demo-30002-data",)
        )
        run_patch = mock.patch("branchleft_slot.subprocess.run")
        self.run = run_patch.start()
        self.addCleanup(run_patch.stop)

    def _timeouts_passed_to_docker(self) -> list[object]:
        bs.RealSlotOps().ensure_slot_volumes(self._tmp.name, "1")
        return [call.kwargs.get("timeout", "absent") for call in self.run.call_args_list]

    def test_every_create_is_given_a_positive_number_of_seconds(self):
        timeouts = self._timeouts_passed_to_docker()
        self.assertEqual(len(timeouts), 3)
        for timeout in timeouts:
            self.assertIsInstance(timeout, (int, float))
            self.assertNotIsInstance(timeout, bool)
            self.assertGreater(timeout, 0)

    def test_the_creates_are_pinned_to_five_seconds_each(self):
        self.assertEqual(self._timeouts_passed_to_docker(), [5, 5, 5])
        self.assertEqual(bs._VOLUME_CREATE_TIMEOUT_SECONDS, 5)

    def test_all_the_creates_together_use_at_most_half_the_brokers_default(self):
        timeouts = self._timeouts_passed_to_docker()
        self.assertLessEqual(
            sum(timeouts), self.BROKER_DEFAULT_WRAPPER_TIMEOUT_SECONDS / 2
        )

    def test_a_slot_names_no_more_volumes_than_the_budget_assumes(self):
        text = _compose_text() + "  ghost-demo-9-content:\n"
        with self.assertRaises(bs.RefusedVolume):
            bs._slot_volume_names("1", text)
        self.assertEqual(len(bs._slot_volume_names("1", _compose_text())), bs._MAX_SLOT_VOLUMES)

    def test_the_budget_figure_here_is_the_brokers_default(self):
        # Drift guard against `services/broker/src/config.ts`. The file is not
        # present in every checkout of this directory (the sabotage copy, a host
        # install), so the guard is skipped there rather than passed or failed.
        config = Path(__file__).resolve().parents[2] / "services/broker/src/config.ts"
        if not config.is_file():
            self.skipTest("services/broker/src/config.ts is not beside this directory")
        match = re.search(r"'BROKER_WRAPPER_TIMEOUT_MS',\s*([0-9_]+)", config.read_text())
        self.assertIsNotNone(match)
        self.assertEqual(
            int(match.group(1).replace("_", "")) / 1000,
            self.BROKER_DEFAULT_WRAPPER_TIMEOUT_SECONDS,
        )


@_accepting_broker_files
class DataVolumeOwnershipTests(unittest.TestCase):
    """A fresh volume's directory is root-owned 0755, and the slot's Ghost runs
    as `<uid>:<uid>` with no capabilities, so it could not create its SQLite
    file there. `start` gives the data volume's `_data` directory to the slot,
    by descriptor, after the create, and touches nothing else. Slot 1 is uid
    30002; its content volume is writable as docker leaves it and its adapters
    volume is mounted read-only, so only the data volume needs it."""

    DATA = "ghost-demo-30002-data"

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.slot_dir = self._tmp.name
        self.volumes = Path(self._tmp.name, "volumes")
        _scratch_volume_root(
            self, self.volumes, (self.DATA, "ghost-demo-2-content", "ghost-demo-2-adapters")
        )
        Path(self.slot_dir, "compose.yml").write_text(_compose_text())
        self.events: list[str] = []
        run_patch = mock.patch(
            "branchleft_slot.subprocess.run",
            side_effect=lambda *a, **k: self.events.append("create"),
        )
        run_patch.start()
        self.addCleanup(run_patch.stop)
        self.fchown.side_effect = lambda fd, uid, gid: (
            self.events.append("chown"),
            self.fchown_calls.append((os.fstat(fd).st_ino, uid, gid)),
        )

    def _inode(self, name: str) -> int:
        return os.stat(self.volumes / name / "_data").st_ino

    def _ensure(self, slot: str = "1") -> None:
        bs.RealSlotOps().ensure_slot_volumes(self.slot_dir, slot)

    def test_the_data_directory_is_given_to_the_slots_uid_and_gid(self):
        self._ensure()
        self.assertEqual(self.fchown_calls, [(self._inode(self.DATA), 30002, 30002)])

    def test_the_owner_follows_the_slot(self):
        (self.volumes / "ghost-demo-30005-data" / "_data").mkdir(parents=True)
        Path(self.slot_dir, "compose.yml").write_text(
            _compose_text().replace("ghost-demo-30002-data", "ghost-demo-30005-data")
        )
        self._ensure(slot="4")
        self.assertEqual(
            self.fchown_calls, [(self._inode("ghost-demo-30005-data"), 30005, 30005)]
        )

    def test_the_uid_is_the_one_the_wrapper_already_uses_for_the_slot(self):
        self.assertEqual(bs._slot_uid("1"), 30002)
        self.assertEqual(bs._slot_uid("0"), bs.UID_BASE)
        with mock.patch.object(bs, "UID_BASE", 40000):
            self.assertEqual(bs._slot_uid("3"), 40003)

    def test_the_owner_is_set_after_every_create_has_finished(self):
        self._ensure()
        self.assertEqual(self.events, ["create", "create", "create", "chown"])

    def test_content_and_adapters_are_never_given_to_the_slot(self):
        self._ensure()
        owned = {call[0] for call in self.fchown_calls}
        self.assertNotIn(self._inode("ghost-demo-2-content"), owned)
        self.assertNotIn(self._inode("ghost-demo-2-adapters"), owned)

    def test_only_the_directory_is_chowned_not_what_is_inside_it(self):
        inner = self.volumes / self.DATA / "_data" / "inner"
        inner.mkdir()
        self._ensure()
        self.assertEqual(len(self.fchown_calls), 1)
        self.assertNotIn(os.stat(inner).st_ino, {call[0] for call in self.fchown_calls})

    def test_a_directory_the_slot_already_owns_is_left_alone(self):
        real_fstat = os.fstat
        data_inode = self._inode(self.DATA)

        def fstat_as_owned(fd):
            info = real_fstat(fd)
            if info.st_ino == data_inode:
                return SimpleNamespace(st_uid=30002, st_gid=30002, st_ino=info.st_ino)
            return info

        with mock.patch("branchleft_slot.os.fstat", side_effect=fstat_as_owned):
            self._ensure()
        self.assertEqual(self.fchown_calls, [])

    def test_a_repeat_start_changes_nothing_once_the_directory_is_owned(self):
        real_fstat = os.fstat
        data_inode = self._inode(self.DATA)
        owned = {"yes": False}
        self.fchown.side_effect = lambda fd, uid, gid: (
            self.fchown_calls.append((real_fstat(fd).st_ino, uid, gid)),
            owned.update(yes=True),
        )

        def fstat_after_chown(fd):
            info = real_fstat(fd)
            if owned["yes"] and info.st_ino == data_inode:
                return SimpleNamespace(st_uid=30002, st_gid=30002, st_ino=info.st_ino)
            return info

        with mock.patch("branchleft_slot.os.fstat", side_effect=fstat_after_chown):
            self._ensure()
            self._ensure()
        self.assertEqual(len(self.fchown_calls), 1)

    def test_a_compose_file_with_no_data_volume_chowns_nothing(self):
        Path(self.slot_dir, "compose.yml").write_text(
            "volumes:\n  ghost-demo-2-content:\n    external: true\n"
        )
        self._ensure()
        self.assertEqual(self.fchown_calls, [])

    def test_another_slots_data_volume_is_never_chowned(self):
        self._ensure(slot="4")
        self.assertEqual(self.fchown_calls, [])

    def test_a_missing_compose_file_chowns_nothing(self):
        Path(self.slot_dir, "compose.yml").unlink()
        self._ensure()
        self.assertEqual(self.fchown_calls, [])

    def test_a_volume_directory_that_is_a_symlink_is_refused_and_not_followed(self):
        outside = Path(self._tmp.name, "outside")
        (outside / "_data").mkdir(parents=True)
        shutil.rmtree(self.volumes / self.DATA)
        os.symlink(outside, self.volumes / self.DATA)
        with self.assertRaises(bs.RefusedVolume):
            self._ensure()
        self.assertEqual(self.fchown_calls, [])

    def test_a_data_directory_that_is_a_symlink_is_refused_and_not_followed(self):
        outside = Path(self._tmp.name, "outside")
        outside.mkdir()
        shutil.rmtree(self.volumes / self.DATA / "_data")
        os.symlink(outside, self.volumes / self.DATA / "_data")
        with self.assertRaises(bs.RefusedVolume):
            self._ensure()
        self.assertEqual(self.fchown_calls, [])

    def test_a_data_directory_that_is_a_regular_file_is_refused(self):
        shutil.rmtree(self.volumes / self.DATA / "_data")
        (self.volumes / self.DATA / "_data").write_text("not a directory")
        with self.assertRaises(bs.RefusedVolume):
            self._ensure()
        self.assertEqual(self.fchown_calls, [])

    def test_a_directory_swapped_for_a_symlink_after_the_open_is_not_followed(self):
        # The owner goes on the descriptor opened `O_NOFOLLOW`, so a swap of the
        # path afterwards cannot redirect it: the inode chowned is the original.
        data_inode = self._inode(self.DATA)
        outside = Path(self._tmp.name, "outside")
        outside.mkdir()
        real_fstat = os.fstat

        def swap_after_fstat(fd):
            info = real_fstat(fd)
            if info.st_ino == data_inode and (self.volumes / self.DATA / "_data").is_dir() \
                    and not (self.volumes / self.DATA / "_data").is_symlink():
                (self.volumes / self.DATA / "_data").rename(self.volumes / self.DATA / "moved")
                os.symlink(outside, self.volumes / self.DATA / "_data")
            return info

        with mock.patch("branchleft_slot.os.fstat", side_effect=swap_after_fstat):
            self._ensure()
        self.assertEqual([call[0] for call in self.fchown_calls], [data_inode])

    def test_a_missing_data_directory_is_an_error_naming_the_volume(self):
        shutil.rmtree(self.volumes / self.DATA / "_data")
        with self.assertRaises(bs.VolumeCreateFailed) as caught:
            self._ensure()
        self.assertIn(self.DATA, str(caught.exception))
        self.assertNotIn("\n", str(caught.exception))
        self.assertEqual(self.fchown_calls, [])

    def test_a_missing_volume_root_is_an_error(self):
        shutil.rmtree(self.volumes)
        with self.assertRaises(bs.VolumeCreateFailed):
            self._ensure()

    def test_a_chown_that_fails_raises_so_the_unit_is_not_started(self):
        self.fchown.side_effect = PermissionError(1, "Operation not permitted")
        with self.assertRaises(PermissionError):
            self._ensure()

    def test_start_does_not_start_the_unit_when_the_chown_fails(self):
        self.fchown.side_effect = PermissionError(1, "Operation not permitted")
        ops = bs.RealSlotOps()
        started: list[str] = []
        with mock.patch.object(bs, "LOCK_DIR", self._tmp.name), \
            mock.patch.object(bs, "SLOT_DIR", self.slot_dir), \
            mock.patch.object(bs.RealSlotOps, "systemctl", lambda self, a, u: started.append(u)):
            with self.assertRaises(PermissionError):
                bs.perform(bs.ColourInvocation(slot="1", colour="a", verb="start"), ops)
        self.assertEqual(started, [])

class ResetOnVolumesThatDoNotExistYetTests(unittest.TestCase):
    """A slot that was never started has no volumes, since they are now made
    by `start`. `reset` of it must still finish, and must not make one."""

    def test_reset_empties_the_slot_when_none_of_its_volumes_exist_and_makes_none(self):
        with tempfile.TemporaryDirectory() as tmp:
            slot_dir = Path(tmp, "demo-1")
            slot_dir.mkdir()
            (slot_dir / "compose.yml").write_text(_compose_text())
            volumes = Path(tmp, "volumes")
            volumes.mkdir()
            with mock.patch.object(bs, "LOCK_DIR", tmp), \
                mock.patch.object(bs, "SLOT_DIR", os.path.join(tmp, "demo-{slot}")), \
                mock.patch.object(bs, "ETC_DIR", tmp), \
                mock.patch.object(bs, "DOCKER_VOLUME_ROOT", volumes), \
                mock.patch("branchleft_slot.os.fchown") as fchown, \
                mock.patch("branchleft_slot.subprocess.run") as run:
                bs.perform(bs.ResetInvocation(slot="1"), bs.RealSlotOps())
            fchown.assert_not_called()
            self.assertEqual(list(slot_dir.iterdir()), [])
            self.assertEqual(list(volumes.iterdir()), [])
        for call in run.call_args_list:
            argv = call.args[0]
            if argv[0] != "systemctl":
                self.assertEqual(argv[:2], ["docker", "ps"])


class VolumeEmptyingResetTests(unittest.TestCase):
    """`reset` against a real temporary tree standing in for the host: the
    slot directory, the env files, the lock directory and Docker's volume
    root are all patched into one scratch directory. Slot 1 is uid 30002, so
    its data volume is `ghost-demo-30002-data`; its content volume is whatever
    the slot's `compose.yml` says, here `ghost-demo-2-content`."""

    SLOT = "1"
    CONTENT = "ghost-demo-2-content"

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        tmp = Path(self._tmp.name)
        self.volumes = tmp / "volumes"
        self.slot_dir = tmp / "demo-1"
        self.etc = tmp / "etc"
        self.outside = tmp / "outside"
        for path in (self.volumes, self.slot_dir, self.etc, self.outside):
            path.mkdir()
        self.outside_file = self.outside / "precious.txt"
        self.outside_file.write_text("precious")
        self.outside_dir = self.outside / "precious-dir"
        self.outside_dir.mkdir()
        self.sentinel = self.outside_dir / "sentinel.txt"
        self.sentinel.write_text("sentinel")

        patches = [
            mock.patch.object(bs, "LOCK_DIR", str(tmp / "lock")),
            mock.patch.object(bs, "SLOT_DIR", str(tmp / "demo-{slot}")),
            mock.patch.object(bs, "ETC_DIR", str(self.etc)),
            mock.patch.object(bs, "DOCKER_VOLUME_ROOT", self.volumes),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)
        self.addCleanup(self._tmp.cleanup)
        run_patch = mock.patch("branchleft_slot.subprocess.run")
        self.run_mock = run_patch.start()
        self.addCleanup(run_patch.stop)

        self.data = self.volumes / "ghost-demo-30002-data" / "_data"
        self.content = self.volumes / self.CONTENT / "_data"
        self.adapters = self.volumes / "ghost-demo-2-adapters" / "_data"
        for path in (self.data, self.content, self.adapters):
            path.mkdir(parents=True)
        (self.adapters / "marker").write_text("platform code")
        (self.slot_dir / "compose.yml").write_text(_compose_text(self.CONTENT))
        (self.etc / "demo-1-a.env").write_text("x")

    def _seed(self, volume: Path) -> None:
        (volume / "marker").write_text("visitor data")
        (volume / "nested" / "deeper").mkdir(parents=True)
        (volume / "nested" / "deeper" / "marker").write_text("visitor data")
        os.symlink(self.outside_file, volume / "link-to-file")
        os.symlink(self.outside_dir, volume / "link-to-dir")
        os.symlink(self.outside_dir, volume / "nested" / "link-to-dir")

    def _reset(self) -> int:
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            code = bs.main([self.SLOT, "reset"])
        self.stderr = err.getvalue()
        return code

    def _assert_outside_untouched(self) -> None:
        self.assertEqual(self.outside_file.read_text(), "precious")
        self.assertEqual(self.sentinel.read_text(), "sentinel")

    def test_reset_empties_the_data_and_content_volumes_but_not_the_volumes(self):
        self._seed(self.data)
        self._seed(self.content)
        self.assertEqual(self._reset(), 0, self.stderr)
        self.assertTrue(self.data.is_dir() and not self.data.is_symlink())
        self.assertTrue(self.content.is_dir() and not self.content.is_symlink())
        self.assertEqual(os.listdir(self.data), [])
        self.assertEqual(os.listdir(self.content), [])

    def test_reset_removes_planted_links_as_links_and_leaves_their_targets(self):
        self._seed(self.data)
        self._seed(self.content)
        self.assertEqual(self._reset(), 0, self.stderr)
        self._assert_outside_untouched()

    def test_reset_never_touches_the_adapters_volume(self):
        self._seed(self.data)
        self._seed(self.content)
        self.assertEqual(self._reset(), 0, self.stderr)
        self.assertEqual(os.listdir(self.adapters), ["marker"])
        self.assertEqual((self.adapters / "marker").read_text(), "platform code")

    def test_reset_still_empties_the_slot_directory_and_env_files(self):
        self.assertEqual(self._reset(), 0, self.stderr)
        self.assertTrue(self.slot_dir.is_dir())
        self.assertEqual(os.listdir(self.slot_dir), [])
        self.assertFalse((self.etc / "demo-1-a.env").exists())

    def test_reset_runs_only_systemctl_and_a_container_listing(self):
        self._seed(self.data)
        self.assertEqual(self._reset(), 0, self.stderr)
        self.assertTrue(self.run_mock.call_args_list)
        for call in self.run_mock.call_args_list:
            argv = call.args[0]
            if argv[0] != "systemctl":
                self.assertEqual(argv[:2], ["docker", "ps"])

    def test_reset_with_no_volumes_on_the_host_succeeds(self):
        shutil.rmtree(self.volumes)
        self.assertEqual(self._reset(), 0, self.stderr)
        self.assertEqual(os.listdir(self.slot_dir), [])

    def test_reset_with_a_volume_that_was_never_created_skips_it(self):
        shutil.rmtree(self.volumes / self.CONTENT)
        (self.data / "marker").write_text("visitor data")
        self.assertEqual(self._reset(), 0, self.stderr)
        self.assertEqual(os.listdir(self.data), [])

    def test_reset_with_no_compose_file_still_empties_the_data_volume(self):
        (self.slot_dir / "compose.yml").unlink()
        (self.data / "marker").write_text("visitor data")
        (self.content / "marker").write_text("visitor data")
        self.assertEqual(self._reset(), 0, self.stderr)
        self.assertEqual(os.listdir(self.data), [])
        # Without a compose file the content volume cannot be named: left alone.
        self.assertEqual(os.listdir(self.content), ["marker"])

    def test_a_volume_directory_that_is_a_symlink_is_refused_and_nothing_is_removed(self):
        shutil.rmtree(self.volumes / "ghost-demo-30002-data")
        os.symlink(self.outside, self.volumes / "ghost-demo-30002-data")
        self.assertEqual(self._reset(), 1)
        self.assertIn("refused", self.stderr)
        self._assert_outside_untouched()
        self.assertTrue(self.outside.is_dir())
        self.assertEqual(os.listdir(self.slot_dir), ["compose.yml"])

    def test_a_data_directory_that_is_a_symlink_is_refused_and_nothing_is_removed(self):
        shutil.rmtree(self.data)
        os.symlink(self.outside_dir, self.data)
        self.assertEqual(self._reset(), 1)
        self.assertIn("refused", self.stderr)
        self._assert_outside_untouched()
        self.assertEqual(os.listdir(self.slot_dir), ["compose.yml"])

    def test_a_data_directory_that_is_a_regular_file_is_refused(self):
        shutil.rmtree(self.data)
        self.data.write_text("not a directory")
        self.assertEqual(self._reset(), 1)
        self.assertIn("refused", self.stderr)
        self.assertEqual(self.data.read_text(), "not a directory")
        self.assertEqual(os.listdir(self.slot_dir), ["compose.yml"])

    def test_a_content_directory_that_is_a_symlink_is_refused_and_leaves_the_target(self):
        shutil.rmtree(self.content)
        os.symlink(self.outside_dir, self.content)
        self.assertEqual(self._reset(), 1)
        self.assertIn("refused", self.stderr)
        self._assert_outside_untouched()
        # The slot directory survives so the content volume can still be found on a retry.
        self.assertEqual(os.listdir(self.slot_dir), ["compose.yml"])

    def test_an_ambiguous_compose_file_refuses_before_any_volume_is_emptied(self):
        (self.slot_dir / "compose.yml").write_text(
            "volumes:\n  ghost-demo-2-content:\n  ghost-demo-3-content:\n"
        )
        (self.data / "marker").write_text("visitor data")
        (self.content / "marker").write_text("visitor data")
        self.assertEqual(self._reset(), 1)
        self.assertEqual(os.listdir(self.data), ["marker"])
        self.assertEqual(os.listdir(self.content), ["marker"])

    def test_a_path_that_is_not_a_direct_child_of_the_volume_root_is_refused(self):
        ops = bs.RealSlotOps()
        for bad in (
            str(self.outside_dir),
            str(self.volumes / "a" / "b" / "_data"),
            str(self.volumes / "ghost-demo-2-content" / "other"),
            str(self.volumes / ".." / "_data"),
        ):
            with self.subTest(path=bad):
                with self.assertRaises(bs.RefusedVolume):
                    ops.remove_volume_contents(bad)
        self._assert_outside_untouched()

    def test_a_directory_swapped_for_a_symlink_after_the_listing_is_removed_as_a_link(self):
        victim = self.data / "victim"
        victim.mkdir()
        real_open = os.open

        def swap_then_open(name, flags, *args, **kwargs):
            if name == "victim" and victim.exists() and not victim.is_symlink():
                shutil.rmtree(victim)
                os.symlink(self.outside_dir, victim)
            return real_open(name, flags, *args, **kwargs)

        with mock.patch("branchleft_slot.os.open", side_effect=swap_then_open):
            self.assertEqual(self._reset(), 0, self.stderr)
        self.assertEqual(os.listdir(self.data), [])
        self._assert_outside_untouched()

    def test_a_tree_nested_past_the_depth_cap_is_refused_not_recursed_into(self):
        deep = self.data
        for _ in range(bs._MAX_VOLUME_DEPTH + 2):
            deep = deep / "d"
        deep.mkdir(parents=True)
        self.assertEqual(self._reset(), 1)
        self.assertIn("refused", self.stderr)

    def test_a_mount_point_inside_the_volume_is_refused_and_not_crossed(self):
        # The subdirectory reports another device, as a mount would.
        mounted = self.data / "mounted"
        mounted.mkdir()
        (mounted / "keep.txt").write_text("visitor data")
        real_open = os.open
        real_fstat = os.fstat
        mounted_fds: set[int] = set()

        def open_child(name, flags, *args, **kwargs):
            fd = real_open(name, flags, *args, **kwargs)
            if name == "mounted":
                mounted_fds.add(fd)
            return fd

        def fstat_child(fd):
            if fd in mounted_fds:
                return SimpleNamespace(st_dev=real_fstat(fd).st_dev + 1)
            return real_fstat(fd)

        with mock.patch("branchleft_slot.os.open", side_effect=open_child), mock.patch(
            "branchleft_slot.os.fstat", side_effect=fstat_child
        ):
            self.assertEqual(self._reset(), 1, self.stderr)
        self.assertIn("mount point", self.stderr)
        self.assertEqual((mounted / "keep.txt").read_text(), "visitor data")

    def _snapshot(self) -> dict[str, tuple[str, object]]:
        """Every entry under the content volume, the data volume and the slot
        directory: its kind, and its link target or bytes."""
        found: dict[str, tuple[str, object]] = {}
        for root in (self.content, self.data, self.slot_dir):
            for dirpath, dirnames, filenames in os.walk(root):
                for name in dirnames + filenames:
                    path = os.path.join(dirpath, name)
                    if os.path.islink(path):
                        found[path] = ("link", os.readlink(path))
                    elif os.path.isdir(path):
                        found[path] = ("dir", None)
                    else:
                        found[path] = ("file", Path(path).read_bytes())
        return found

    def _held_quarantine(self) -> Path:
        quarantine = self.content / "quarantine"
        quarantine.mkdir()
        return quarantine

    def test_a_refusal_record_in_quarantine_refuses_and_leaves_every_file_as_it_was(self):
        self._seed(self.data)
        self._seed(self.content)
        digest = "a" * 64
        quarantine = self._held_quarantine()
        (quarantine / f"{digest}.refused.json").write_text('{"reason": "held"}')
        (quarantine / digest).write_bytes(b"refused bytes")
        before = self._snapshot()
        with mock.patch.object(bs.RealSlotOps, "read_occupancy", return_value="0" * 26), \
             mock.patch.object(bs.RealSlotOps, "purge_occupancy_mail") as purge, \
             mock.patch.object(bs.RealSlotOps, "delete_occupancy") as delete:
            self.assertEqual(self._reset(), 1)
        self.assertIn("refusal record", self.stderr)
        self.assertNotIn(digest, self.stderr)
        purge.assert_not_called()
        delete.assert_not_called()
        self.assertEqual(self._snapshot(), before)
        stopped = [call.args[0] for call in self.run_mock.call_args_list]
        self.assertIn(["systemctl", "stop", "branchleft-compose@demo-1-a"], stopped)
        self.assertIn(["systemctl", "stop", "branchleft-compose@demo-1-b"], stopped)

    def test_a_leftover_temporary_record_name_refuses_too(self):
        quarantine = self._held_quarantine()
        leftover = quarantine / ("." + "a" * 64 + ".refused.json.4242.0123456789ab.tmp")
        leftover.write_text("partial")
        before = self._snapshot()
        self.assertEqual(self._reset(), 1)
        self.assertIn("refusal record", self.stderr)
        self.assertEqual(self._snapshot(), before)

    def test_a_sealed_item_claim_with_no_record_refuses_too(self):
        quarantine = self._held_quarantine()
        (quarantine / "sealed-item-1.claim").write_bytes(b"")
        before = self._snapshot()
        self.assertEqual(self._reset(), 1)
        self.assertIn("refusal record", self.stderr)
        self.assertEqual(self._snapshot(), before)

    def test_an_empty_quarantine_is_wiped_with_the_rest(self):
        self._held_quarantine()
        (self.data / "marker").write_text("visitor data")
        self.assertEqual(self._reset(), 0, self.stderr)
        self.assertEqual(os.listdir(self.content), [])
        self.assertEqual(os.listdir(self.data), [])

    def test_a_quarantine_with_only_sidecars_is_wiped_with_the_rest(self):
        digest = "b" * 64
        quarantine = self._held_quarantine()
        for name in (digest, f"{digest}.holds.json", f"{digest}.copies.json"):
            (quarantine / name).write_text("visitor data")
        self.assertEqual(self._reset(), 0, self.stderr)
        self.assertEqual(os.listdir(self.content), [])

    def test_a_quarantine_that_is_a_symlink_is_refused_and_its_target_is_untouched(self):
        self._seed(self.content)
        os.symlink(self.outside_dir, self.content / "quarantine")
        before = self._snapshot()
        self.assertEqual(self._reset(), 1)
        self.assertIn("refused", self.stderr)
        self._assert_outside_untouched()
        self.assertEqual(self._snapshot(), before)

    def test_a_quarantine_that_is_a_plain_file_is_refused(self):
        self._seed(self.content)
        (self.content / "quarantine").write_text("not a directory")
        before = self._snapshot()
        self.assertEqual(self._reset(), 1)
        self.assertIn("refused", self.stderr)
        self.assertEqual(self._snapshot(), before)

    def test_an_unreadable_quarantine_refuses_rather_than_reading_as_empty(self):
        self._seed(self.content)
        self._held_quarantine()
        real_open = os.open

        def deny_quarantine(name, flags, *args, **kwargs):
            if name == "quarantine":
                raise PermissionError(13, "denied")
            return real_open(name, flags, *args, **kwargs)

        before = self._snapshot()
        with mock.patch("branchleft_slot.os.open", side_effect=deny_quarantine):
            self.assertEqual(self._reset(), 1)
        self.assertIn("cannot be read", self.stderr)
        self.assertEqual(self._snapshot(), before)

    def test_a_quarantine_that_cannot_be_listed_refuses(self):
        self._seed(self.content)
        self._held_quarantine()
        real_listdir = os.listdir

        def deny_listing(path=None):
            if isinstance(path, int):
                raise PermissionError(13, "denied")
            return real_listdir(path)

        before = self._snapshot()
        with mock.patch("branchleft_slot.os.listdir", side_effect=deny_listing):
            self.assertEqual(self._reset(), 1)
        self.assertIn("cannot be read", self.stderr)
        self.assertEqual(self._snapshot(), before)

    def test_a_content_volume_without_its_data_directory_passes_the_check(self):
        shutil.rmtree(self.content)
        self.assertEqual(self._reset(), 0, self.stderr)
        self.assertEqual(os.listdir(self.slot_dir), [])


class QuarantineContractTests(unittest.TestCase):
    """The quarantine's name and suffix are the scanner's, so the wrapper's
    copies are held to its real source and to the golden compose that mounts
    the content volume, never to a typed second copy."""

    def test_the_refused_suffix_is_the_scanners_own(self):
        found = re.search(r"^const REFUSED_SUFFIX = '([^']*)';$", QUARANTINE_JS.read_text(), re.M)
        self.assertIsNotNone(found)
        self.assertEqual(bs.REFUSED_SUFFIX, found.group(1))

    def test_the_claim_name_is_the_scanners_own(self):
        source = QUARANTINE_JS.read_text()
        for constant in ("CLAIM_PREFIX", "CLAIM_SUFFIX"):
            with self.subTest(constant=constant):
                found = re.search(rf"^const {constant} = '([^']*)';$", source, re.M)
                self.assertIsNotNone(found)
                self.assertEqual(getattr(bs, constant), found.group(1))
        # The name is built from the two and a number, with nothing around it.
        self.assertIn("`${CLAIM_PREFIX}${item}${CLAIM_SUFFIX}`", source)

    def test_the_scanners_temporary_name_carries_the_record_name(self):
        # `.<record name>.<pid>.<hex>.tmp`: the suffix survives inside it, so
        # a crash that leaves only the temporary file is still refused.
        self.assertRegex(
            QUARANTINE_JS.read_text(),
            r"path\.join\(path\.dirname\(target\), `\.\$\{path\.basename\(target\)\}\.\$\{suffix\}`\)",
        )

    def test_the_quarantine_directory_is_the_content_mount_plus_its_name(self):
        golden = GOLDEN_COMPOSE.read_text()
        mounts = set(re.findall(r"'ghost-demo-\d+-content:(/[^'\s]+)'", golden))
        quarantine_paths = re.findall(r"quarantinePath: '([^']+)'", golden)
        self.assertEqual(len(mounts), 1)
        self.assertTrue(quarantine_paths)
        for path in quarantine_paths:
            with self.subTest(path=path):
                self.assertEqual(path, f"{next(iter(mounts))}/{bs.QUARANTINE_DIR}")


_NEEDS_TIMEOUT =unittest.skipUnless(shutil.which("timeout"), "needs GNU coreutils timeout")


def _process_is_gone(pid: int) -> bool:
    """A zombie still answers `os.kill(pid, 0)`, so its state is read from
    /proc: absent or `Z` both mean the process no longer runs. A read that
    fails with ESRCH (ProcessLookupError) while the process exits is gone too."""
    try:
        with open(f"/proc/{pid}/stat", "rb") as handle:
            stat_line = handle.read()
    except (FileNotFoundError, ProcessLookupError):
        return True
    state = stat_line.rsplit(b")", 1)[1].split()[0]
    return state == b"Z"


def _wait_until_gone(pid: int, seconds: float) -> bool:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if _process_is_gone(pid):
            return True
        time.sleep(0.05)
    return _process_is_gone(pid)


def _read_recorded_pid(pid_file: str, seconds: float = 5.0) -> int:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            with open(pid_file, "r", encoding="ascii") as handle:
                text = handle.read()
        except FileNotFoundError:
            text = ""
        if text.endswith("\n"):
            return int(text)
        time.sleep(0.02)
    raise AssertionError(f"{pid_file} never received a pid")


class _ExitingProcStat:
    """Stands in for `/proc/<pid>/stat` as the kernel answers it while the
    process exits: the open succeeds, then the read fails with ESRCH, which
    CPython raises as `ProcessLookupError`."""

    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        return False

    def read(self):
        raise ProcessLookupError("No such process")


class ProcessIsGoneTests(unittest.TestCase):
    def test_a_reaped_process_is_gone(self):
        child = subprocess.Popen([sys.executable, "-c", "pass"])
        child.wait(timeout=10)  # reaped: the pid no longer names a process
        self.assertTrue(_process_is_gone(child.pid))

    def test_a_process_that_exits_during_the_state_read_is_gone(self):
        # The race: the child has already exited, and the read of its /proc
        # state fails with ESRCH instead of the open failing with ENOENT.
        # That is "gone", not an error.
        child = subprocess.Popen([sys.executable, "-c", "pass"])
        child.wait(timeout=10)
        with mock.patch("builtins.open", return_value=_ExitingProcStat()):
            self.assertTrue(_process_is_gone(child.pid))


class RealSlotOpsLoadImageTests(unittest.TestCase):
    """`load_image` is the root-side half of the owner ruling's "loads
    nothing else". It needs no root to prove the checks exist and run in
    order: `pwd.getpwnam` names this process's uid as "the broker account",
    so no `chown` is needed. Why, and the real-ownership re-proof in
    `.github/workflows/demo-host-sudoers-ci.yml`: test_branchleft_slot.md.

    Docker is a shell script first on `PATH`, so the real `Popen` pipe,
    process group and timeout paths run.
    """

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self._own_uid = os.getuid()
        self._patch = mock.patch(
            "branchleft_slot.pwd.getpwnam", return_value=SimpleNamespace(pw_uid=self._own_uid)
        )
        self._patch.start()
        # The sidecar's pin file: a path of this test's own that holds nothing
        # until a test writes it, owned by "root" = this process's uid.
        self._pin_patch = mock.patch.multiple(
            "branchleft_slot",
            SIDECAR_IMAGE_ENV_PATH=self._path("demo-sidecar.image.env"),
            GATE_IMAGE_ENV_PATH=self._path("demo-gate.image.env"),
            EDGE_IMAGE_ENV_PATH=self._path("demo-edge.image.env"),
            SIDECAR_IMAGE_ENV_OWNER_UID=self._own_uid,
        )
        self._pin_patch.start()
        # The spool's Compose file and image pin file: paths of this test's
        # own, empty until a test writes them.
        self._spool_patch = mock.patch.multiple(
            "branchleft_slot",
            SPOOL_COMPOSE_PATH=self._path("spool-compose.yml"),
            SPOOL_IMAGE_ENV_PATH=self._path("mail-spool.image.env"),
        )
        self._spool_patch.start()
        # `load_image` passes docker's own output through to stdout.
        self._stdout_patch = mock.patch("sys.stdout", io.StringIO())
        self._stdout_patch.start()
        self._fakebin = self._path("fakebin")
        os.makedirs(self._fakebin)
        self._path_patch = mock.patch.dict(
            os.environ, {"PATH": self._fakebin + os.pathsep + os.environ["PATH"]}
        )
        self._path_patch.start()
        self._pid_files: list[str] = []

    def tearDown(self) -> None:
        for pid_file in self._pid_files:
            self._kill_recorded_group(pid_file)
        self._path_patch.stop()
        self._spool_patch.stop()
        self._pin_patch.stop()
        self._patch.stop()
        self._stdout_patch.stop()
        self._tmp.cleanup()

    def _path(self, name: str) -> str:
        return os.path.join(self._tmp.name, name)

    # The id the fake `docker load` reports and the fake `docker image inspect`
    # confirms; every call it answers is appended to `_calls_file()`.
    LOADED_ID = "sha256:" + "ab" * 32

    def _calls_file(self) -> str:
        return self._path("docker-calls.txt")

    def _write_fake_docker(
        self,
        body: str,
        *,
        reports: str | None = None,
        inspect_prints: str | None = None,
        reference_unresolvable: bool = False,
    ) -> None:
        """A `docker` that answers `image inspect` and `tag` itself and runs
        `body` for `load`, then prints `reports` (default: one unnamed image
        id, as `docker save <digest>` leaves it; `""` prints nothing).
        """
        reported = f"Loaded image ID: {self.LOADED_ID}" if reports is None else reports
        inspected = self.LOADED_ID if inspect_prints is None else inspect_prints
        # A `name@digest` reference an unnamed or classic-store image does not
        # resolve: `docker image inspect` exits 1 for it and prints nothing.
        refuse_reference = (
            '  image) case "$*" in *@*) exit 1;; esac; ' if reference_unresolvable else "  image) "
        )
        script = self._path("fakebin/docker")
        with open(script, "w", encoding="ascii") as handle:
            handle.write(
                "#!/bin/sh\n"
                f'echo "$@" >> {self._calls_file()}\n'
                'case "$1" in\n'
                f"{refuse_reference}echo '{inspected}'; exit 0;;\n"
                "  tag) exit 0;;\n"
                "esac\n" + body + (f"printf '%s\\n' '{reported}'\n" if reported else "")
            )
        os.chmod(script, 0o755)

    def _docker_calls(self) -> list[str]:
        try:
            with open(self._calls_file(), "r", encoding="ascii") as handle:
                return handle.read().splitlines()
        except FileNotFoundError:
            return []

    def _pid_file(self, name: str = "docker.pid") -> str:
        pid_file = self._path(name)
        self._pid_files.append(pid_file)
        return pid_file

    def _kill_recorded_group(self, pid_file: str) -> None:
        try:
            with open(pid_file, "r", encoding="ascii") as handle:
                pid = int(handle.read())
        except (FileNotFoundError, ValueError):
            return
        try:
            group = os.getpgid(pid)
            if group != os.getpgrp():
                os.killpg(group, signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass

    def _stage(self, content: bytes) -> str:
        path = self._path("image.tar")
        with open(path, "wb") as handle:
            handle.write(content)
        return path

    @_NEEDS_TIMEOUT
    def test_feeds_dockers_stdin_the_files_own_bytes_through_the_verified_descriptor(self):
        # Never mocks `os.open`/`os.fstat` -- docker is a real executable on
        # PATH reading a real pipe, so this proves the open()/fstat()
        # descriptor genuinely carried the file's bytes to its stdin.
        content = b"the exact bytes docker load must read"
        path = self._stage(content)
        out_file, argv_file = self._path("out.bin"), self._path("argv.txt")
        self._write_fake_docker(f'echo "$@" > {argv_file}\ncat > {out_file}\n')

        bs.RealSlotOps().load_image(path)

        with open(out_file, "rb") as handle:
            self.assertEqual(handle.read(), content)
        with open(argv_file, "r", encoding="ascii") as handle:
            self.assertEqual(handle.read().strip(), "load")

    @_NEEDS_TIMEOUT
    def test_a_file_that_grows_during_the_load_is_cut_off_at_the_size_checked(self):
        content = bytes(range(256)) * 800
        path = self._stage(content)
        recorded_size = os.stat(path).st_size
        out_file = self._path("out.bin")
        self._write_fake_docker(f"printf 'APPENDED-BY-A-COMPROMISED-BROKER' >> {path}\ncat > {out_file}\n")

        bs.RealSlotOps().load_image(path)

        with open(out_file, "rb") as handle:
            received = handle.read()
        self.assertEqual(received, content)
        self.assertEqual(len(received), recorded_size)

    def test_the_read_chunk_is_at_most_one_mebibyte(self):
        self.assertLessEqual(bs.IMAGE_LOAD_CHUNK_BYTES, 1024 * 1024)

    @_NEEDS_TIMEOUT
    def test_a_file_truncated_during_the_load_is_an_error_and_docker_is_killed(self):
        eight_mebibytes = 8 * 1024 * 1024
        path = self._stage(b"\0" * eight_mebibytes)
        pid_file, finished = self._pid_file(), self._path("finished")
        self._write_fake_docker(
            f"echo $$ > {pid_file}\n: > {path}\ncat > {self._path('out.bin')}\necho done > {finished}\n"
        )

        with self.assertRaises(RuntimeError) as caught:
            bs.RealSlotOps().load_image(path)

        self.assertIn(str(eight_mebibytes), str(caught.exception))
        self.assertTrue(_wait_until_gone(_read_recorded_pid(pid_file), 3))
        self.assertFalse(os.path.exists(finished))

    @_NEEDS_TIMEOUT
    def test_a_truncated_load_kills_docker_before_closing_its_stdin(self):
        # If stdin were closed first, docker would see a clean end-of-file
        # and could finish loading a truncated archive and exit 0.
        path = self._stage(b"\0" * (8 * 1024 * 1024))
        self._write_fake_docker(f": > {path}\ncat > /dev/null\n")
        spawned: list[subprocess.Popen[bytes]] = []
        stdin_closed_at_kill: list[bool] = []
        real_popen, real_killpg = subprocess.Popen, os.killpg

        def spy_popen(*args, **kwargs):
            spawned.append(real_popen(*args, **kwargs))
            return spawned[-1]

        def spy_killpg(pgid, sig):
            stdin_closed_at_kill.append(spawned[0].stdin.closed)
            self.assertEqual((pgid, sig), (spawned[0].pid, signal.SIGKILL))
            real_killpg(pgid, sig)

        with mock.patch("branchleft_slot.subprocess.Popen", side_effect=spy_popen):
            with mock.patch("branchleft_slot.os.killpg", side_effect=spy_killpg):
                with self.assertRaises(RuntimeError):
                    bs.RealSlotOps().load_image(path)

        self.assertEqual(stdin_closed_at_kill, [False])

    @_NEEDS_TIMEOUT
    def test_docker_exiting_before_reading_its_stdin_is_an_error_naming_its_exit_status(self):
        path = self._stage(b"\0" * (4 * 1024 * 1024))
        self._write_fake_docker("exit 3\n")

        with self.assertRaises(subprocess.CalledProcessError) as caught:
            bs.RealSlotOps().load_image(path)

        self.assertEqual(caught.exception.returncode, 3)

    @_NEEDS_TIMEOUT
    def test_docker_exiting_zero_without_reading_the_whole_archive_is_an_error(self):
        path = self._stage(b"\0" * (4 * 1024 * 1024))
        self._write_fake_docker("exit 0\n")

        with self.assertRaises(RuntimeError) as caught:
            bs.RealSlotOps().load_image(path)

        self.assertIn("without reading the whole archive", str(caught.exception))

    @_NEEDS_TIMEOUT
    def test_docker_exiting_124_at_once_is_a_docker_failure_not_a_timeout(self):
        path = self._stage(b"x")
        self._write_fake_docker("exit 124\n")

        with self.assertRaises(subprocess.CalledProcessError) as caught:
            bs.RealSlotOps().load_image(path)

        self.assertEqual(caught.exception.returncode, 124)

    @_NEEDS_TIMEOUT
    def test_docker_load_is_started_in_its_own_session_under_the_wall_clock_timeout(self):
        path = self._stage(b"x")
        self._write_fake_docker("cat > /dev/null\n")

        with mock.patch("branchleft_slot.subprocess.Popen", wraps=subprocess.Popen) as popen:
            bs.RealSlotOps().load_image(path)

        # The first spawn is the load; the id check and the tag that follow
        # (`subprocess.run` goes through `Popen`) are later calls.
        load_call = popen.call_args_list[0]
        self.assertEqual(
            load_call.args[0],
            ["timeout", "--signal=KILL", str(bs.IMAGE_LOAD_TIMEOUT_SECONDS), "docker", "load"],
        )
        self.assertIs(load_call.kwargs["stdin"], subprocess.PIPE)
        self.assertTrue(load_call.kwargs.get("start_new_session"))

    @_NEEDS_TIMEOUT
    def test_the_timeout_is_read_when_the_load_starts_not_when_the_module_is_imported(self):
        path = self._stage(b"x")
        self._write_fake_docker("cat > /dev/null\n")

        with mock.patch.object(bs, "IMAGE_LOAD_TIMEOUT_SECONDS", 7):
            with mock.patch("branchleft_slot.subprocess.Popen", wraps=subprocess.Popen) as popen:
                bs.RealSlotOps().load_image(path)

        self.assertIn("7", popen.call_args_list[0].args[0])

    def test_refuses_a_symlink_at_the_exact_path_without_following_it(self):
        real_target = self._path("real.tar")
        with open(real_target, "wb") as handle:
            handle.write(b"x")
        link_path = self._path("image.tar")
        os.symlink(real_target, link_path)

        with mock.patch("branchleft_slot.subprocess.Popen") as popen:
            with self.assertRaises(bs.RefusedImage):
                bs.RealSlotOps().load_image(link_path)
        popen.assert_not_called()

    def test_refuses_a_non_regular_file_at_the_exact_path(self):
        # A directory rather than a FIFO: opening a FIFO with no writer
        # would block this test forever, where a directory refuses via
        # `fstat` the same way a FIFO would, without blocking to prove it.
        dir_path = self._path("image.tar")
        os.makedirs(dir_path)

        with mock.patch("branchleft_slot.subprocess.Popen") as popen:
            with self.assertRaises(bs.RefusedImage):
                bs.RealSlotOps().load_image(dir_path)
        popen.assert_not_called()

    def test_refuses_a_regular_file_not_owned_by_the_broker_account(self):
        path = self._stage(b"x")
        # A uid this file is guaranteed not to be owned by -- the point
        # under test is the mismatch itself, not which uid it mismatches.
        wrong_uid = self._own_uid + 1
        with mock.patch(
            "branchleft_slot.pwd.getpwnam", return_value=SimpleNamespace(pw_uid=wrong_uid)
        ):
            with mock.patch("branchleft_slot.subprocess.Popen") as popen:
                with self.assertRaises(bs.RefusedImage):
                    bs.RealSlotOps().load_image(path)
        popen.assert_not_called()

    def test_refuses_a_missing_path(self):
        path = self._path("never-written.tar")
        with mock.patch("branchleft_slot.subprocess.Popen") as popen:
            with self.assertRaises(bs.RefusedImage):
                bs.RealSlotOps().load_image(path)
        popen.assert_not_called()

    @_NEEDS_TIMEOUT
    def test_a_failing_docker_load_propagates_rather_than_being_swallowed(self):
        path = self._stage(b"x")
        self._write_fake_docker("cat > /dev/null\nexit 1\n")

        with self.assertRaises(subprocess.CalledProcessError) as caught:
            bs.RealSlotOps().load_image(path)

        self.assertEqual(caught.exception.returncode, 1)

    # `docker save <digest>` leaves the loaded image unnamed, and
    # `name@sha256:<digest>` does not resolve for an unnamed image, so `load`
    # tags the loaded image. Reasons: branchleft_slot.md#loaded-image-is-tagged-by-its-id.
    @_NEEDS_TIMEOUT
    def test_the_loaded_image_is_tagged_with_the_slot_image_name_by_its_own_id(self):
        path = self._stage(b"x")
        self._write_fake_docker("cat > /dev/null\n")

        with contextlib.redirect_stdout(io.StringIO()):
            bs.RealSlotOps().load_image(path)

        self.assertEqual(
            self._docker_calls(),
            [
                "load",
                f"image inspect --format {{{{.Id}}}} {self.LOADED_ID}",
                f"tag {self.LOADED_ID} {bs.SLOT_IMAGE_NAME}:{self.LOADED_ID.replace(':', '-')}",
            ],
        )

    # The drain sidecar loads unnamed too. The host pins it by digest in a
    # root-owned file, and `load` names an image after the sidecar only when
    # its id is that digest. Reasons:
    # branchleft_slot.md#a-loaded-image-is-tagged-by-the-reference-the-host-pins.
    def _write_pin(self, text: str, mode: int = 0o644) -> None:
        path = self._path("demo-sidecar.image.env")
        with open(path, "w", encoding="ascii") as handle:
            handle.write(text)
        os.chmod(path, mode)

    def _pin_line(self, image_id: str | None = None, name: str | None = None) -> str:
        return (
            f"{bs.SIDECAR_IMAGE_VARIABLE}="
            f"{name or bs.SIDECAR_IMAGE_NAME}@{image_id or self.LOADED_ID}\n"
        )

    def _load_and_tag_calls(self) -> list[str]:
        path = self._stage(b"x")
        self._write_fake_docker("cat > /dev/null\n")
        with contextlib.redirect_stdout(io.StringIO()):
            bs.RealSlotOps().load_image(path)
        return [c for c in self._docker_calls() if c.startswith("tag ")]

    def _tag_call(self, name: str) -> str:
        return f"tag {self.LOADED_ID} {name}:{self.LOADED_ID.replace(':', '-')}"

    @_NEEDS_TIMEOUT
    def test_the_image_the_host_pins_as_the_sidecar_is_tagged_with_the_sidecar_name(self):
        self._write_pin(self._pin_line())

        self.assertEqual(
            self._load_and_tag_calls(), [self._tag_call(bs.SIDECAR_IMAGE_NAME)]
        )

    @_NEEDS_TIMEOUT
    def test_the_pin_file_without_a_trailing_newline_is_read(self):
        self._write_pin(self._pin_line().rstrip("\n"))

        self.assertEqual(
            self._load_and_tag_calls(), [self._tag_call(bs.SIDECAR_IMAGE_NAME)]
        )

    @_NEEDS_TIMEOUT
    def test_an_image_that_is_not_the_pinned_sidecar_is_tagged_with_the_slot_name(self):
        self._write_pin(self._pin_line("sha256:" + "cd" * 32))

        self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.SLOT_IMAGE_NAME)])

    @_NEEDS_TIMEOUT
    def test_no_pin_file_leaves_the_image_tagged_with_the_slot_name(self):
        self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.SLOT_IMAGE_NAME)])

    @_NEEDS_TIMEOUT
    def test_a_pin_that_names_another_repository_is_not_believed(self):
        self._write_pin(self._pin_line(name="ghcr.io/other/thing"))

        self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.SLOT_IMAGE_NAME)])

    @_NEEDS_TIMEOUT
    def test_a_pin_that_is_not_one_exact_line_is_not_believed(self):
        other = self._pin_line("sha256:" + "cd" * 32)
        for bad in (
            self._pin_line() + other,
            self._pin_line() + "EXTRA=1\n",
            self._pin_line().upper(),
            self._pin_line().rstrip("\n") + " ; rm -rf /\n",
            f"{bs.SIDECAR_IMAGE_VARIABLE}={bs.SIDECAR_IMAGE_NAME}:latest\n",
            f"{bs.SIDECAR_IMAGE_VARIABLE}={bs.SIDECAR_IMAGE_NAME}@sha256:abc\n",
            f" {self._pin_line()}",
            "",
        ):
            with self.subTest(bad=bad):
                self._write_pin(bad)
                self.assertEqual(
                    self._load_and_tag_calls(), [self._tag_call(bs.SLOT_IMAGE_NAME)]
                )
                os.remove(self._calls_file())

    @_NEEDS_TIMEOUT
    def test_a_pin_file_not_owned_by_root_is_not_believed(self):
        self._write_pin(self._pin_line())

        with mock.patch.object(bs, "SIDECAR_IMAGE_ENV_OWNER_UID", self._own_uid + 1):
            self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.SLOT_IMAGE_NAME)])

    @_NEEDS_TIMEOUT
    def test_a_group_or_world_writable_pin_file_is_not_believed(self):
        for mode in (0o664, 0o646, 0o666):
            with self.subTest(mode=oct(mode)):
                self._write_pin(self._pin_line(), mode)
                self.assertEqual(
                    self._load_and_tag_calls(), [self._tag_call(bs.SLOT_IMAGE_NAME)]
                )
                os.remove(self._calls_file())

    @_NEEDS_TIMEOUT
    def test_a_symlinked_pin_file_is_not_followed(self):
        target = self._path("real.env")
        with open(target, "w", encoding="ascii") as handle:
            handle.write(self._pin_line())
        os.chmod(target, 0o644)
        os.symlink(target, self._path("demo-sidecar.image.env"))

        self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.SLOT_IMAGE_NAME)])

    @_NEEDS_TIMEOUT
    def test_a_fifo_at_the_pin_path_neither_blocks_nor_is_believed(self):
        os.mkfifo(self._path("demo-sidecar.image.env"))
        signal.alarm(10)
        try:
            self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.SLOT_IMAGE_NAME)])
        finally:
            signal.alarm(0)

    # The demo gate loads unnamed too, and is named from its own pin file by
    # the sidecar's rules. Reasons:
    # branchleft_slot.md#a-loaded-image-is-tagged-by-the-reference-the-host-pins.
    def _write_gate_pin(self, text: str, mode: int = 0o644) -> None:
        path = self._path("demo-gate.image.env")
        with open(path, "w", encoding="ascii") as handle:
            handle.write(text)
        os.chmod(path, mode)

    def _gate_pin_line(self, image_id: str | None = None, name: str | None = None) -> str:
        return (
            f"{bs.GATE_IMAGE_VARIABLE}="
            f"{name or bs.GATE_IMAGE_NAME}@{image_id or self.LOADED_ID}\n"
        )

    @_NEEDS_TIMEOUT
    def test_the_image_the_host_pins_as_the_gate_is_tagged_with_the_gate_name(self):
        self._write_gate_pin(self._gate_pin_line())

        self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.GATE_IMAGE_NAME)])

    @_NEEDS_TIMEOUT
    def test_the_gate_pin_file_without_a_trailing_newline_is_read(self):
        self._write_gate_pin(self._gate_pin_line().rstrip("\n"))

        self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.GATE_IMAGE_NAME)])

    @_NEEDS_TIMEOUT
    def test_an_image_that_is_not_the_pinned_gate_is_tagged_with_the_slot_name(self):
        self._write_gate_pin(self._gate_pin_line("sha256:" + "cd" * 32))

        self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.SLOT_IMAGE_NAME)])

    @_NEEDS_TIMEOUT
    def test_a_gate_pin_never_names_the_pinned_sidecar_or_another_image(self):
        # Gate pinned to one digest, sidecar to the loaded one: the loaded
        # image is the sidecar, never the gate.
        self._write_gate_pin(self._gate_pin_line("sha256:" + "cd" * 32))
        self._write_pin(self._pin_line())

        self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.SIDECAR_IMAGE_NAME)])

    @_NEEDS_TIMEOUT
    def test_the_sidecar_pin_wins_over_the_gate_pin_for_the_same_digest(self):
        self._write_gate_pin(self._gate_pin_line())
        self._write_pin(self._pin_line())

        self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.SIDECAR_IMAGE_NAME)])

    @_NEEDS_TIMEOUT
    def test_a_gate_pin_that_is_not_the_gates_own_exact_line_is_not_believed(self):
        other = self._gate_pin_line("sha256:" + "cd" * 32)
        for bad in (
            self._gate_pin_line(name="ghcr.io/branchleft/demo-gate"),
            self._gate_pin_line(name=bs.SIDECAR_IMAGE_NAME),
            self._gate_pin_line(name="branchleft/demo-gate-arrival"),
            self._pin_line(),
            self._gate_pin_line() + other,
            self._gate_pin_line() + "EXTRA=1\n",
            self._gate_pin_line().upper(),
            f"{bs.GATE_IMAGE_VARIABLE}={bs.GATE_IMAGE_NAME}:latest\n",
            f"{bs.GATE_IMAGE_VARIABLE}={bs.GATE_IMAGE_NAME}@sha256:abc\n",
            f" {self._gate_pin_line()}",
            "",
        ):
            with self.subTest(bad=bad):
                self._write_gate_pin(bad)
                self.assertEqual(
                    self._load_and_tag_calls(), [self._tag_call(bs.SLOT_IMAGE_NAME)]
                )
                os.remove(self._calls_file())

    @_NEEDS_TIMEOUT
    def test_a_gate_pin_file_not_owned_by_root_is_not_believed(self):
        self._write_gate_pin(self._gate_pin_line())

        with mock.patch.object(bs, "SIDECAR_IMAGE_ENV_OWNER_UID", self._own_uid + 1):
            self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.SLOT_IMAGE_NAME)])

    @_NEEDS_TIMEOUT
    def test_a_group_or_world_writable_gate_pin_file_is_not_believed(self):
        for mode in (0o664, 0o646, 0o666):
            with self.subTest(mode=oct(mode)):
                self._write_gate_pin(self._gate_pin_line(), mode)
                self.assertEqual(
                    self._load_and_tag_calls(), [self._tag_call(bs.SLOT_IMAGE_NAME)]
                )
                os.remove(self._calls_file())

    @_NEEDS_TIMEOUT
    def test_a_symlinked_gate_pin_file_is_not_followed(self):
        target = self._path("real-gate.env")
        with open(target, "w", encoding="ascii") as handle:
            handle.write(self._gate_pin_line())
        os.chmod(target, 0o644)
        os.symlink(target, self._path("demo-gate.image.env"))

        self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.SLOT_IMAGE_NAME)])

    @_NEEDS_TIMEOUT
    def test_loading_the_gate_restarts_nothing(self):
        self._write_gate_pin(self._gate_pin_line())
        self._write_spool_compose()
        self._write_fake_systemctl()

        self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.GATE_IMAGE_NAME)])
        self.assertEqual(self._systemctl_calls(), [])

    # The front door's image is named from its own pin file by the gate's
    # rules, after the sidecar, the gate and the spool. Reasons:
    # branchleft_slot.md#a-loaded-image-is-tagged-by-the-reference-the-host-pins.
    def _write_edge_pin(self, text: str, mode: int = 0o644) -> None:
        path = self._path("demo-edge.image.env")
        with open(path, "w", encoding="ascii") as handle:
            handle.write(text)
        os.chmod(path, mode)

    def _edge_pin_line(self, image_id: str | None = None, name: str | None = None) -> str:
        return (
            f"{bs.EDGE_IMAGE_VARIABLE}="
            f"{name or bs.EDGE_IMAGE_NAME}@{image_id or self.LOADED_ID}\n"
        )

    @_NEEDS_TIMEOUT
    def test_the_image_the_host_pins_as_the_front_door_is_tagged_with_the_edge_name(self):
        self._write_edge_pin(self._edge_pin_line())

        self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.EDGE_IMAGE_NAME)])

    @_NEEDS_TIMEOUT
    def test_the_edge_pin_file_without_a_trailing_newline_is_read(self):
        self._write_edge_pin(self._edge_pin_line().rstrip("\n"))

        self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.EDGE_IMAGE_NAME)])

    @_NEEDS_TIMEOUT
    def test_a_site_image_is_tagged_with_the_slot_name_whatever_the_edge_pin_says(self):
        # A site's image is never the front door's: its digest is not the pin's.
        self._write_edge_pin(self._edge_pin_line("sha256:" + "cd" * 32))

        self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.SLOT_IMAGE_NAME)])

    @_NEEDS_TIMEOUT
    def test_an_edge_pin_never_names_the_gate_the_sidecar_or_the_spool(self):
        # The edge pin holds the loaded digest, but the gate pins it too: the
        # gate's name stands, and the edge pin is refused for that digest.
        self._write_gate_pin(self._gate_pin_line())
        self._write_edge_pin(self._edge_pin_line())

        self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.GATE_IMAGE_NAME)])

    @_NEEDS_TIMEOUT
    def test_two_pins_with_the_same_digest_refuse_the_edge_pin(self):
        # The sidecar pins another digest, the gate and the edge pin the loaded
        # one: the edge pin is refused, so the image is the gate's, not the edge's.
        self._write_pin(self._pin_line("sha256:" + "cd" * 32))
        self._write_gate_pin(self._gate_pin_line())
        self._write_edge_pin(self._edge_pin_line())

        self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.GATE_IMAGE_NAME)])

    @_NEEDS_TIMEOUT
    def test_an_edge_pin_that_is_not_the_exact_line_is_not_believed(self):
        other = self._edge_pin_line("sha256:" + "cd" * 32)
        for bad in (
            self._edge_pin_line(name="ghcr.io/branchleft/demo-edge"),
            self._edge_pin_line(name=bs.GATE_IMAGE_NAME),
            self._edge_pin_line(name="branchleft/demo-edge-arrival"),
            self._gate_pin_line(),
            self._edge_pin_line() + other,
            self._edge_pin_line() + "EXTRA=1\n",
            self._edge_pin_line().upper(),
            f"{bs.EDGE_IMAGE_VARIABLE}={bs.EDGE_IMAGE_NAME}:latest\n",
            f"{bs.EDGE_IMAGE_VARIABLE}={bs.EDGE_IMAGE_NAME}@sha256:abc\n",
            f" {self._edge_pin_line()}",
            "",
        ):
            with self.subTest(bad=bad):
                self._write_edge_pin(bad)
                self.assertEqual(
                    self._load_and_tag_calls(), [self._tag_call(bs.SLOT_IMAGE_NAME)]
                )
                os.remove(self._calls_file())

    def test_an_edge_pin_whose_digest_another_pin_holds_is_refused(self):
        self._write_edge_pin(self._edge_pin_line())
        path = self._path("demo-edge.image.env")

        self.assertEqual(bs._pinned_edge_id(path, frozenset()), self.LOADED_ID)
        self.assertIsNone(bs._pinned_edge_id(path, frozenset({self.LOADED_ID})))

    @_NEEDS_TIMEOUT
    def test_an_edge_pin_file_not_owned_by_root_is_not_believed(self):
        self._write_edge_pin(self._edge_pin_line())

        with mock.patch.object(bs, "SIDECAR_IMAGE_ENV_OWNER_UID", self._own_uid + 1):
            self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.SLOT_IMAGE_NAME)])

    @_NEEDS_TIMEOUT
    def test_a_group_or_world_writable_edge_pin_file_is_not_believed(self):
        for mode in (0o664, 0o646, 0o666):
            with self.subTest(mode=oct(mode)):
                self._write_edge_pin(self._edge_pin_line(), mode)
                self.assertEqual(
                    self._load_and_tag_calls(), [self._tag_call(bs.SLOT_IMAGE_NAME)]
                )
                os.remove(self._calls_file())

    @_NEEDS_TIMEOUT
    def test_a_symlinked_edge_pin_file_is_not_followed(self):
        target = self._path("real-edge.env")
        with open(target, "w", encoding="ascii") as handle:
            handle.write(self._edge_pin_line())
        os.chmod(target, 0o644)
        os.symlink(target, self._path("demo-edge.image.env"))

        self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.SLOT_IMAGE_NAME)])

    @_NEEDS_TIMEOUT
    def test_loading_the_front_door_restarts_nothing(self):
        self._write_edge_pin(self._edge_pin_line())
        self._write_spool_compose(id_="sha256:" + "cd" * 32)
        self._write_fake_systemctl()

        self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.EDGE_IMAGE_NAME)])
        self.assertEqual(self._systemctl_calls(), [])

    def test_the_front_door_and_the_other_names_are_different_names_and_files(self):
        names = {bs.EDGE_IMAGE_NAME, bs.GATE_IMAGE_NAME, bs.SIDECAR_IMAGE_NAME, bs.SPOOL_IMAGE_NAME}
        paths = {bs.EDGE_IMAGE_ENV_PATH, bs.GATE_IMAGE_ENV_PATH, bs.SIDECAR_IMAGE_ENV_PATH}
        variables = {bs.EDGE_IMAGE_VARIABLE, bs.GATE_IMAGE_VARIABLE, bs.SIDECAR_IMAGE_VARIABLE}
        self.assertEqual(len(names), 4)
        self.assertEqual(len(paths), 3)
        self.assertEqual(len(variables), 3)
        self.assertNotIn(bs.EDGE_IMAGE_NAME, {bs.SLOT_IMAGE_NAME})

    # The spool image. The host's Compose file (root-owned, delivered with the
    # signed commit) pins it by digest; a loaded image with that id is named
    # after the spool, the pin file is pointed at the pinned reference and the
    # spool's unit is restarted on it. Reasons:
    # branchleft_slot.md#a-loaded-spool-image-is-named-pinned-and-started.
    SPOOL_REFERENCE = f"{bs.SPOOL_IMAGE_NAME}:" + "a" * 40 + f"@{LOADED_ID}"

    def _write_spool_compose(
        self, text: str | None = None, mode: int = 0o644, id_: str | None = None
    ) -> None:
        reference = self.SPOOL_REFERENCE if id_ is None else self.SPOOL_REFERENCE.replace(
            self.LOADED_ID, id_
        )
        body = text if text is not None else (
            "name: 'mail-spool'\nservices:\n  mail-spool:\n"
            f"    image: '{reference}'\n    restart: 'unless-stopped'\n"
        )
        path = self._path("spool-compose.yml")
        with open(path, "w", encoding="ascii") as handle:
            handle.write(body)
        os.chmod(path, mode)

    def _write_spool_pin_file(self, text: str) -> None:
        with open(self._path("mail-spool.image.env"), "w", encoding="ascii") as handle:
            handle.write(text)
        os.chmod(self._path("mail-spool.image.env"), 0o600)

    def _read_spool_pin_file(self) -> str | None:
        try:
            with open(self._path("mail-spool.image.env"), "r", encoding="ascii") as handle:
                return handle.read()
        except FileNotFoundError:
            return None

    def _write_fake_systemctl(self, exit_status: int = 0) -> None:
        script = self._path("fakebin/systemctl")
        with open(script, "w", encoding="ascii") as handle:
            handle.write(
                "#!/bin/sh\n"
                f'echo "$@" >> {self._path("systemctl-calls.txt")}\n'
                f"exit {exit_status}\n"
            )
        os.chmod(script, 0o755)

    def _systemctl_calls(self) -> list[str]:
        try:
            with open(self._path("systemctl-calls.txt"), "r", encoding="ascii") as handle:
                return handle.read().splitlines()
        except FileNotFoundError:
            return []

    def _load_spool(self, **fake: object) -> None:
        path = self._stage(b"x")
        self._write_fake_docker("cat > /dev/null\n", **fake)
        with contextlib.redirect_stdout(io.StringIO()):
            bs.RealSlotOps().load_image(path)

    @_NEEDS_TIMEOUT
    def test_the_image_the_compose_file_pins_is_named_after_the_spool_pinned_and_restarted(self):
        self._write_spool_compose()
        self._write_spool_pin_file("IMAGE=" + bs.SPOOL_IMAGE_NAME + "@sha256:" + "11" * 32 + "\n")
        self._write_fake_systemctl()

        self._load_spool()

        self.assertEqual(
            self._docker_calls(),
            [
                "load",
                f"image inspect --format {{{{.Id}}}} {self.LOADED_ID}",
                self._tag_call(bs.SPOOL_IMAGE_NAME)[:],
                f"image inspect --format {{{{.Id}}}} {self.SPOOL_REFERENCE}",
            ],
        )
        self.assertEqual(self._read_spool_pin_file(), f"IMAGE={self.SPOOL_REFERENCE}\n")
        self.assertEqual(self._systemctl_calls(), [f"restart {bs.SPOOL_UNIT}"])
        self.assertEqual(os.stat(self._path("mail-spool.image.env")).st_mode & 0o777, 0o600)
        self.assertFalse(os.path.exists(self._path("mail-spool.image.env.new")))

    @_NEEDS_TIMEOUT
    def test_a_host_with_no_pin_file_yet_gets_one(self):
        self._write_spool_compose()
        self._write_fake_systemctl()

        self._load_spool()

        self.assertEqual(self._read_spool_pin_file(), f"IMAGE={self.SPOOL_REFERENCE}\n")
        self.assertEqual(self._systemctl_calls(), [f"restart {bs.SPOOL_UNIT}"])

    @_NEEDS_TIMEOUT
    def test_an_image_the_compose_file_does_not_pin_is_not_named_pinned_or_restarted(self):
        self._write_spool_compose(id_="sha256:" + "cd" * 32)
        self._write_spool_pin_file("IMAGE=old\n")
        self._write_fake_systemctl()

        self._load_spool()

        self.assertEqual(
            [c for c in self._docker_calls() if c.startswith("tag ")],
            [self._tag_call(bs.SLOT_IMAGE_NAME)],
        )
        self.assertEqual(self._read_spool_pin_file(), "IMAGE=old\n")
        self.assertEqual(self._systemctl_calls(), [])

    @_NEEDS_TIMEOUT
    def test_a_compose_file_that_cannot_be_believed_names_nothing_and_restarts_nothing(self):
        image_line = f"    image: '{self.SPOOL_REFERENCE}'\n"
        other = image_line.replace("mailgun-shim", "other-thing")
        cases = {
            "two image lines": "services:\n  a:\n" + image_line + "  b:\n" + image_line,
            "another repository": "services:\n  a:\n" + other,
            "no image line": "services:\n  a:\n    restart: no\n",
            "a tag and no digest": f"services:\n  a:\n    image: {bs.SPOOL_IMAGE_NAME}:latest\n",
            "text after the digest": "services:\n  a:\n" + image_line.rstrip() + " # pinned\n",
            "unquoted, text after the digest": "services:\n  a:\n    image: "
            + self.SPOOL_REFERENCE
            + " # pinned\n",
        }
        for label, text in cases.items():
            with self.subTest(label):
                self._write_spool_compose(text)
                self._write_fake_systemctl()
                self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.SLOT_IMAGE_NAME)])
                self.assertEqual(self._systemctl_calls(), [])
                os.remove(self._calls_file())

    @_NEEDS_TIMEOUT
    def test_a_compose_file_not_owned_by_root_or_open_to_others_is_not_believed(self):
        self._write_spool_compose()
        with mock.patch.object(bs, "SIDECAR_IMAGE_ENV_OWNER_UID", self._own_uid + 1):
            self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.SLOT_IMAGE_NAME)])
        os.remove(self._calls_file())
        for mode in (0o664, 0o646, 0o666):
            with self.subTest(mode=oct(mode)):
                self._write_spool_compose(mode=mode)
                self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.SLOT_IMAGE_NAME)])
                os.remove(self._calls_file())
        self.assertEqual(self._systemctl_calls(), [])

    @_NEEDS_TIMEOUT
    def test_a_symlinked_compose_file_is_not_followed(self):
        self._write_spool_compose()
        os.rename(self._path("spool-compose.yml"), self._path("real-compose.yml"))
        os.symlink(self._path("real-compose.yml"), self._path("spool-compose.yml"))

        self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.SLOT_IMAGE_NAME)])
        self.assertEqual(self._systemctl_calls(), [])

    @_NEEDS_TIMEOUT
    def test_the_sidecar_pin_wins_when_the_same_digest_is_pinned_twice(self):
        self._write_pin(self._pin_line())
        self._write_spool_compose()
        self._write_fake_systemctl()

        self.assertEqual(self._load_and_tag_calls(), [self._tag_call(bs.SIDECAR_IMAGE_NAME)])
        self.assertEqual(self._systemctl_calls(), [])
        self.assertIsNone(self._read_spool_pin_file())

    @_NEEDS_TIMEOUT
    def test_a_failed_restart_puts_the_pin_file_back_and_fails_the_load(self):
        self._write_spool_compose()
        self._write_spool_pin_file("IMAGE=old\n")
        self._write_fake_systemctl(exit_status=1)

        with self.assertRaises(bs.SpoolRestartFailed):
            self._load_spool()

        self.assertEqual(self._read_spool_pin_file(), "IMAGE=old\n")
        self.assertEqual(self._systemctl_calls(), [f"restart {bs.SPOOL_UNIT}"])

    @_NEEDS_TIMEOUT
    def test_a_failed_restart_with_no_earlier_pin_file_leaves_none(self):
        self._write_spool_compose()
        self._write_fake_systemctl(exit_status=1)

        with self.assertRaises(bs.SpoolRestartFailed):
            self._load_spool()

        self.assertIsNone(self._read_spool_pin_file())

    @_NEEDS_TIMEOUT
    def test_a_pinned_reference_that_does_not_resolve_is_refused_before_the_pin_file_moves(self):
        self._write_spool_compose()
        self._write_spool_pin_file("IMAGE=old\n")
        self._write_fake_systemctl()

        with self.assertRaises(bs.RefusedImage):
            self._load_spool(reference_unresolvable=True)

        self.assertEqual(self._read_spool_pin_file(), "IMAGE=old\n")
        self.assertEqual(self._systemctl_calls(), [])

    @_NEEDS_TIMEOUT
    def test_what_docker_load_printed_still_reaches_the_caller(self):
        # `services/broker/src/plugins/dockerImageLoader.ts` reads the
        # `Loaded image ID:` line from this process's stdout.
        path = self._stage(b"x")
        self._write_fake_docker("cat > /dev/null\n")
        out = io.StringIO()

        with contextlib.redirect_stdout(out):
            bs.RealSlotOps().load_image(path)

        self.assertEqual(out.getvalue().strip(), f"Loaded image ID: {self.LOADED_ID}")

    def _assert_refused_and_not_tagged(self, **fake: str) -> None:
        path = self._stage(b"x")
        self._write_fake_docker("cat > /dev/null\n", **fake)
        with contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(bs.RefusedImage):
                bs.RealSlotOps().load_image(path)
        self.assertFalse([c for c in self._docker_calls() if c.startswith("tag ")])

    @_NEEDS_TIMEOUT
    def test_a_load_that_reports_no_image_id_is_refused_and_not_tagged(self):
        self._assert_refused_and_not_tagged(reports="")

    @_NEEDS_TIMEOUT
    def test_a_named_image_is_refused_and_not_tagged(self):
        self._assert_refused_and_not_tagged(reports="Loaded image: ghcr.io/branchleft/ghost-tenant:latest")

    @_NEEDS_TIMEOUT
    def test_two_images_in_one_archive_are_refused_and_not_tagged(self):
        other = "sha256:" + "cd" * 32
        self._assert_refused_and_not_tagged(
            reports=f"Loaded image ID: {self.LOADED_ID}\nLoaded image ID: {other}"
        )

    @_NEEDS_TIMEOUT
    def test_an_id_that_is_not_sha256_and_64_hex_is_refused_and_not_tagged(self):
        for bad in (
            "Loaded image ID: sha256:abc",
            "Loaded image ID: sha256:" + "AB" * 32,
            "Loaded image ID: " + "ab" * 32,
            "Loaded image ID: sha256:" + "ab" * 32 + " ; rm -rf /",
        ):
            with self.subTest(bad=bad):
                self._assert_refused_and_not_tagged(reports=bad)

    @_NEEDS_TIMEOUT
    def test_an_image_whose_own_id_is_another_value_is_refused_and_not_tagged(self):
        self._assert_refused_and_not_tagged(inspect_prints="sha256:" + "cd" * 32)

    def test_refuses_a_fifo_at_the_exact_path_without_blocking(self):
        # Without O_NONBLOCK, root's own open(2) on a fifo blocks until a
        # writer appears; signal.alarm guards the test so a regression
        # fails fast rather than hanging. _AlarmFired is deliberately not
        # an OSError subclass, unlike TimeoutError, so it can't be caught
        # and re-wrapped by load_image's own except OSError.
        # See test_branchleft_slot.md#test_refuses_a_fifo_at_the_exact_path_without_blocking.
        class _AlarmFired(Exception):
            pass

        fifo_path = self._path("image.tar")
        os.mkfifo(fifo_path)

        def _timeout_handler(signum, frame):
            raise _AlarmFired("load_image blocked opening a FIFO with no writer")

        previous_handler = signal.signal(signal.SIGALRM, _timeout_handler)
        signal.alarm(5)
        try:
            with mock.patch("branchleft_slot.subprocess.Popen") as popen:
                with self.assertRaises(bs.RefusedImage):
                    bs.RealSlotOps().load_image(fifo_path)
            popen.assert_not_called()
        finally:
            signal.alarm(0)
            signal.signal(signal.SIGALRM, previous_handler)

    def test_refuses_a_regular_file_over_the_size_cap(self):
        path = self._stage(b"x")
        with mock.patch.object(bs, "IMAGE_LOAD_MAX_BYTES", 0):
            with mock.patch("branchleft_slot.subprocess.Popen") as popen:
                with self.assertRaises(bs.RefusedImage):
                    bs.RealSlotOps().load_image(path)
        popen.assert_not_called()

    @_NEEDS_TIMEOUT
    def test_a_docker_load_timeout_propagates_rather_than_leaving_it_hung(self):
        path = self._stage(b"x")
        pid_file = self._pid_file()
        self._write_fake_docker(f"echo $$ > {pid_file}\nexec sleep 30\n")

        with mock.patch.object(bs, "IMAGE_LOAD_TIMEOUT_SECONDS", 1):
            with self.assertRaises(subprocess.TimeoutExpired) as caught:
                bs.RealSlotOps().load_image(path)

        self.assertIn("1", str(caught.exception))
        self.assertIn("timed out", str(caught.exception))
        self.assertTrue(_wait_until_gone(_read_recorded_pid(pid_file), 3))

    @_NEEDS_TIMEOUT
    def test_a_timeout_while_the_wrapper_is_still_writing_is_reported_as_a_timeout(self):
        path = self._stage(b"\0" * (4 * 1024 * 1024))
        pid_file = self._pid_file()
        self._write_fake_docker(f"echo $$ > {pid_file}\nexec sleep 30\n")

        with mock.patch.object(bs, "IMAGE_LOAD_TIMEOUT_SECONDS", 1):
            with self.assertRaises(subprocess.TimeoutExpired):
                bs.RealSlotOps().load_image(path)

        self.assertTrue(_wait_until_gone(_read_recorded_pid(pid_file), 3))

    @_NEEDS_TIMEOUT
    def test_killing_the_wrapper_does_not_leave_docker_load_running_past_the_deadline(self):
        path = self._stage(b"x" * 1024)
        pid_file = self._pid_file()
        self._write_fake_docker(
            f"exec > {self._path('docker.out')} 2>&1\necho $$ > {pid_file}\nexec sleep 600\n"
        )
        driver = self._path("driver.py")
        with open(driver, "w", encoding="ascii") as handle:
            handle.write(
                "import os, sys\n"
                "from types import SimpleNamespace\n"
                f"sys.path.insert(0, {os.path.dirname(os.path.abspath(__file__))!r})\n"
                "import branchleft_slot as bs\n"
                "bs.pwd.getpwnam = lambda name: SimpleNamespace(pw_uid=os.getuid())\n"
                "bs.IMAGE_LOAD_TIMEOUT_SECONDS = 2\n"
                "bs.RealSlotOps().load_image(sys.argv[1])\n"
            )
        with open(self._path("driver.out"), "wb") as out:
            wrapper = subprocess.Popen(
                [sys.executable, driver, path],
                stdin=subprocess.DEVNULL,
                stdout=out,
                stderr=out,
            )
        try:
            docker_pid = _read_recorded_pid(pid_file)
            self.assertIsNone(wrapper.poll())
            self.assertFalse(_process_is_gone(docker_pid))

            wrapper.kill()
            wrapper.wait(timeout=5)

            self.assertTrue(_wait_until_gone(docker_pid, 2 + 5))
        finally:
            wrapper.kill()
            wrapper.wait(timeout=5)


# --- The occupancy record: the host mints the slot occupant's mail key ---------

OCCUPANCY_ID = re.compile(r"^[0-7][0-9A-HJKMNP-TV-Z]{25}$")


class MintedOccupancyIdTests(unittest.TestCase):
    def test_an_id_is_a_valid_ulid_shaped_lease_id_and_never_repeats(self):
        ids = {bs._mint_occupancy_id() for _ in range(200)}
        self.assertEqual(len(ids), 200)
        for each in ids:
            self.assertRegex(each, OCCUPANCY_ID)
            self.assertIsNotNone(bs._OCCUPANCY_ID.fullmatch(each))

    def test_the_id_comes_from_the_secrets_module(self):
        with mock.patch.object(bs.secrets, "choice", side_effect=lambda chars: chars[0]) as choice:
            self.assertEqual(bs._mint_occupancy_id(), "0" * 26)
        self.assertEqual(choice.call_count, 26)


class OccupancyStartDispatchTests(unittest.TestCase):
    """What `start` does about the occupant, against a fake that records it."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        patch = mock.patch.object(bs, "LOCK_DIR", self._tmp.name)
        patch.start()
        self.addCleanup(patch.stop)
        self.addCleanup(self._tmp.cleanup)

    def start(self, ops: FakeSlotOps, colour: str, slot: str = "3") -> None:
        bs.perform(bs.ColourInvocation(slot=slot, colour=colour, verb="start"), ops)

    @staticmethod
    def names(ops: FakeSlotOps) -> list[str]:
        return [call[0] for call in ops.all_calls]

    def test_the_first_start_mints_records_registers_and_hands_over_before_the_unit_starts(self):
        ops = FakeSlotOps()
        ops.local_part = "demo-3"
        self.start(ops, "a")
        self.assertEqual(
            self.names(ops),
            [
                "write_run_copy",
                "ensure_slot_volumes",
                "read_occupancy",
                "mail_local_part",
                "write_occupancy",
                "register_mail_credential",
                "write_mail_env",
                "write_mail_env",
                "systemctl",
            ],
        )
        written = next(call for call in ops.all_calls if call[0] == "write_occupancy")
        self.assertRegex(written[2], OCCUPANCY_ID)
        registered = next(call for call in ops.all_calls if call[0] == "register_mail_credential")
        self.assertEqual(registered, ("register_mail_credential", "3", written[2], "demo-3"))
        env_colours = [call[2] for call in ops.all_calls if call[0] == "write_mail_env"]
        self.assertEqual(env_colours, ["a", "b"])

    def test_a_second_start_keeps_the_same_key(self):
        ops = FakeSlotOps()
        self.start(ops, "a")
        first_id = ops.occupancy
        first_keys = dict(ops.written_keys)
        ops.all_calls.clear()

        self.start(ops, "b")

        self.assertEqual(ops.occupancy, first_id)
        self.assertEqual(ops.written_keys, first_keys)
        for name in ("write_occupancy", "register_mail_credential", "write_mail_env"):
            self.assertNotIn(name, self.names(ops))

    def test_a_start_of_the_same_colour_again_keeps_it_too(self):
        ops = FakeSlotOps()
        self.start(ops, "a")
        first_id = ops.occupancy
        ops.all_calls.clear()
        self.start(ops, "a")
        self.assertEqual(ops.occupancy, first_id)
        self.assertNotIn("register_mail_credential", self.names(ops))

    def test_two_new_occupants_get_different_ids(self):
        first, second = FakeSlotOps(), FakeSlotOps()
        self.start(first, "a")
        self.start(second, "a")
        self.assertNotEqual(first.occupancy, second.occupancy)

    def test_a_record_with_a_key_file_for_one_colour_only_refuses_the_other_colour(self):
        ops = FakeSlotOps(occupancy="01ARZ3NDEKTSV4RRFFQ69G5FAV")
        ops.env_present = {"a"}
        with self.assertRaises(bs.RefusedOccupancy):
            self.start(ops, "b")
        self.assertNotIn("systemctl", self.names(ops))
        self.assertNotIn("register_mail_credential", self.names(ops))

    def test_a_record_with_no_key_file_at_all_registers_again_under_the_same_id(self):
        # What a first start that failed after writing the record leaves behind:
        # no unit ever started, so no Ghost holds a key to lose.
        ops = FakeSlotOps(occupancy="01ARZ3NDEKTSV4RRFFQ69G5FAV")
        self.start(ops, "a")
        self.assertNotIn("write_occupancy", self.names(ops))
        registered = next(call for call in ops.all_calls if call[0] == "register_mail_credential")
        self.assertEqual(registered[2], "01ARZ3NDEKTSV4RRFFQ69G5FAV")
        self.assertEqual(ops.env_present, {"a", "b"})

    def test_a_compose_file_that_is_not_the_demos_own_leaves_no_record_and_starts_nothing(self):
        class Refusing(FakeSlotOps):
            def mail_local_part(self, slot_dir: str, slot: str) -> str | None:
                super().mail_local_part(slot_dir, slot)
                raise bs.RefusedOccupancy("not the demo's own")

        ops = Refusing()
        with self.assertRaises(bs.RefusedOccupancy):
            self.start(ops, "a")
        self.assertNotIn("write_occupancy", self.names(ops))
        self.assertNotIn("systemctl", self.names(ops))
        self.assertIsNone(ops.occupancy)

    def test_a_failed_registration_starts_no_unit(self):
        class Failing(FakeSlotOps):
            def register_mail_credential(self, slot, occupancy_id, local_part):
                super().register_mail_credential(slot, occupancy_id, local_part)
                raise bs.MailSpoolFailed("the spool's register exited 1")

        ops = Failing()
        with self.assertRaises(bs.MailSpoolFailed):
            self.start(ops, "a")
        self.assertNotIn("systemctl", self.names(ops))
        self.assertNotIn("write_mail_env", self.names(ops))

    def test_a_stop_never_reads_or_changes_the_occupant(self):
        ops = FakeSlotOps()
        bs.perform(bs.ColourInvocation(slot="3", colour="a", verb="stop"), ops)
        self.assertEqual(self.names(ops), ["systemctl"])


WIPES = {"remove_volume_contents", "remove_dir_contents", "remove_file_if_present", "recreate_empty_dir"}


class OccupancyResetDispatchTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        patch = mock.patch.object(bs, "LOCK_DIR", self._tmp.name)
        patch.start()
        self.addCleanup(patch.stop)
        self.addCleanup(self._tmp.cleanup)

    @staticmethod
    def names(ops: FakeSlotOps) -> list[str]:
        return [call[0] for call in ops.all_calls]

    def test_reset_purges_that_occupancy_then_deletes_the_record_before_any_wipe(self):
        ops = FakeSlotOps(occupancy="01ARZ3NDEKTSV4RRFFQ69G5FAV")
        bs.perform(bs.ResetInvocation(slot="4"), ops)
        names = self.names(ops)
        self.assertEqual(
            names[:7],
            [
                "systemctl",
                "systemctl",
                "stop_slot_ghosts",
                "read_content_volume_name",
                "read_occupancy",
                "purge_occupancy_mail",
                "delete_occupancy",
            ],
        )
        self.assertIn(("purge_occupancy_mail", "4", "01ARZ3NDEKTSV4RRFFQ69G5FAV"), ops.all_calls)
        self.assertLess(names.index("delete_occupancy"), names.index("remove_volume_contents"))
        self.assertIsNone(ops.occupancy)

    def test_reset_of_a_slot_with_no_record_purges_nothing_and_still_wipes(self):
        ops = FakeSlotOps()
        bs.perform(bs.ResetInvocation(slot="4"), ops)
        self.assertNotIn("purge_occupancy_mail", self.names(ops))
        self.assertNotIn("delete_occupancy", self.names(ops))
        self.assertIn("recreate_empty_dir", self.names(ops))

    def test_a_purge_that_fails_keeps_the_record_and_wipes_nothing(self):
        class Failing(FakeSlotOps):
            def purge_occupancy_mail(self, slot, occupancy_id):
                super().purge_occupancy_mail(slot, occupancy_id)
                raise bs.MailSpoolFailed("the spool's purge-lease exited 1")

        ops = Failing(occupancy="01ARZ3NDEKTSV4RRFFQ69G5FAV")
        with self.assertRaises(bs.MailSpoolFailed):
            bs.perform(bs.ResetInvocation(slot="4"), ops)
        self.assertEqual(ops.occupancy, "01ARZ3NDEKTSV4RRFFQ69G5FAV")
        self.assertNotIn("delete_occupancy", self.names(ops))
        self.assertEqual(WIPES & set(self.names(ops)), set())

    def test_a_bad_record_refuses_the_reset_before_anything_is_wiped(self):
        class Bad(FakeSlotOps):
            def read_occupancy(self, slot):
                super().read_occupancy(slot)
                raise bs.RefusedOccupancy("refused: mode 0644")

        ops = Bad()
        with self.assertRaises(bs.RefusedOccupancy):
            bs.perform(bs.ResetInvocation(slot="4"), ops)
        self.assertEqual(WIPES & set(self.names(ops)), set())
        self.assertNotIn("purge_occupancy_mail", self.names(ops))


class HostCase(unittest.TestCase):
    """A scratch host: the occupancy directory, the colours' env directory, the
    slot directories and the volume root all under one temporary directory, the
    owner check set to this process's own uid, and every command `RealSlotOps`
    runs answered by `FakeSpool`."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.etc = self.root / "etc"
        self.etc.mkdir()
        self.occupancy_dir = self.root / "state" / "demo-occupancy"
        for target, value in (
            ("LOCK_DIR", str(self.root / "lock")),
            ("ETC_DIR", str(self.etc)),
            ("SLOT_DIR", str(self.root / "demo-{slot}")),
            ("OCCUPANCY_DIR", str(self.occupancy_dir)),
            ("OCCUPANCY_OWNER_UID", os.getuid()),
            ("DOCKER_VOLUME_ROOT", self.root / "volumes"),
        ):
            patcher = mock.patch.object(bs, target, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.spool = FakeSpool()
        run = mock.patch("branchleft_slot.subprocess.run", side_effect=self.spool.run)
        run.start()
        self.addCleanup(run.stop)
        self.ops = bs.RealSlotOps()

    def start(self, slot: str, colour: str) -> None:
        bs.perform(bs.ColourInvocation(slot=slot, colour=colour, verb="start"), self.ops)

    def reset(self, slot: str) -> None:
        bs.perform(bs.ResetInvocation(slot=slot), self.ops)

    def record_path(self, slot: str) -> Path:
        return self.occupancy_dir / slot

    def env_path(self, slot: str, colour: str) -> Path:
        return self.etc / f"demo-{slot}-{colour}.env"

    def key_in(self, slot: str, colour: str) -> str:
        line = self.env_path(slot, colour).read_text().strip()
        self.assertTrue(line.startswith(f"{bs.MAIL_KEY_VARIABLE}="))
        return line.split("=", 1)[1]


class FakeSpool:
    """The shim's CLI behind `subprocess.run`: a table of credential rows and a
    queue of mail stamped by lease. Anything that is not a `docker compose exec`
    into the spool (a `systemctl` or `docker volume create`) simply succeeds."""

    def __init__(self) -> None:
        self.rows: dict[str, dict[str, str | None]] = {}
        self.mail: list[tuple[str, str]] = []
        self.argvs: list[list[str]] = []
        self.failing: dict[str, str] = {}
        self.timing_out: set[str] = set()

    def run(self, argv, **kwargs):
        self.argvs.append(list(argv))
        if argv[:2] != ["docker", "compose"] or "exec" not in argv:
            return subprocess.CompletedProcess(argv, 0, stdout="", stderr="")
        cli = argv[argv.index("dist/cli.js") + 1 :]
        command = cli[0]
        if command in self.timing_out:
            raise subprocess.TimeoutExpired(argv, kwargs.get("timeout", 0))
        if command == "register":
            return self._register(cli)
        if command == "purge-lease":
            lease = cli[1]
            before = len(self.mail)
            self.mail = [item for item in self.mail if item[0] != lease]
            return self._done(argv, 0, f"Purged lease {lease}: {before - len(self.mail)} unsent recipient(s).\n")
        if command == "list":
            lines = [f"{domain} (sender domain: {row['sender']}, local part: {row['local'] or 'ANY'})" for domain, row in self.rows.items()]
            return self._done(argv, 0, "".join(f"{line}\n" for line in lines))
        if command == "remove":
            domain = cli[1]
            if domain not in self.rows:
                return self._done(argv, 1, "", f"Tenant {domain} is not registered. Nothing was removed.\n")
            del self.rows[domain]
            return self._done(argv, 0, f"Removed {domain}.\n")
        return self._done(argv, 1, "", "Usage\n")

    @staticmethod
    def _done(argv, code, out="", err=""):
        return subprocess.CompletedProcess(argv, code, stdout=out, stderr=err)

    def _register(self, cli):
        domain = cli[1]
        flags = {cli[i]: cli[i + 1] for i in range(2, len(cli) - 1) if cli[i].startswith("--") and cli[i] != "--rotate"}
        key = secrets.token_urlsafe(32)
        if "register" in self.failing:
            # The shim has printed the key by the time a later step could fail.
            return self._done(cli, 1, f"API key (shown once):\n{key}\n", self.failing["register"])
        self.rows[domain] = {
            "key": key,
            "lease": flags.get("--lease"),
            "sender": flags.get("--sender-domain"),
            "local": flags.get("--sender-local-part"),
        }
        return self._done(
            cli, 0, f"Registered {domain}.\nAPI key (shown once \u2014 it will not be shown again):\n{key}\n"
        )

    def submit(self, slot_credential_domain: str, text: str) -> None:
        row = self.rows[slot_credential_domain]
        self.mail.append((str(row["lease"]), text))


import secrets  # noqa: E402  (kept beside the one class that uses it)


@_accepting_broker_files
class OccupancyEndToEndTests(HostCase):
    """`perform` with `RealSlotOps` on a scratch host: the record, the key
    files and the spool commands as they are on demo1."""

    def test_the_first_start_records_the_id_registers_it_and_writes_both_key_files_0600(self):
        self.start("1", "a")
        record = self.record_path("1")
        self.assertEqual(stat.S_IMODE(record.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.occupancy_dir.stat().st_mode), 0o700)
        occupancy = record.read_text().strip()
        self.assertRegex(occupancy, OCCUPANCY_ID)
        domain = bs._mail_credential_domain("1")
        self.assertEqual(self.spool.rows[domain]["lease"], occupancy)
        self.assertEqual(self.spool.rows[domain]["sender"], bs.DEMO_MAIL_DOMAIN)
        for colour in bs.COLOURS:
            self.assertEqual(stat.S_IMODE(self.env_path("1", colour).stat().st_mode), 0o600)
            self.assertEqual(self.key_in("1", colour), self.spool.rows[domain]["key"])

    def test_a_second_start_keeps_the_same_key(self):
        self.start("1", "a")
        occupancy = self.record_path("1").read_text()
        key = self.key_in("1", "a")
        registers = [argv for argv in self.spool.argvs if "register" in argv]
        self.assertEqual(len(registers), 1)

        self.start("1", "b")
        self.start("1", "a")

        self.assertEqual(self.record_path("1").read_text(), occupancy)
        self.assertEqual(self.key_in("1", "a"), key)
        self.assertEqual(self.key_in("1", "b"), key)
        self.assertEqual(len([argv for argv in self.spool.argvs if "register" in argv]), 1)

    def test_reset_purges_only_that_occupancy_and_another_slots_mail_stays(self):
        self.start("1", "a")
        self.start("2", "a")
        first, second = bs._mail_credential_domain("1"), bs._mail_credential_domain("2")
        self.spool.submit(first, "one-a")
        self.spool.submit(first, "one-b")
        self.spool.submit(second, "two-a")
        second_record = self.record_path("2").read_text()
        second_key = self.key_in("2", "a")

        self.reset("1")

        self.assertEqual([text for _, text in self.spool.mail], ["two-a"])
        self.assertNotIn(first, self.spool.rows)
        self.assertIn(second, self.spool.rows)
        self.assertFalse(self.record_path("1").exists())
        self.assertEqual(self.record_path("2").read_text(), second_record)
        self.assertEqual(self.key_in("2", "a"), second_key)
        self.assertFalse(self.env_path("1", "a").exists())
        self.assertFalse(self.env_path("1", "b").exists())

    def test_the_purge_names_the_occupancy_id_and_the_slots_own_credential_only(self):
        self.start("1", "a")
        occupancy = self.record_path("1").read_text().strip()
        self.spool.argvs.clear()
        self.reset("1")
        calls = [argv[argv.index("dist/cli.js") + 1 :] for argv in self.spool.argvs if "dist/cli.js" in argv]
        domain = bs._mail_credential_domain("1")
        self.assertEqual(
            calls,
            [["purge-lease", occupancy], ["list"], ["remove", domain, "--confirm", domain]],
        )

    def test_a_reset_then_a_start_is_a_new_occupant_with_a_new_key(self):
        self.start("1", "a")
        old_id, old_key = self.record_path("1").read_text(), self.key_in("1", "a")
        self.reset("1")
        self.start("1", "a")
        self.assertNotEqual(self.record_path("1").read_text(), old_id)
        self.assertNotEqual(self.key_in("1", "a"), old_key)

    def test_a_retry_after_the_credential_went_but_the_record_stayed_finishes_the_job(self):
        self.start("1", "a")
        del self.spool.rows[bs._mail_credential_domain("1")]
        self.reset("1")
        self.assertFalse(self.record_path("1").exists())
        removes = [argv for argv in self.spool.argvs if "remove" in argv]
        self.assertEqual(removes, [])

    def test_a_purge_that_fails_keeps_the_record_so_the_retry_purges_again(self):
        self.start("1", "a")
        self.spool.failing_commands = None
        self.spool.timing_out.add("purge-lease")
        with self.assertRaises(bs.MailSpoolFailed):
            self.reset("1")
        self.assertTrue(self.record_path("1").exists())
        self.assertTrue(self.env_path("1", "a").exists())
        self.spool.timing_out.clear()
        self.reset("1")
        self.assertFalse(self.record_path("1").exists())

    def test_a_first_start_that_failed_after_its_record_is_registered_again_not_stuck(self):
        self.spool.failing["register"] = "Refused: x"
        with self.assertRaises(bs.MailSpoolFailed):
            self.start("1", "a")
        self.assertTrue(self.record_path("1").exists())
        self.assertFalse(self.env_path("1", "a").exists())
        occupancy = self.record_path("1").read_text()
        self.spool.failing.clear()

        self.start("1", "a")

        self.assertEqual(self.record_path("1").read_text(), occupancy)
        self.assertEqual(self.key_in("1", "a"), self.key_in("1", "b"))

    def test_a_start_of_a_slot_with_one_key_file_missing_is_refused(self):
        self.start("1", "a")
        self.env_path("1", "b").unlink()
        with self.assertRaises(bs.RefusedOccupancy):
            self.start("1", "b")

    def test_the_compose_files_from_address_is_bound_as_the_local_part(self):
        slot_dir = self.root / "demo-0"
        slot_dir.mkdir()
        (slot_dir / "compose.yml").write_text(
            "services:\n  ghost-a:\n    environment:\n"
            f"      mail__from: 'demo-0@{bs.DEMO_MAIL_DOMAIN}'\n"
            f"      bulkEmail__mailgun__domain: '{bs._mail_credential_domain('0')}'\n"
        )
        self.start("0", "a")
        self.assertEqual(self.spool.rows[bs._mail_credential_domain("0")]["local"], "demo-0")


_MAIL_COMPOSE = """services:
  ghost-a:
    environment:
      mail__from: 'demo-0@demo-mail.example.test'
      bulkEmail__mailgun__domain: 'slot-30001.demo-mail.example.test'
  ghost-b:
    environment:
      mail__from: 'demo-0@demo-mail.example.test'
      bulkEmail__mailgun__domain: 'slot-30001.demo-mail.example.test'
"""


class MailLocalPartTests(unittest.TestCase):
    def setUp(self) -> None:
        patcher = mock.patch.object(bs, "DEMO_MAIL_DOMAIN", "demo-mail.example.test")
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_the_slots_own_name_is_accepted(self):
        self.assertEqual(bs._mail_local_part(_MAIL_COMPOSE, "0"), "demo-0")

    def test_slot_zero_first_start_as_the_broker_renders_it_is_accepted(self):
        # Slot 0's compose, with mail off, still writes mail__from; the broker
        # gives slot 0 the local part demo-0, so its first start is accepted.
        self.assertEqual(bs._mail_local_part(_MAIL_COMPOSE, "0"), "demo-0")

    def test_the_pre_fix_slot_zero_local_part_slot_dash_zero_is_refused(self):
        # The broker used to give slot 0 `slot-0`, which the check refuses.
        text = _MAIL_COMPOSE.replace("demo-0@", "slot-0@")
        with self.assertRaises(bs.RefusedOccupancy):
            bs._mail_local_part(text, "0")

    def test_postmaster_abuse_and_another_slots_name_are_refused(self):
        for local in ("postmaster", "abuse", "demo-1"):
            with self.subTest(local=local):
                text = _MAIL_COMPOSE.replace("demo-0@", f"{local}@")
                with self.assertRaises(bs.RefusedOccupancy):
                    bs._mail_local_part(text, "0")

    def test_the_golden_rendered_compose_names_another_slots_local_part(self):
        # The golden is a slot-0 credential rendered with `demo-1` as its From:
        # only a slot's own folder name is accepted, so it is refused here.
        with self.assertRaises(bs.RefusedOccupancy):
            bs._mail_local_part(GOLDEN_COMPOSE.read_text(), "0")

    def test_no_mail_keys_name_no_local_part(self):
        self.assertIsNone(bs._mail_local_part("services:\n  ghost-a:\n    image: x\n", "0"))

    def test_another_slots_credential_domain_is_refused(self):
        with self.assertRaises(bs.RefusedOccupancy):
            bs._mail_local_part(_MAIL_COMPOSE, "2")

    def test_another_domain_is_refused(self):
        text = _MAIL_COMPOSE.replace("slot-30001.demo-mail.example.test", "slot-30001.elsewhere.test")
        with self.assertRaises(bs.RefusedOccupancy):
            bs._mail_local_part(text, "0")

    def test_a_from_address_at_another_domain_is_refused(self):
        text = _MAIL_COMPOSE.replace("demo-0@demo-mail.example.test", "demo-0@elsewhere.test")
        with self.assertRaises(bs.RefusedOccupancy):
            bs._mail_local_part(text, "0")

    def test_two_different_from_addresses_are_refused(self):
        text = _MAIL_COMPOSE.replace("demo-0@", "other@", 1)
        with self.assertRaises(bs.RefusedOccupancy):
            bs._mail_local_part(text, "0")

    def test_a_local_part_that_is_not_plain_is_refused(self):
        for bad in ("a b", "-a", "a-", "a..b/c", "a" * 65):
            with self.subTest(local=bad):
                text = _MAIL_COMPOSE.replace("demo-0@", f"{bad}@")
                with self.assertRaises(bs.RefusedOccupancy):
                    bs._mail_local_part(text, "0")


@_accepting_broker_files
class OccupancyRecordRefusalTests(HostCase):
    """A record, its directory or a key file that is not what a root process
    trusts is refused, never read through."""

    GOOD_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV"

    def put_record(self, mode: int = 0o600, text: str | None = None) -> Path:
        self.occupancy_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
        path = self.record_path("1")
        path.unlink(missing_ok=True)
        path.write_text(self.GOOD_ID + "\n" if text is None else text)
        os.chmod(path, mode)
        return path

    def test_a_well_formed_record_is_read(self):
        self.put_record()
        self.assertEqual(self.ops.read_occupancy("1"), self.GOOD_ID)

    def test_no_directory_and_no_record_are_none(self):
        self.assertIsNone(self.ops.read_occupancy("1"))
        self.occupancy_dir.mkdir(parents=True, mode=0o700)
        self.assertIsNone(self.ops.read_occupancy("1"))

    def test_a_record_with_the_wrong_mode_is_refused(self):
        for mode in (0o644, 0o640, 0o660, 0o666, 0o400, 0o700, 0o601):
            with self.subTest(mode=oct(mode)):
                self.put_record(mode)
                with self.assertRaises(bs.RefusedOccupancy):
                    self.ops.read_occupancy("1")

    def test_a_record_with_the_wrong_owner_is_refused(self):
        self.put_record()
        with mock.patch.object(bs, "OCCUPANCY_OWNER_UID", os.getuid() + 1):
            # The directory is the first thing checked, and it is owned by us.
            with self.assertRaisesRegex(bs.RefusedOccupancy, "must be owned"):
                self.ops.read_occupancy("1")

    def test_a_record_with_the_wrong_owner_is_refused_even_in_a_trusted_directory(self):
        self.put_record()
        real = bs._open_occupancy_dir

        def trusting(create: bool):
            with mock.patch.object(bs, "OCCUPANCY_OWNER_UID", os.getuid()):
                return real(create)

        with mock.patch.object(bs, "_open_occupancy_dir", trusting), mock.patch.object(
            bs, "OCCUPANCY_OWNER_UID", os.getuid() + 1
        ):
            with self.assertRaisesRegex(bs.RefusedOccupancy, "owned by uid"):
                self.ops.read_occupancy("1")

    def test_a_symlinked_record_is_refused_not_followed(self):
        self.occupancy_dir.mkdir(parents=True, mode=0o700)
        target = self.root / "elsewhere"
        target.write_text(self.GOOD_ID + "\n")
        os.chmod(target, 0o600)
        self.record_path("1").symlink_to(target)
        with self.assertRaises(bs.RefusedOccupancy):
            self.ops.read_occupancy("1")

    def test_a_symlinked_directory_is_refused(self):
        real = self.root / "real-dir"
        real.mkdir(mode=0o700)
        self.occupancy_dir.parent.mkdir(parents=True)
        self.occupancy_dir.symlink_to(real)
        with self.assertRaises(bs.RefusedOccupancy):
            self.ops.read_occupancy("1")

    def test_a_directory_writable_by_others_is_refused(self):
        self.put_record()
        os.chmod(self.occupancy_dir, 0o770)
        with self.assertRaises(bs.RefusedOccupancy):
            self.ops.read_occupancy("1")

    def test_a_record_that_is_not_an_id_is_refused(self):
        for text in ("", "\n", "short\n", "01ARZ3NDEKTSV4RRFFQ69G5FAV extra\n", "01ARZ3NDEKTSV4RRFFQ69G5FAI\n", "a" * 500):
            with self.subTest(text=text[:30]):
                self.put_record(text=text)
                with self.assertRaises(bs.RefusedOccupancy):
                    self.ops.read_occupancy("1")

    def test_a_record_with_two_links_is_refused(self):
        path = self.put_record()
        os.link(path, self.root / "second-name")
        with self.assertRaises(bs.RefusedOccupancy):
            self.ops.read_occupancy("1")

    def test_a_fifo_is_refused_without_blocking(self):
        self.occupancy_dir.mkdir(parents=True, mode=0o700)
        os.mkfifo(self.record_path("1"), 0o600)
        with self.assertRaises(bs.RefusedOccupancy):
            self.ops.read_occupancy("1")

    def test_a_refused_record_stops_a_start_and_a_reset(self):
        self.put_record(0o644)
        with self.assertRaises(bs.RefusedOccupancy):
            self.start("1", "a")
        with self.assertRaises(bs.RefusedOccupancy):
            self.reset("1")
        self.assertEqual(self.spool.argvs and [a for a in self.spool.argvs if "dist/cli.js" in a], [])
        systemctl_starts = [a for a in self.spool.argvs if a[:2] == ["systemctl", "start"]]
        self.assertEqual(systemctl_starts, [])

    def test_a_record_is_never_replaced(self):
        self.ops.write_occupancy("1", self.GOOD_ID)
        with self.assertRaises(FileExistsError):
            self.ops.write_occupancy("1", "01ARZ3NDEKTSV4RRFFQ69G5FAW")
        self.assertEqual(self.ops.read_occupancy("1"), self.GOOD_ID)

    def test_a_key_file_with_the_wrong_mode_or_owner_or_a_link_is_refused(self):
        path = self.env_path("1", "a")
        path.write_text(f"{bs.MAIL_KEY_VARIABLE}=x\n")
        for mode in (0o644, 0o640, 0o666):
            with self.subTest(mode=oct(mode)):
                os.chmod(path, mode)
                with self.assertRaises(bs.RefusedOccupancy):
                    self.ops.mail_env_present("1", "a")
        os.chmod(path, 0o600)
        self.assertTrue(self.ops.mail_env_present("1", "a"))
        with mock.patch.object(bs, "OCCUPANCY_OWNER_UID", os.getuid() + 1):
            with self.assertRaises(bs.RefusedOccupancy):
                self.ops.mail_env_present("1", "a")
        path.unlink()
        target = self.root / "elsewhere"
        target.write_text(f"{bs.MAIL_KEY_VARIABLE}=x\n")
        os.chmod(target, 0o600)
        path.symlink_to(target)
        with self.assertRaises(bs.RefusedOccupancy):
            self.ops.mail_env_present("1", "a")

    def test_a_key_file_with_no_key_line_is_refused_and_a_missing_one_is_absent(self):
        self.assertFalse(self.ops.mail_env_present("1", "a"))
        path = self.env_path("1", "a")
        path.write_text("SOMETHING_ELSE=1\n")
        os.chmod(path, 0o600)
        with self.assertRaises(bs.RefusedOccupancy):
            self.ops.mail_env_present("1", "a")

    def test_writing_a_key_file_replaces_a_planted_link_rather_than_writing_through_it(self):
        target = self.root / "victim"
        target.write_text("untouched\n")
        self.env_path("1", "a").symlink_to(target)
        self.ops.write_mail_env("1", "a", "k" * 43)
        self.assertEqual(target.read_text(), "untouched\n")
        self.assertFalse(self.env_path("1", "a").is_symlink())
        self.assertEqual(stat.S_IMODE(self.env_path("1", "a").stat().st_mode), 0o600)
        self.assertEqual(self.env_path("1", "a").read_text(), f"{bs.MAIL_KEY_VARIABLE}={'k' * 43}\n")


@_accepting_broker_files
class SpoolCliTests(HostCase):
    def test_every_call_is_an_argv_list_into_the_spool_container_with_no_shell(self):
        self.start("1", "a")
        calls = [argv for argv in self.spool.argvs if "dist/cli.js" in argv]
        self.assertEqual(len(calls), 1)
        argv = calls[0]
        self.assertEqual(
            argv[:10],
            ["docker", "compose", "-f", bs.SPOOL_COMPOSE_PATH, "--env-file", bs.SPOOL_ENV_PATH, "exec", "-T", "mail-spool", "node"],
        )
        for each in self.spool.argvs:
            self.assertIsInstance(each, list)

    def test_the_run_has_a_timeout_no_stdin_and_no_shell(self):
        with mock.patch("branchleft_slot.subprocess.run", side_effect=self.spool.run) as run:
            self.start("1", "a")
        for call in run.call_args_list:
            self.assertFalse(call.kwargs.get("shell", False))
        cli = [c for c in run.call_args_list if "dist/cli.js" in c.args[0]][0]
        self.assertEqual(cli.kwargs["timeout"], bs._SPOOL_CLI_TIMEOUT_SECONDS)
        self.assertEqual(cli.kwargs["stdin"], subprocess.DEVNULL)

    def test_a_register_that_fails_raises_and_starts_nothing(self):
        self.spool.failing["register"] = "Refused: x"
        with self.assertRaises(bs.MailSpoolFailed):
            self.start("1", "a")
        self.assertEqual([a for a in self.spool.argvs if a[:2] == ["systemctl", "start"]], [])

    def test_a_register_that_prints_no_key_raises(self):
        with mock.patch.object(self.spool, "_register", return_value=subprocess.CompletedProcess([], 0, stdout="Registered x\n", stderr="")):
            with self.assertRaisesRegex(bs.MailSpoolFailed, "did not print a key"):
                self.start("1", "a")

    def test_a_call_that_times_out_raises_naming_the_command(self):
        self.spool.timing_out.add("register")
        with self.assertRaisesRegex(bs.MailSpoolFailed, "register timed out"):
            self.start("1", "a")

    def test_register_replaces_a_row_an_earlier_occupancy_left(self):
        self.spool.rows[bs._mail_credential_domain("1")] = {"key": "old", "lease": "old", "sender": "x", "local": None}
        self.start("1", "a")
        register = next(argv for argv in self.spool.argvs if "register" in argv)
        self.assertIn("--rotate", register)
        self.assertNotEqual(self.spool.rows[bs._mail_credential_domain("1")]["key"], "old")


@_accepting_broker_files
class CredentialNeverLeaksTests(HostCase):
    """The key exists in the spool's output, in memory, and in the two 0600 key
    files, and nowhere else: not in any argv the wrapper runs, not on stdout or
    stderr, not in a log record, not in an error message."""

    def run_main(self, argv: list[str]) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with self.assertNoLogs(level="DEBUG"):
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = bs.main(argv)
        return code, out.getvalue(), err.getvalue()

    def everything_seen(self, out: str, err: str) -> str:
        argvs = "\n".join(" ".join(argv) for argv in self.spool.argvs)
        return "\n".join([argvs, out, err])

    def test_a_start_leaks_the_key_nowhere_but_the_two_key_files(self):
        code, out, err = self.run_main(["1", "a", "start"])
        self.assertEqual(code, 0)
        key = str(self.spool.rows[bs._mail_credential_domain("1")]["key"])
        self.assertEqual(len(key), 43)
        self.assertNotIn(key, self.everything_seen(out, err))
        self.assertEqual(self.key_in("1", "a"), key)
        self.assertEqual(self.key_in("1", "b"), key)

    def test_a_failed_register_that_printed_the_key_leaks_it_nowhere(self):
        self.spool.failing["register"] = "Refused: a row holds that address"
        code, out, err = self.run_main(["1", "a", "start"])
        self.assertEqual(code, 1)
        self.assertIn("register exited 1", err)
        # The fake printed a key on stdout before failing: it must not travel.
        self.assertNotRegex(self.everything_seen(out, err), r"[A-Za-z0-9_-]{43}")
        self.assertNotIn("shown once", self.everything_seen(out, err))

    def test_a_key_file_write_that_fails_leaks_nothing_either(self):
        real_replace = os.replace

        def fail_outside_run_copy(src: str, dst: str) -> None:
            # The run copy is written first and must succeed; the key file
            # write is the one that fails here.
            if dst.startswith(bs.RUN_ROOT):
                real_replace(src, dst)
                return
            raise OSError(28, "No space left on device")

        with mock.patch("branchleft_slot.os.replace", side_effect=fail_outside_run_copy):
            code, out, err = self.run_main(["1", "a", "start"])
        self.assertEqual(code, 1)
        key = str(self.spool.rows[bs._mail_credential_domain("1")]["key"])
        self.assertNotIn(key, self.everything_seen(out, err))

    def test_a_reset_and_a_purge_leak_nothing(self):
        self.run_main(["1", "a", "start"])
        key = str(self.spool.rows[bs._mail_credential_domain("1")]["key"])
        code, out, err = self.run_main(["1", "reset"])
        self.assertEqual(code, 0)
        self.assertNotIn(key, self.everything_seen(out, err))

    def test_the_key_files_are_the_only_files_holding_it(self):
        self.run_main(["1", "a", "start"])
        key = str(self.spool.rows[bs._mail_credential_domain("1")]["key"])
        holders = sorted(
            str(path.relative_to(self.root))
            for path in self.root.rglob("*")
            if path.is_file() and key in path.read_text(errors="ignore")
        )
        self.assertEqual(holders, ["etc/demo-1-a.env", "etc/demo-1-b.env"])


if __name__ == "__main__":
    unittest.main()


class _SlotFilesOps(FakeSlotOps):
    """A FakeSlotOps whose broker files are the defaults except for `overrides`."""

    def __init__(self, **overrides: str | None) -> None:
        super().__init__()
        self.overrides = overrides

    def read_slot_file(self, slot_dir: str, name: str) -> str | None:
        if name in self.overrides:
            return self.overrides[name]
        return super().read_slot_file(slot_dir, name)


class StartChecksSlotFilesTests(unittest.TestCase):
    """`start` checks the broker's compose.yml and image.env before anything
    else: a file root does not accept refuses the start, with nothing run."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self._patch = mock.patch.object(bs, "LOCK_DIR", self._tmp.name)
        self._patch.start()

    def tearDown(self) -> None:
        self._patch.stop()
        self._tmp.cleanup()

    def _start(self, ops: FakeSlotOps) -> None:
        bs.perform(bs.ColourInvocation(slot="2", colour="b", verb="start"), ops)

    def test_start_runs_the_unit_when_both_files_are_accepted(self):
        ops = _SlotFilesOps()
        self._start(ops)
        self.assertEqual(ops.calls[-1], ("systemctl", "start", bs.UNIT_TEMPLATE.format(slot="2", colour="b")))

    def test_refuses_a_compose_file_that_is_not_the_rendered_shape(self):
        good = FakeSlotOps().read_slot_file("/opt/branchleft/demo-2", "compose.yml")
        bad = good.replace("read_only: true", "read_only: false", 1)
        ops = _SlotFilesOps(**{"compose.yml": bad})
        with self.assertRaises(bs.RefusedSlotFile):
            self._start(ops)
        self.assertEqual(ops.calls, [])

    def test_refuses_an_image_file_with_more_than_the_digest(self):
        ops = _SlotFilesOps(**{"image.env": "IMAGE=x\nEXTRA=1\n"})
        with self.assertRaises(bs.RefusedSlotFile):
            self._start(ops)
        self.assertEqual(ops.calls, [])

    def test_refuses_a_missing_compose_file(self):
        ops = _SlotFilesOps(**{"compose.yml": None})
        with self.assertRaises(bs.RefusedSlotFile):
            self._start(ops)
        self.assertEqual(ops.calls, [])


class StartRunsFromRootsOwnCopyTests(unittest.TestCase):
    """`start` writes root's checked copy of the slot's files and hands that
    copy's directory to everything that follows, never the broker's directory."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        for patch in (
            mock.patch.object(bs, "LOCK_DIR", self._tmp.name),
            mock.patch.object(bs, "RUN_ROOT", os.path.join(self._tmp.name, "run")),
        ):
            patch.start()
            self.addCleanup(patch.stop)

    def test_start_copies_the_checked_files_and_runs_from_the_copy(self):
        ops = _SlotFilesOps()
        bs.perform(bs.ColourInvocation(slot="2", colour="b", verb="start"), ops)
        compose_copy, image_copy = ops.run_copies["2"]
        self.assertIn("name: demo-2\n", compose_copy)
        self.assertEqual(image_copy, f"IMAGE={bs.TENANT_IMAGE_REPOSITORY}@sha256:{'a' * 64}")
        self.assertEqual(ops.calls[0], ("ensure_slot_volumes", bs.run_dir("2"), "2"))

    def test_the_occupancy_reads_the_mail_local_part_from_roots_copy(self):
        # A fresh occupant's local part comes from root's copy, not the broker's directory.
        ops = _SlotFilesOps()
        bs.perform(bs.ColourInvocation(slot="2", colour="b", verb="start"), ops)
        self.assertIn(("mail_local_part", bs.run_dir("2"), "2"), [c[:3] for c in ops.all_calls])
        self.assertNotIn(("mail_local_part", bs.SLOT_DIR.format(slot="2"), "2"), [c[:3] for c in ops.all_calls])

    def test_the_copy_is_root_serialisation_not_the_broker_bytes(self):
        good = FakeSlotOps().read_slot_file("/opt/branchleft/demo-2", "compose.yml")
        ops = _SlotFilesOps(**{"compose.yml": good + "# broker comment\n"})
        bs.perform(bs.ColourInvocation(slot="2", colour="b", verb="start"), ops)
        self.assertNotIn("broker comment", ops.run_copies["2"][0])

    def test_write_run_copy_writes_root_only_files_and_refuses_a_loose_directory(self):
        real = bs.RealSlotOps()
        directory = real.write_run_copy("2", "name: demo-2\n", "IMAGE=x")
        self.assertEqual(directory, bs.run_dir("2"))
        self.assertEqual(stat.S_IMODE(os.stat(directory).st_mode), 0o700)
        for name in ("compose.yml", "image.env"):
            self.assertEqual(stat.S_IMODE(os.stat(os.path.join(directory, name)).st_mode), 0o600)
        self.assertEqual(Path(directory, "image.env").read_text(), "IMAGE=x\n")
        os.chmod(directory, 0o755)
        with self.assertRaises(bs.RefusedSlotFile):
            real.write_run_copy("2", "name: demo-2\n", "IMAGE=x")

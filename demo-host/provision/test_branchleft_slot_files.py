#!/usr/bin/env python3
"""Root's checks on the broker-written slot files (compose.yml, image.env).

The broker can write the slot directory, so root treats both files as
untrusted input. Each must be exactly the shape render-core writes for that
slot; every other shape is refused, one test per refused case. The accepted
shape is the golden slot-0 pair in slot-files.golden/demo-0.
"""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import branchleft_slot as bs
import render_colour_units as rcu

GOLDEN_DIR = Path(__file__).resolve().parent / "slot-files.golden" / "demo-0"
GOLDEN_COMPOSE = (GOLDEN_DIR / "compose.yml").read_text()
GOLDEN_IMAGE = (GOLDEN_DIR / "image.env").read_text()
DIGEST = "sha256:" + "a" * 64
URL = "https://k7mvalebrightq2w3e4r5.trypublicpress.co.uk"


def _replace_once(text: str, old: str, new: str) -> str:
    """Replaces the first occurrence: the golden repeats each service line in
    ghost-a and ghost-b, and a mutation under test is made in ghost-a."""
    if text.count(old) < 1:
        raise AssertionError(f"test setup: {old!r} does not occur")
    return text.replace(old, new, 1)


def _alias_read_only(text: str) -> str:
    """Defines an anchor on ghost-a's read_only and aliases it in ghost-b: both
    values are true, so the document is the expected one."""
    token = "read_only: true"
    if text.count(token) != 2:
        raise AssertionError("test setup: the golden must repeat read_only in both services")
    first = text.index(token)
    text = text[:first] + "read_only: &ro true" + text[first + len(token):]
    second = text.index(token)
    return text[:second] + "read_only: *ro" + text[second + len(token):]


class AcceptsTheRenderedShapeTests(unittest.TestCase):
    def test_accepts_the_golden_compose_for_slot_zero(self) -> None:
        text = bs.check_slot_compose(GOLDEN_COMPOSE, "0")
        self.assertIn("name: demo-0\n", text)

    def test_root_copy_is_rendered_by_root_not_copied_from_the_broker(self) -> None:
        # The copy is root's own serialisation of the checked document, so a
        # comment or spacing the broker added never reaches the unit.
        text = bs.check_slot_compose(GOLDEN_COMPOSE + "# extra\n", "0")
        self.assertNotIn("# extra", text)

    def test_accepts_the_golden_image_file(self) -> None:
        self.assertEqual(bs.check_slot_image(GOLDEN_IMAGE), f"IMAGE={bs.TENANT_IMAGE_REPOSITORY}@{DIGEST}")


class RefusedComposeTests(unittest.TestCase):
    def assertRefusedCompose(self, text: str, slot: str = "0") -> None:
        with self.assertRaises(bs.RefusedSlotFile):
            bs.check_slot_compose(text, slot)

    def test_refuses_privileged(self) -> None:
        self.assertRefusedCompose(
            _replace_once(GOLDEN_COMPOSE, "    init: true\n", "    init: true\n    privileged: true\n")
        )

    def test_refuses_writable_root_filesystem(self) -> None:
        self.assertRefusedCompose(_replace_once(GOLDEN_COMPOSE, "read_only: true", "read_only: false"))

    def test_refuses_root_user(self) -> None:
        self.assertRefusedCompose(GOLDEN_COMPOSE.replace("user: '30001:30001'", "user: '0:0'"))

    def test_refuses_added_capability(self) -> None:
        self.assertRefusedCompose(GOLDEN_COMPOSE.replace("- 'ALL'", "- 'NET_ADMIN'"))

    def test_refuses_host_network_mode(self) -> None:
        self.assertRefusedCompose(
            _replace_once(GOLDEN_COMPOSE, "    init: true\n", "    init: true\n    network_mode: host\n")
        )

    def test_refuses_host_bind_mount(self) -> None:
        self.assertRefusedCompose(
            _replace_once(GOLDEN_COMPOSE, "      - 'ghost-demo-30001-data:/data/demo-0'\n",
                          "      - '/:/host:rw'\n")
        )

    def test_refuses_docker_socket(self) -> None:
        self.assertRefusedCompose(
            _replace_once(GOLDEN_COMPOSE, "      - 'ghost-demo-30001-data:/data/demo-0'\n",
                          "      - '/var/run/docker.sock:/var/run/docker.sock'\n")
        )

    def test_refuses_published_port_on_all_interfaces(self) -> None:
        self.assertRefusedCompose(GOLDEN_COMPOSE.replace("127.0.0.1:9300:2368", "0.0.0.0:9300:2368"))

    def test_refuses_extra_environment_key(self) -> None:
        self.assertRefusedCompose(
            _replace_once(GOLDEN_COMPOSE, "      privacy__useUpdateCheck: false\n",
                          "      privacy__useUpdateCheck: false\n      LD_PRELOAD: '/tmp/x.so'\n")
        )

    def test_refuses_mutable_image_reference(self) -> None:
        self.assertRefusedCompose(GOLDEN_COMPOSE.replace("image: '${IMAGE}'", "image: 'ghost:latest'"))

    def test_refuses_a_service_name_other_than_the_slot(self) -> None:
        self.assertRefusedCompose(_replace_once(GOLDEN_COMPOSE, "name: 'demo-0'", "name: 'demo-1'"))

    def test_refuses_a_url_with_a_path(self) -> None:
        self.assertRefusedCompose(GOLDEN_COMPOSE.replace(URL, URL + "/x"))

    def test_refuses_a_mail_from_other_than_the_slots_own_local_part(self) -> None:
        self.assertRefusedCompose(
            _replace_once(GOLDEN_COMPOSE, "mail__from: 'demo-0@", "mail__from: 'postmaster@")
        )

    # The three YAML refusals below pass through the shape comparison: each
    # text resolves to exactly the expected document, so only the loader's
    # own refusal can make these red.

    def test_refuses_a_repeated_key_that_resolves_to_the_expected_value(self) -> None:
        self.assertRefusedCompose(
            _replace_once(GOLDEN_COMPOSE, "    init: true\n", "    init: true\n    init: true\n")
        )

    def test_refuses_an_alias_that_resolves_to_the_expected_value(self) -> None:
        self.assertRefusedCompose(_alias_read_only(GOLDEN_COMPOSE))

    def test_refuses_a_merge_key_that_resolves_to_the_expected_value(self) -> None:
        # Refused by PyYAML's own tag check, not by a document shape: the test names the refusal, not the mechanism.
        self.assertRefusedCompose(
            _replace_once(GOLDEN_COMPOSE, "    init: true\n", "    init: true\n    <<: {read_only: true}\n")
        )

    def test_refuses_an_extra_service(self) -> None:
        self.assertRefusedCompose(
            _replace_once(GOLDEN_COMPOSE, "networks:\n  branchleft-mail-30001:",
                          "  helper:\n    image: '${IMAGE}'\n    user: '0:0'\nnetworks:\n  branchleft-mail-30001:")
        )

    def test_refuses_an_extra_top_level_key(self) -> None:
        self.assertRefusedCompose(GOLDEN_COMPOSE + "x-extra: 1\n")

    def test_refuses_an_extra_external_volume(self) -> None:
        self.assertRefusedCompose(GOLDEN_COMPOSE + "  ghost-demo-0-extra:\n    external: true\n")

    def test_refuses_a_second_content_volume(self) -> None:
        # The content volume is named by the checked volumes block; a second
        # one with another slug is a different shape, not a choice to make.
        self.assertRefusedCompose(GOLDEN_COMPOSE + "  ghost-other-content:\n    external: true\n")

    def test_refuses_a_file_larger_than_the_bound(self) -> None:
        self.assertRefusedCompose(GOLDEN_COMPOSE + "#" * bs._COMPOSE_MAX_BYTES)

    def test_refuses_text_that_is_not_yaml(self) -> None:
        self.assertRefusedCompose("services: [\n")

    def test_refuses_a_document_that_is_not_a_mapping(self) -> None:
        self.assertRefusedCompose("- a\n- b\n")

    def test_refuses_a_slot_whose_name_does_not_match_the_compose(self) -> None:
        self.assertRefusedCompose(GOLDEN_COMPOSE, slot="3")


class RefusedImageTests(unittest.TestCase):
    def assertRefusedImage(self, text: str) -> None:
        with self.assertRaises(bs.RefusedSlotFile):
            bs.check_slot_image(text)

    def test_refuses_an_extra_variable(self) -> None:
        self.assertRefusedImage(GOLDEN_IMAGE + "LD_PRELOAD=/x.so\n")

    def test_refuses_a_tag_instead_of_a_digest(self) -> None:
        self.assertRefusedImage(f"IMAGE={bs.TENANT_IMAGE_REPOSITORY}:latest\n")

    def test_refuses_another_repository(self) -> None:
        self.assertRefusedImage(f"IMAGE=ghcr.io/example/other@{DIGEST}\n")

    def test_refuses_an_uppercase_digest(self) -> None:
        self.assertRefusedImage(f"IMAGE={bs.TENANT_IMAGE_REPOSITORY}@sha256:{'A' * 64}\n")

    def test_refuses_a_missing_name(self) -> None:
        self.assertRefusedImage(f"{bs.TENANT_IMAGE_REPOSITORY}@{DIGEST}\n")

    def test_refuses_trailing_space_after_the_digest(self) -> None:
        self.assertRefusedImage(GOLDEN_IMAGE.rstrip("\n") + " \n")

    def test_refuses_an_empty_file(self) -> None:
        self.assertRefusedImage("")


class RunCopyFilesystemTests(unittest.TestCase):
    """The run directory and the copy's temporary name, checked at open time."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.run_root = os.path.join(self._tmp.name, "run")
        os.makedirs(self.run_root)
        patch = mock.patch.object(bs, "RUN_ROOT", self.run_root)
        patch.start()
        self.addCleanup(patch.stop)

    def _run_dir(self) -> str:
        return os.path.join(self.run_root, "demo-2")

    def test_refuses_a_run_directory_owned_by_another_user(self) -> None:
        os.makedirs(self._run_dir(), mode=0o700)
        with mock.patch.object(bs.os, "geteuid", return_value=os.geteuid() + 1):
            with self.assertRaises(bs.RefusedSlotFile):
                bs.RealSlotOps().write_run_copy("2", "name: demo-2\n", "IMAGE=x")

    def test_refuses_a_run_directory_with_group_or_other_bits(self) -> None:
        os.makedirs(self._run_dir())
        os.chmod(self._run_dir(), 0o750)
        with self.assertRaises(bs.RefusedSlotFile):
            bs.RealSlotOps().write_run_copy("2", "name: demo-2\n", "IMAGE=x")

    def test_refuses_a_symlinked_run_directory(self) -> None:
        target = os.path.join(self._tmp.name, "elsewhere")
        os.makedirs(target, mode=0o700)
        os.symlink(target, self._run_dir())
        with self.assertRaises(bs.RefusedSlotFile):
            bs.RealSlotOps().write_run_copy("2", "name: demo-2\n", "IMAGE=x")
        self.assertEqual(os.listdir(target), [])

    def test_refuses_a_file_already_at_the_temporary_name(self) -> None:
        os.makedirs(self._run_dir(), mode=0o700)
        keep = os.path.join(self._run_dir(), ".new-" + "f" * 16)
        Path(keep).write_text("keep")
        path = os.path.join(self._run_dir(), "compose.yml")
        with mock.patch.object(bs.secrets, "token_hex", return_value="f" * 16):
            with self.assertRaises(OSError):
                bs._write_root_only_file(path, "NEW")
        self.assertEqual(Path(keep).read_text(), "keep")

    def test_refuses_a_symlink_at_the_temporary_name_without_following_it(self) -> None:
        os.makedirs(self._run_dir(), mode=0o700)
        victim = os.path.join(self._tmp.name, "victim")
        Path(victim).write_text("keep")
        os.symlink(victim, os.path.join(self._run_dir(), ".new-" + "f" * 16))
        path = os.path.join(self._run_dir(), "compose.yml")
        with mock.patch.object(bs.secrets, "token_hex", return_value="f" * 16):
            with self.assertRaises(OSError):
                bs._write_root_only_file(path, "NEW")
        self.assertEqual(Path(victim).read_text(), "keep")


class _SeedOps:
    """Broker files by (slot_dir, name); records what would be copied."""

    def __init__(self, files: dict[tuple[str, str], str]) -> None:
        self.files = files
        self.copies: dict[str, tuple[str, str]] = {}

    def read_slot_file(self, slot_dir: str, name: str) -> str | None:
        return self.files.get((slot_dir, name))

    def write_run_copy(self, slot: str, compose_text: str, image_line: str) -> str:
        self.copies[slot] = (compose_text, image_line)
        return bs.run_dir(slot)


def _slot_zero_files(compose: str = GOLDEN_COMPOSE) -> dict[tuple[str, str], str]:
    slot_dir = bs.SLOT_DIR.format(slot="0")
    return {(slot_dir, "compose.yml"): compose, (slot_dir, "image.env"): GOLDEN_IMAGE}


class SeedRunCopiesTests(unittest.TestCase):
    """The deploy seeds root's copies before the drop-ins change, so a colour
    already running has the working directory its stop needs."""

    def test_seeds_the_copy_of_a_slot_whose_files_pass_and_skips_empty_slots(self) -> None:
        ops = _SeedOps(_slot_zero_files())
        bs.seed_run_copies(ops)
        self.assertEqual(list(ops.copies), ["0"])
        self.assertIn("name: demo-0\n", ops.copies["0"][0])

    def test_a_slot_whose_compose_refuses_stops_the_seed(self) -> None:
        bad = GOLDEN_COMPOSE.replace("read_only: true", "read_only: false", 1)
        ops = _SeedOps(_slot_zero_files(bad))
        with self.assertRaises(bs.RefusedSlotFile):
            bs.seed_run_copies(ops)
        self.assertEqual(ops.copies, {})

    def test_install_writes_no_drop_in_when_a_slot_refuses(self) -> None:
        bad = GOLDEN_COMPOSE.replace("read_only: true", "read_only: false", 1)
        with tempfile.TemporaryDirectory() as root:
            with self.assertRaises(bs.RefusedSlotFile):
                rcu.install(root, ops=_SeedOps(_slot_zero_files(bad)))
            self.assertEqual(os.listdir(root), [])

    def test_install_seeds_then_writes_the_drop_ins(self) -> None:
        ops = _SeedOps(_slot_zero_files())
        with tempfile.TemporaryDirectory() as root, mock.patch.object(rcu, "_write") as write:
            paths = rcu.install(root, ops=ops)
        self.assertEqual(len(paths), 14)
        self.assertEqual(write.call_count, 14)
        self.assertIn("0", ops.copies)


if __name__ == "__main__":
    unittest.main()

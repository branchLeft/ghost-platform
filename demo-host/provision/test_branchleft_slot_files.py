#!/usr/bin/env python3
"""Root's checks on the broker-written slot files (compose.yml, image.env).

The broker can write the slot directory, so root treats both files as
untrusted input. Each must be exactly the shape render-core writes for that
slot; every other shape is refused, one test per refused case. The accepted
shapes are the demo golden pair in slot-files.golden/demo-0, the same with
no member or staff cap (slot-files.uncapped/demo-1, what a trial slot renders
on an estate with no caps), and for slot 0 the first lease's shape
(slot-files.golden/slot-0).
"""

from __future__ import annotations

import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import yaml

import branchleft_slot as bs
import demo_sidecar

# The environment keys render-core added after 0.11.0, Gravatar apart.
_LATER_KEYS = (
    "hostSettings__settingsOverrides__codeinjection_head:",
    "hostSettings__settingsOverrides__codeinjection_foot:",
    "hostSettings__settingsOverrides__portal_signup_terms_html:",
    "hostSettings__settingsOverrides__portal_signup_checkbox_required:",
    "BRANCHLEFT_DEMO_SLUG:",
    "sendWelcomeEmail:",
)


def _as_0_11(text: str) -> str:
    """A golden as render-core 0.11.0 wrote it: the later keys' lines removed,
    every other byte unchanged. A slot can still hold such a file."""
    return "".join(
        line for line in text.splitlines(keepends=True) if not line.strip().startswith(_LATER_KEYS)
    )


GOLDEN_DIR = Path(__file__).resolve().parent / "slot-files.golden" / "demo-0"
CURRENT_COMPOSE = (GOLDEN_DIR / "compose.yml").read_text()
GOLDEN_COMPOSE = _as_0_11(CURRENT_COMPOSE)
GOLDEN_IMAGE = (GOLDEN_DIR / "image.env").read_text()
# What render-core writes for a trial slot whose estate has no member or staff
# cap (`hostLimitsEnvironment` omits both keys): slot-files.uncapped/demo-1, the
# demo-1 golden with those two lines removed. Pinned by the broker's golden test.
CURRENT_UNCAPPED_COMPOSE = (
    Path(__file__).resolve().parent / "slot-files.uncapped" / "demo-1" / "compose.yml"
).read_text()
UNCAPPED_COMPOSE = _as_0_11(CURRENT_UNCAPPED_COMPOSE)
# What the owner's first lease renders (renderSlot0Descriptor: mail off, slot-0
# folder). Pinned by the same golden test as the demo golden.
CURRENT_SLOT_ZERO_COMPOSE = (
    Path(__file__).resolve().parent / "slot-files.golden" / "slot-0" / "compose.yml"
).read_text()
SLOT_ZERO_COMPOSE = _as_0_11(CURRENT_SLOT_ZERO_COMPOSE)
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


HERE = Path(__file__).resolve().parent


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

    def test_accepts_the_uncapped_compose_a_trial_slot_renders(self) -> None:
        text = bs.check_slot_compose(UNCAPPED_COMPOSE, "1")
        self.assertIn("name: demo-1\n", text)
        self.assertNotIn("hostSettings__limits__members__max", text)

    def test_accepts_the_compose_the_first_lease_renders_for_slot_zero(self) -> None:
        text = bs.check_slot_compose(SLOT_ZERO_COMPOSE, "0")
        self.assertIn("name: slot-0\n", text)
        self.assertNotIn("mail__transport", text)


def _render_core_0_13(text: str, slug: str) -> str:
    """The same document with exactly the five environment keys render-core
    0.13.0 adds to every demo service, with the values it writes: the two
    code-injection overrides empty, `BRANCHLEFT_DEMO_SLUG` the demo's own slug,
    and Gravatar and the welcome email off. Nothing else changes."""
    doc = bs._parse_slot_compose(text)
    for service in doc["services"].values():
        service["environment"].update(
            {
                "hostSettings__settingsOverrides__codeinjection_head": "",
                "hostSettings__settingsOverrides__codeinjection_foot": "",
                "BRANCHLEFT_DEMO_SLUG": slug,
                "privacy__useGravatar": False,
                "sendWelcomeEmail": False,
            }
        )
    return yaml.safe_dump(doc, default_flow_style=False, sort_keys=True)


def _with_environment(text: str, extra: dict[str, object]) -> str:
    doc = bs._parse_slot_compose(text)
    for service in doc["services"].values():
        service["environment"].update(extra)
    return yaml.safe_dump(doc, default_flow_style=False, sort_keys=True)


class CurrentRendererShapeTests(unittest.TestCase):
    """What the broker writes today, and the two mail trust variants of it."""

    CASES = (
        ("slot-files.golden", "demo-0", "0"),
        ("slot-files.golden", "slot-0", "0"),
        ("slot-files.uncapped", "demo-1", "1"),
    )
    ACCESS = "hostSettings__settingsOverrides__members_signup_access"
    TERMS = "hostSettings__settingsOverrides__portal_signup_terms_html"

    TRUSTED = {
        ACCESS: "invite",
        TERMS: "This is a trial site. It sends sign-up and sign-in emails; newsletters go only to the site's owner.",
    }
    UNTRUSTED_WORDS = (
        "This trial site only emails its owner, so you will not get a sign-up email. This is on purpose, not a fault."
    )

    def test_accepts_each_golden_and_its_trust_variants(self) -> None:
        for root, name, slot in self.CASES:
            text = (HERE / root / name / "compose.yml").read_text()
            for extra in ({}, self.TRUSTED, {self.TERMS: self.UNTRUSTED_WORDS}):
                with self.subTest(name=name, extra=extra):
                    bs.check_slot_compose(_with_environment(text, extra), slot)

    def test_refuses_open_sign_up_and_any_other_notice(self) -> None:
        text = (HERE / "slot-files.golden" / "demo-0" / "compose.yml").read_text()
        for extra in ({self.ACCESS: "all"}, {self.ACCESS: "invite"}, {self.TERMS: "anything else"}):
            with self.subTest(extra=extra), self.assertRaises(bs.RefusedSlotFile):
                bs.check_slot_compose(_with_environment(text, extra), "0")


class RenderCore013ShapeTests(unittest.TestCase):
    def test_accepts_the_render_core_0_13_compose_for_demo_0(self) -> None:
        text = bs.check_slot_compose(_render_core_0_13(GOLDEN_COMPOSE, "demo-0"), "0")
        self.assertIn("name: demo-0\n", text)

    def test_accepts_the_render_core_0_13_compose_for_slot_zero(self) -> None:
        text = bs.check_slot_compose(_render_core_0_13(SLOT_ZERO_COMPOSE, "slot-0"), "0")
        self.assertIn("name: slot-0\n", text)

    def test_accepts_the_render_core_0_13_uncapped_compose_for_demo_1(self) -> None:
        text = bs.check_slot_compose(_render_core_0_13(UNCAPPED_COMPOSE, "demo-1"), "1")
        self.assertIn("name: demo-1\n", text)

    def test_still_accepts_the_pre_0_13_golden_compose_for_demo_0(self) -> None:
        text = bs.check_slot_compose(GOLDEN_COMPOSE, "0")
        self.assertIn("name: demo-0\n", text)

    def test_accepts_the_compose_without_the_gravatar_key(self) -> None:
        text = GOLDEN_COMPOSE.replace("      privacy__useGravatar: false\n", "")
        self.assertIn("name: demo-0\n", bs.check_slot_compose(text, "0"))

    def test_refuses_the_gravatar_only_shape_with_gravatar_on(self) -> None:
        text = GOLDEN_COMPOSE.replace("privacy__useGravatar: false", "privacy__useGravatar: true", 1)
        with self.assertRaises(bs.RefusedSlotFile):
            bs.check_slot_compose(text, "0")

    def test_refuses_the_render_core_0_13_shape_with_a_wrong_slug(self) -> None:
        with self.assertRaises(bs.RefusedSlotFile):
            bs.check_slot_compose(_render_core_0_13(GOLDEN_COMPOSE, "demo-1"), "0")

    def test_refuses_the_render_core_0_13_shape_with_gravatar_on(self) -> None:
        text = _render_core_0_13(GOLDEN_COMPOSE, "demo-0").replace(
            "privacy__useGravatar: false", "privacy__useGravatar: true", 1
        )
        with self.assertRaises(bs.RefusedSlotFile):
            bs.check_slot_compose(text, "0")

    def test_refuses_the_render_core_0_13_shape_with_a_code_injection_head(self) -> None:
        text = _render_core_0_13(GOLDEN_COMPOSE, "demo-0").replace(
            "codeinjection_head: ''", "codeinjection_head: x", 1
        )
        with self.assertRaises(bs.RefusedSlotFile):
            bs.check_slot_compose(text, "0")

    def test_refuses_a_partial_set_of_the_five_new_keys(self) -> None:
        text = _render_core_0_13(GOLDEN_COMPOSE, "demo-0").replace(
            "sendWelcomeEmail: false\n", "", 1
        )
        with self.assertRaises(bs.RefusedSlotFile):
            bs.check_slot_compose(text, "0")

    def test_refuses_a_sixth_key_beside_the_five_new_keys(self) -> None:
        text = _render_core_0_13(GOLDEN_COMPOSE, "demo-0").replace(
            "privacy__useGravatar: false\n", "privacy__useGravatar: false\n      privacy__extra: false\n", 1
        )
        with self.assertRaises(bs.RefusedSlotFile):
            bs.check_slot_compose(text, "0")


class RenderCore015ShapeTests(unittest.TestCase):
    """The golden files are what the broker's pinned render-core writes today."""

    def assertRefused(self, text: str, slot: str = "0") -> None:
        with self.assertRaises(bs.RefusedSlotFile):
            bs.check_slot_compose(text, slot)

    def test_accepts_the_current_compose_for_demo_0(self) -> None:
        self.assertIn("portal_signup_terms_html", bs.check_slot_compose(CURRENT_COMPOSE, "0"))

    def test_accepts_the_current_compose_for_slot_zero(self) -> None:
        self.assertIn("name: slot-0\n", bs.check_slot_compose(CURRENT_SLOT_ZERO_COMPOSE, "0"))

    def test_accepts_the_current_uncapped_compose_for_demo_1(self) -> None:
        self.assertIn("name: demo-1\n", bs.check_slot_compose(CURRENT_UNCAPPED_COMPOSE, "1"))

    def test_refuses_another_sign_up_line(self) -> None:
        self.assertRefused(_replace_once(CURRENT_COMPOSE, "Only you can log in", "Anyone can log in"))

    def test_refuses_a_required_sign_up_checkbox(self) -> None:
        self.assertRefused(
            _replace_once(
                CURRENT_COMPOSE,
                "portal_signup_checkbox_required: false",
                "portal_signup_checkbox_required: true",
            )
        )

    def test_refuses_one_sign_up_key_without_the_other(self) -> None:
        doc = bs._parse_slot_compose(CURRENT_COMPOSE)
        for service in doc["services"].values():
            del service["environment"]["hostSettings__settingsOverrides__portal_signup_terms_html"]
        self.assertRefused(yaml.safe_dump(doc))

    def test_refuses_the_sign_up_keys_without_the_0_13_keys(self) -> None:
        doc = bs._parse_slot_compose(CURRENT_COMPOSE)
        for service in doc["services"].values():
            del service["environment"]["sendWelcomeEmail"]
        self.assertRefused(yaml.safe_dump(doc))

    def test_accepts_the_trusted_pictures_key_on_the_0_15_shape(self) -> None:
        text = bs.check_slot_compose(_with_trusted_pictures(CURRENT_COMPOSE), "0")
        self.assertIn("storage__images__verdictSource: trusted-pictures", text)

    def test_accepts_the_trusted_pictures_key_on_the_slot_zero_shape(self) -> None:
        text = bs.check_slot_compose(_with_trusted_pictures(CURRENT_SLOT_ZERO_COMPOSE), "0")
        self.assertIn("storage__images__verdictSource: trusted-pictures", text)

    def test_accepts_the_trusted_pictures_key_on_the_uncapped_shape(self) -> None:
        text = bs.check_slot_compose(_with_trusted_pictures(CURRENT_UNCAPPED_COMPOSE), "1")
        self.assertIn("storage__images__verdictSource: trusted-pictures", text)

    def test_refuses_another_value_of_the_images_verdict_key(self) -> None:
        self.assertRefused(
            _replace_once(
                _with_trusted_pictures(CURRENT_COMPOSE),
                "storage__images__verdictSource: trusted-pictures",
                "storage__images__verdictSource: production",
            )
        )

    def test_refuses_the_verdict_key_on_media_or_files(self) -> None:
        doc = bs._parse_slot_compose(_with_trusted_pictures(CURRENT_COMPOSE))
        for service in doc["services"].values():
            service["environment"]["storage__media__verdictSource"] = "trusted-pictures"
        self.assertRefused(yaml.safe_dump(doc))

    def test_refuses_the_trusted_pictures_key_without_the_sign_up_keys(self) -> None:
        doc = bs._parse_slot_compose(_render_core_0_13(GOLDEN_COMPOSE, "demo-0"))
        for service in doc["services"].values():
            service["environment"]["storage__images__verdictSource"] = "trusted-pictures"
        self.assertRefused(yaml.safe_dump(doc))


def _with_trusted_pictures(text: str) -> str:
    """The same document with only `storage__images__verdictSource` added to
    each service: the one key render-core 0.16.0 writes for a trusted-pictures
    demo, beside the 0.15.0 set."""
    doc = bs._parse_slot_compose(text)
    for service in doc["services"].values():
        service["environment"]["storage__images__verdictSource"] = "trusted-pictures"
    return yaml.safe_dump(doc, default_flow_style=False, sort_keys=True)


class RefusedComposeTests(unittest.TestCase):
    def assertRefusedCompose(self, text: str, slot: str = "0") -> None:
        with self.assertRaises(bs.RefusedSlotFile):
            bs.check_slot_compose(text, slot)

    def test_refuses_a_member_cap_without_a_staff_cap_on_the_uncapped_shape(self) -> None:
        self.assertRefusedCompose(
            _replace_once(UNCAPPED_COMPOSE, "      BRANCHLEFT_ALLOW_LOCAL_STORAGE: true\n",
                          "      BRANCHLEFT_ALLOW_LOCAL_STORAGE: true\n"
                          "      hostSettings__limits__members__max: 50\n"),
            slot="1",
        )

    def test_refuses_a_staff_cap_without_a_member_cap_on_the_uncapped_shape(self) -> None:
        self.assertRefusedCompose(
            _replace_once(UNCAPPED_COMPOSE, "      BRANCHLEFT_ALLOW_LOCAL_STORAGE: true\n",
                          "      BRANCHLEFT_ALLOW_LOCAL_STORAGE: true\n"
                          "      hostSettings__limits__staff__max: 1\n"),
            slot="1",
        )

    def test_refuses_an_uncapped_compose_under_another_slot(self) -> None:
        self.assertRefusedCompose(UNCAPPED_COMPOSE, slot="2")

    def test_refuses_mail_enabled_on_the_slot_zero_shape(self) -> None:
        self.assertRefusedCompose(
            _replace_once(SLOT_ZERO_COMPOSE, "      mail__from: 'demo-0@trypublicpress.co.uk'\n",
                          "      mail__from: 'demo-0@trypublicpress.co.uk'\n"
                          "      mail__transport: 'SMTP'\n"),
        )

    def test_refuses_a_member_cap_on_the_slot_zero_shape(self) -> None:
        self.assertRefusedCompose(
            _replace_once(SLOT_ZERO_COMPOSE, "      mail__from: 'demo-0@trypublicpress.co.uk'\n",
                          "      mail__from: 'demo-0@trypublicpress.co.uk'\n"
                          "      hostSettings__limits__members__max: 50\n"),
        )

    def test_refuses_the_slot_zero_shape_under_another_slot(self) -> None:
        self.assertRefusedCompose(SLOT_ZERO_COMPOSE, slot="1")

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


class _Docker:
    """A `subprocess.run` double: `running` maps a container id to its Compose
    project. `systemctl stop` reports success and stops nothing, which is a
    colour whose unit stop commands never ran."""

    def __init__(self, running: dict[str, str], data_file: str) -> None:
        self.running = running
        self.data_file = data_file
        self.stopped: list[str] = []
        self.data_present_at_stop: list[bool] = []
        self.ignores_stop = False
        self.fails: str | None = None
        self.listing: str | None = None

    def __call__(self, argv: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        verb = argv[1] if argv[0] == "docker" else argv[0]
        if verb == self.fails:
            if kwargs.get("check"):
                raise subprocess.CalledProcessError(1, argv)
            return subprocess.CompletedProcess(argv, 1, stdout="")
        out = ""
        if verb == "ps":
            project = argv[-1].removeprefix("label=com.docker.compose.project=")
            ids = [each for each, owner in self.running.items() if owner == project]
            out = self.listing if self.listing is not None else "".join(f"{each}\n" for each in ids)
        elif verb == "stop":
            self.stopped.append(argv[2])
            self.data_present_at_stop.append(os.path.exists(self.data_file))
            if not self.ignores_stop:
                del self.running[argv[2]]
        return subprocess.CompletedProcess(argv, 0, stdout=out)


GHOST_ID = "c" * 64


class ResetStopsRunningContainersTests(unittest.TestCase):
    """A reset never wipes under a running container, whatever the colour units
    reported. No run copy exists in any of these: the colour was running before
    root kept one."""

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = tmp.name
        volumes = Path(root) / "volumes"
        data = volumes / bs._data_volume_name("1") / "_data"
        data.mkdir(parents=True)
        self.data_file = data / "ghost.db"
        self.data_file.write_text("tenant")
        for name, value in (
            ("LOCK_DIR", root),
            ("SLOT_DIR", os.path.join(root, "demo-{slot}")),
            ("ETC_DIR", root),
            ("RUN_ROOT", os.path.join(root, "run")),
            ("DOCKER_VOLUME_ROOT", volumes),
            ("OCCUPANCY_DIR", os.path.join(root, "occupancy")),
        ):
            patch = mock.patch.object(bs, name, value)
            patch.start()
            self.addCleanup(patch.stop)

    def reset(self, docker: _Docker) -> None:
        with mock.patch("branchleft_slot.subprocess.run", docker):
            bs.perform(bs.ResetInvocation(slot="1"), bs.RealSlotOps())

    def assertRefusedWithDataKept(self, docker: _Docker, error: type[Exception]) -> None:
        with self.assertRaises(error):
            self.reset(docker)
        self.assertEqual(self.data_file.read_text(), "tenant")

    def test_a_running_colour_is_stopped_before_its_data_is_wiped(self) -> None:
        docker = _Docker({GHOST_ID: "demo-1"}, str(self.data_file))
        self.reset(docker)
        self.assertEqual(docker.stopped, [GHOST_ID])
        self.assertEqual(docker.data_present_at_stop, [True])
        self.assertFalse(self.data_file.exists())

    def test_the_slot_project_name_is_looked_at_too(self) -> None:
        docker = _Docker({GHOST_ID: "slot-1"}, str(self.data_file))
        self.reset(docker)
        self.assertEqual(docker.stopped, [GHOST_ID])

    def test_another_slots_container_is_left_alone(self) -> None:
        docker = _Docker({GHOST_ID: "demo-2"}, str(self.data_file))
        self.reset(docker)
        self.assertEqual(docker.stopped, [])

    def test_a_container_still_running_after_the_stop_refuses(self) -> None:
        docker = _Docker({GHOST_ID: "demo-1"}, str(self.data_file))
        docker.ignores_stop = True
        self.assertRefusedWithDataKept(docker, bs.GhostStillRunning)

    def test_a_failed_container_stop_refuses(self) -> None:
        docker = _Docker({GHOST_ID: "demo-1"}, str(self.data_file))
        docker.fails = "stop"
        self.assertRefusedWithDataKept(docker, subprocess.CalledProcessError)

    def test_a_failed_listing_is_not_read_as_nothing_running(self) -> None:
        docker = _Docker({GHOST_ID: "demo-1"}, str(self.data_file))
        docker.fails = "ps"
        self.assertRefusedWithDataKept(docker, subprocess.CalledProcessError)

    def test_a_listing_that_is_not_ids_refuses(self) -> None:
        docker = _Docker({}, str(self.data_file))
        docker.listing = "--help\n"
        self.assertRefusedWithDataKept(docker, bs.GhostStillRunning)

    def test_the_project_names_and_label_are_the_sidecars(self) -> None:
        self.assertEqual(bs.COMPOSE_PROJECT_LABEL, demo_sidecar.COMPOSE_PROJECT_LABEL)
        for slot in bs.SLOT_NAMES:
            self.assertEqual(bs._slot_compose_projects(slot), demo_sidecar.compose_projects(slot))


if __name__ == "__main__":
    unittest.main()

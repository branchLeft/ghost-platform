#!/usr/bin/env python3
"""Root's checks on the broker-written slot files (compose.yml, image.env).

The broker can write the slot directory, so root treats both files as
untrusted input. Each must be exactly the shape render-core writes for that
slot; every other shape is refused, one test per refused case. The accepted
shape is the golden slot-0 pair in slot-files.golden/demo-0.
"""

from __future__ import annotations

import unittest
from pathlib import Path

import branchleft_slot as bs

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

    def test_refuses_a_duplicate_key(self) -> None:
        self.assertRefusedCompose(
            _replace_once(GOLDEN_COMPOSE, "    init: true\n", "    init: true\n    init: false\n")
        )

    def test_refuses_an_alias(self) -> None:
        self.assertRefusedCompose(
            _replace_once(GOLDEN_COMPOSE, "    init: true\n", "    init: &i true\n    x-again: *i\n")
        )

    def test_refuses_a_merge_key(self) -> None:
        self.assertRefusedCompose(
            _replace_once(GOLDEN_COMPOSE, "    init: true\n", "    init: true\n    <<: {privileged: true}\n")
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


if __name__ == "__main__":
    unittest.main()

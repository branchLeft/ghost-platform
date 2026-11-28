"""The promotion trigger's input derivation: a Ghost pin change, and nothing else, is a release.

Run: python3 -m unittest discover -s scripts -p 'test_derive_promotion_inputs.py'
"""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from typing import Mapping, Tuple

import derive_promotion_inputs as derive

SHA = "a" * 40
IMAGE = "ghcr.io/example/tenant"
DIGEST = "sha256:" + "b" * 64
PIN_OLD = "FROM ghost:6.77.0-alpine@sha256:" + "1" * 64
PIN_NEW = "FROM ghost:6.78.0-alpine@sha256:" + "2" * 64
PIN_NEW_OTHER_DIGEST = "FROM ghost:6.78.0-alpine@sha256:" + "3" * 64


def dockerfile(pin: str) -> str:
    return f"# header\n{pin}\nRUN true\n"


def reader(head: str, parent: str) -> derive.ReadFile:
    def read(revision: str, path: str) -> str:
        if path != "Dockerfile":
            raise derive.DeriveError("unexpected path")
        return head if not revision.endswith("^") else parent

    return read


def registry(digest: str = DIGEST, token_status: int = 200, head_status: int = 200) -> derive.Http:
    def http(method: str, url: str, headers: Mapping[str, str]) -> Tuple[int, Mapping[str, str], bytes]:
        if "/token" in url:
            return token_status, {}, b'{"token":"t0k"}'
        assert method == "HEAD" and url.endswith(f"/manifests/{SHA}"), url
        assert headers["Authorization"] == "Bearer t0k"
        return head_status, {"docker-content-digest": digest}, b""

    return http


class PinTests(unittest.TestCase):
    def test_reads_the_plain_release_tag(self) -> None:
        self.assertEqual(derive.ghost_pin(dockerfile(PIN_NEW)), "v6.78.0")

    def test_refuses_no_pin_two_pins_and_an_unpinned_reference(self) -> None:
        for bad in [
            "RUN true\n",
            f"{PIN_OLD}\n{PIN_NEW}\n",
            "FROM ghost:6.78.0-alpine\n",
            "FROM ghost:latest@sha256:" + "1" * 64 + "\n",
            "FROM ghost:6.78.0-alpine@sha256:" + "1" * 64 + " AS base\n",
        ]:
            with self.subTest(bad=bad), self.assertRaises(derive.DeriveError):
                derive.ghost_pin(bad)


class DeriveTests(unittest.TestCase):
    def test_a_changed_pin_is_a_release(self) -> None:
        self.assertEqual(derive.derive(dockerfile(PIN_NEW), dockerfile(PIN_OLD)), ("v6.77.0", "v6.78.0"))

    def test_the_same_pin_is_not_a_release_even_when_the_digest_moved(self) -> None:
        self.assertIsNone(derive.derive(dockerfile(PIN_NEW), dockerfile(PIN_NEW_OTHER_DIGEST)))

    def test_an_unreadable_pin_on_either_side_raises_rather_than_skipping(self) -> None:
        with self.assertRaises(derive.DeriveError):
            derive.derive("nothing\n", dockerfile(PIN_OLD))
        with self.assertRaises(derive.DeriveError):
            derive.derive(dockerfile(PIN_NEW), "nothing\n")


class RegistryTests(unittest.TestCase):
    def test_reads_the_digest_of_the_commits_tag(self) -> None:
        self.assertEqual(derive.registry_digest(IMAGE, SHA, registry()), DIGEST)

    def test_refuses_a_malformed_or_missing_digest_and_a_failed_read(self) -> None:
        for http in [
            registry(digest="sha256:abc"),
            registry(digest=""),
            registry(head_status=404),
            registry(token_status=401),
        ]:
            with self.subTest(), self.assertRaises(derive.DeriveError):
                derive.registry_digest(IMAGE, SHA, http)

    def test_refuses_an_image_that_is_not_on_ghcr(self) -> None:
        with self.assertRaises(derive.DeriveError):
            derive.registry_digest("example.com/o/n", SHA, registry())


class OutputTests(unittest.TestCase):
    def test_a_release_names_digest_version_and_from_version(self) -> None:
        got = derive.outputs(SHA, IMAGE, reader(dockerfile(PIN_NEW), dockerfile(PIN_OLD)), registry())
        self.assertEqual(
            got,
            {"promote": "true", "image-digest": DIGEST, "version": "v6.78.0", "from-version": "v6.77.0"},
        )

    def test_no_pin_change_reads_no_registry(self) -> None:
        def no_http(method: str, url: str, headers: Mapping[str, str]) -> Tuple[int, Mapping[str, str], bytes]:
            raise AssertionError("the registry must not be read")

        got = derive.outputs(SHA, IMAGE, reader(dockerfile(PIN_NEW), dockerfile(PIN_NEW)), no_http)
        self.assertEqual(got, {"promote": "false"})

    def test_refuses_a_commit_that_is_not_a_full_sha(self) -> None:
        for bad in ["main", "A" * 40, "a" * 39, SHA + "\n"]:
            with self.subTest(bad=bad), self.assertRaises(derive.DeriveError):
                derive.outputs(bad, IMAGE, reader(dockerfile(PIN_NEW), dockerfile(PIN_OLD)), registry())


class CliTests(unittest.TestCase):
    def run_main(self, head: str, parent: str, http: derive.Http) -> Tuple[int, str]:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "out"
            code = derive.main(
                ["--sha", SHA, "--image", IMAGE, "--output", str(out)], reader(head, parent), http
            )
            return code, out.read_text(encoding="utf-8") if out.exists() else ""

    def test_writes_github_output_lines(self) -> None:
        code, text = self.run_main(dockerfile(PIN_NEW), dockerfile(PIN_OLD), registry())
        self.assertEqual(code, 0)
        self.assertEqual(
            text, f"promote=true\nimage-digest={DIGEST}\nversion=v6.78.0\nfrom-version=v6.77.0\n"
        )

    def test_a_failure_exits_one_and_writes_nothing(self) -> None:
        code, text = self.run_main(dockerfile(PIN_NEW), dockerfile(PIN_OLD), registry(head_status=404))
        self.assertEqual((code, text), (1, ""))


if __name__ == "__main__":
    unittest.main()

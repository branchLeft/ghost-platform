"""The promotion trigger's input derivation: a Ghost pin change, and nothing else, is a release.

Run: python3 -m unittest discover -s scripts -p 'test_derive_promotion_inputs.py'
"""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from typing import Any, List, Mapping, Optional, Tuple

import derive_promotion_inputs as derive

SHA = "a" * 40
IMAGE = "ghcr.io/example/tenant"
REPO = "example/platform"
DIGEST = "sha256:" + "b" * 64
PIN_OLD = "FROM ghost:6.77.0-alpine@sha256:" + "1" * 64
PIN_NEW = "FROM ghost:6.78.0-alpine@sha256:" + "2" * 64
PIN_NEW_OTHER_DIGEST = "FROM ghost:6.78.0-alpine@sha256:" + "3" * 64
TAG_A = "promotion-" + "a" * 64
TAG_B = "promotion-" + "b" * 64


def dockerfile(pin: str) -> str:
    return f"# header\n{pin}\nRUN true\n"


def reader(head: str, parent: str) -> derive.ReadFile:
    def read(revision: str, path: str) -> str:
        if path != "Dockerfile":
            raise derive.DeriveError("unexpected path")
        return head if not revision.endswith("^") else parent

    return read


def release(tag: str, published: str, **overrides: Any) -> Mapping[str, Any]:
    return {"tag_name": tag, "draft": False, "prerelease": False, "published_at": published, **overrides}


class World:
    """The three public reads: the release listing, a predicate asset and the registry."""

    def __init__(
        self,
        releases: Optional[List[Mapping[str, Any]]] = None,
        versions: Optional[Mapping[str, str]] = None,
        digest: str = DIGEST,
        token_status: int = 200,
        head_status: int = 200,
        listing_status: int = 200,
        asset_status: int = 200,
        listing_body: Optional[bytes] = None,
    ) -> None:
        self.releases = releases if releases is not None else []
        self.versions = versions or {}
        self.digest = digest
        self.token_status = token_status
        self.head_status = head_status
        self.listing_status = listing_status
        self.asset_status = asset_status
        self.listing_body = listing_body
        self.urls: List[str] = []

    def __call__(self, method: str, url: str, headers: Mapping[str, str]) -> Tuple[int, Mapping[str, str], bytes]:
        self.urls.append(url)
        if url.startswith("https://api.github.com/"):
            body = self.listing_body if self.listing_body is not None else json.dumps(self.releases).encode()
            return self.listing_status, {}, body
        if url.startswith("https://github.com/"):
            tag = url.split("/download/")[1].split("/")[0]
            version = self.versions.get(tag, "v6.77.0")
            return self.asset_status, {}, json.dumps({"version": version}).encode()
        if "/token" in url:
            return self.token_status, {}, b'{"token":"t0k"}'
        assert method == "HEAD" and url.endswith(f"/manifests/{SHA}"), url
        assert headers["Authorization"] == "Bearer t0k"
        return self.head_status, {"docker-content-digest": self.digest}, b""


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


class LastPromotedTests(unittest.TestCase):
    def test_none_when_nothing_was_ever_published(self) -> None:
        self.assertIsNone(derive.last_promoted_version(REPO, World()))

    def test_other_releases_drafts_and_prereleases_are_not_candidates(self) -> None:
        world = World(
            releases=[
                release("ring-controller-v0.1.1", "2026-11-28T10:00:00Z"),
                release(TAG_B, "2026-11-27T10:00:00Z", draft=True),
                release(TAG_B, "2026-11-26T10:00:00Z", prerelease=True),
            ]
        )
        self.assertIsNone(derive.last_promoted_version(REPO, world))

    def test_reads_the_version_of_the_newest_candidate_only(self) -> None:
        world = World(
            releases=[release(TAG_A, "2026-11-20T10:00:00Z"), release(TAG_B, "2026-11-25T10:00:00Z")],
            versions={TAG_A: "v6.70.0", TAG_B: "v6.77.0"},
        )
        self.assertEqual(derive.last_promoted_version(REPO, world), "v6.77.0")
        self.assertEqual(len([u for u in world.urls if "/download/" in u]), 1)

    def test_an_unreadable_baseline_raises_and_is_never_read_as_nothing_promoted(self) -> None:
        good = [release(TAG_A, "2026-11-20T10:00:00Z")]
        for world in [
            World(listing_status=403),
            World(listing_body=b"not json"),
            World(listing_body=b"{}"),
            World(listing_body=b"[{}]"),
            World(releases=[release(TAG_A, "")]),
            World(releases=good, asset_status=404),
            World(releases=good, versions={TAG_A: "latest"}),
        ]:
            with self.subTest(), self.assertRaises(derive.DeriveError):
                derive.last_promoted_version(REPO, world)

    def test_refuses_a_repository_that_is_not_owner_name(self) -> None:
        with self.assertRaises(derive.DeriveError):
            derive.last_promoted_version("not a repo", World())


class RegistryTests(unittest.TestCase):
    def test_reads_the_digest_of_the_commits_tag(self) -> None:
        self.assertEqual(derive.registry_digest(IMAGE, SHA, World()), DIGEST)

    def test_refuses_a_malformed_or_missing_digest_and_a_failed_read(self) -> None:
        for world in [World(digest="sha256:abc"), World(digest=""), World(head_status=404), World(token_status=401)]:
            with self.subTest(), self.assertRaises(derive.DeriveError):
                derive.registry_digest(IMAGE, SHA, world)

    def test_refuses_an_image_that_is_not_on_ghcr(self) -> None:
        with self.assertRaises(derive.DeriveError):
            derive.registry_digest("example.com/o/n", SHA, World())


class OutputTests(unittest.TestCase):
    def go(self, head: str, parent: str, world: World) -> Mapping[str, str]:
        return derive.outputs(SHA, IMAGE, REPO, reader(head, parent), world)

    def test_a_pin_newer_than_the_last_promoted_release_names_digest_version_and_from_version(self) -> None:
        world = World(releases=[release(TAG_A, "2026-11-20T10:00:00Z")], versions={TAG_A: "v6.77.0"})
        self.assertEqual(
            self.go(dockerfile(PIN_NEW), dockerfile(PIN_NEW), world),
            {"promote": "true", "image-digest": DIGEST, "version": "v6.78.0", "from-version": "v6.77.0"},
        )

    def test_a_missed_pin_change_is_still_promoted_by_a_later_commit(self) -> None:
        # The pin-change commit's push run was cancelled: this commit's parent already holds the new pin.
        world = World(releases=[release(TAG_A, "2026-11-20T10:00:00Z")], versions={TAG_A: "v6.77.0"})
        got = self.go(dockerfile(PIN_NEW), dockerfile(PIN_NEW), world)
        self.assertEqual(got["promote"], "true")
        self.assertEqual(got["from-version"], "v6.77.0")

    def test_the_pin_already_promoted_is_not_a_release_and_reads_no_registry(self) -> None:
        world = World(releases=[release(TAG_A, "2026-11-20T10:00:00Z")], versions={TAG_A: "v6.78.0"})
        self.assertEqual(self.go(dockerfile(PIN_NEW), dockerfile(PIN_OLD), world), {"promote": "false"})
        self.assertFalse([u for u in world.urls if "ghcr.io" in u])

    def test_with_nothing_ever_promoted_the_parents_pin_is_the_baseline(self) -> None:
        self.assertEqual(
            self.go(dockerfile(PIN_NEW), dockerfile(PIN_OLD), World())["from-version"], "v6.77.0"
        )
        self.assertEqual(self.go(dockerfile(PIN_NEW), dockerfile(PIN_NEW), World()), {"promote": "false"})

    def test_refuses_a_commit_that_is_not_a_full_sha(self) -> None:
        for bad in ["main", "A" * 40, "a" * 39, SHA + "\n"]:
            with self.subTest(bad=bad), self.assertRaises(derive.DeriveError):
                derive.outputs(bad, IMAGE, REPO, reader(dockerfile(PIN_NEW), dockerfile(PIN_OLD)), World())


class CliTests(unittest.TestCase):
    def run_main(self, head: str, parent: str, world: World) -> Tuple[int, str]:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "out"
            code = derive.main(
                ["--sha", SHA, "--image", IMAGE, "--repo", REPO, "--output", str(out)],
                reader(head, parent),
                world,
            )
            return code, out.read_text(encoding="utf-8") if out.exists() else ""

    def test_writes_github_output_lines(self) -> None:
        code, text = self.run_main(dockerfile(PIN_NEW), dockerfile(PIN_OLD), World())
        self.assertEqual(code, 0)
        self.assertEqual(
            text, f"promote=true\nimage-digest={DIGEST}\nversion=v6.78.0\nfrom-version=v6.77.0\n"
        )

    def test_a_failure_exits_one_and_writes_nothing(self) -> None:
        code, text = self.run_main(dockerfile(PIN_NEW), dockerfile(PIN_OLD), World(head_status=404))
        self.assertEqual((code, text), (1, ""))

    def test_an_unreadable_baseline_exits_one_and_writes_nothing(self) -> None:
        code, text = self.run_main(dockerfile(PIN_NEW), dockerfile(PIN_OLD), World(listing_status=500))
        self.assertEqual((code, text), (1, ""))


if __name__ == "__main__":
    unittest.main()

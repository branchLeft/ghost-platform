"""Tests for probe_private_packages.py, against a fake registry (no network).

Run: python3 -m unittest discover -s scripts -p 'test_probe_private_packages.py' -v
"""

from __future__ import annotations

import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import probe_private_packages as probe

REPO_ROOT = Path(__file__).resolve().parent.parent
REAL_IMAGES = REPO_ROOT / ".github" / "image-mirror" / "images.json"
REAL_LIST = REPO_ROOT / ".github" / "image-mirror" / "private-packages.json"
CONTROL = "branchleft/ghost-tenant"
MIRROR_GHOST = "branchleft/mirror-private2/ghost"
LEGACY_GHOST = "branchleft/mirror/ghost"
# The namespace the mirror wrote to before mirror-private2: published public by
# mistake, informational only, never a failure.
RETIRED_PRIVATE_GHOST = "branchleft/mirror-private/ghost"
DERIVED_RECOVERY = "branchleft/db-recovery"
REAL_REGISTER = REPO_ROOT / "registers" / "packages.json"
# A made-up owner-level private package. The tests write their own listing that
# names it; the real list is never used as the example of an owner_private entry.
EXAMPLE_PATH = "priv/example"
EXAMPLE = "branchleft/" + EXAMPLE_PATH


def real_private_repos() -> set[str]:
    """Every repo the real lists say must be non-public, built from the files."""
    images = json.loads(REAL_IMAGES.read_text())
    private = json.loads(REAL_LIST.read_text())
    prefix = images["registry"].split("/", 1)[1]
    repos = {f"{prefix}/{name}" for name in private["mirror"]}
    repos |= {f"branchleft/{name}" for name in private["derived"]}
    repos |= {f"branchleft/{path}" for path in private.get("owner_private", [])}
    return repos


def real_legacy_repos() -> set[str]:
    images = json.loads(REAL_IMAGES.read_text())
    return {f"branchleft/mirror/{entry['name']}" for entry in images["images"]}


def real_retired_private_repos() -> set[str]:
    private = json.loads(REAL_LIST.read_text())
    return {f"branchleft/mirror-private/{name}" for name in private["retired_private"]}


def scope_repo(path: str) -> str:
    scope = parse_qs(urlsplit(path).query)["scope"][0]
    return scope[len("repository:") : -len(":pull")]


def unlisted_private_priv(register_path: Path, list_path: Path) -> set[str]:
    """Private packages under priv/ on the register that the list does not probe."""
    register = json.loads(register_path.read_text())
    registered = {
        entry["name"]
        for entry in register["packages"]
        if entry["name"].startswith("priv/") and entry["visibility"] == "private"
    }
    listed = set(json.loads(list_path.read_text()).get("owner_private", []))
    return registered - listed


def example_listing(tmp: Path) -> Path:
    """The real list with one made-up owner_private package, written by the test."""
    data = json.loads(REAL_LIST.read_text())
    data["owner_private"] = [EXAMPLE_PATH]
    path = tmp / "private.json"
    path.write_text(json.dumps(data))
    return path


class FakeRegistry:
    """Answers like GHCR does to an anonymous caller, by the package's state.

    A repo in `served` is public: the token request answers 200 and the tags list
    to that token. A repo in `existing` is there but not public: the token request
    answers 401. Any other repo does not exist: the token request answers 403,
    which is what GHCR says for a namespace that holds nothing. A repo in
    `token_500` fails the token request. A repo in `raising` raises on the tags
    request.
    """

    def __init__(
        self,
        served: set[str],
        existing: set[str] | None = None,
        token_500: set[str] | None = None,
        raising: set[str] | None = None,
    ) -> None:
        self.served = served
        self.existing = real_private_repos() if existing is None else existing
        self.token_500 = token_500 or set()
        self.raising = raising or set()
        self.calls: list[tuple[str, dict[str, str]]] = []

    def get(self, host: str, path: str, headers: dict[str, str]) -> tuple[int, bytes]:
        self.calls.append((path, dict(headers)))
        if path.startswith("/token?"):
            scope = parse_qs(urlsplit(path).query)["scope"][0]
            repo = scope[len("repository:") : -len(":pull")]
            if repo in self.token_500:
                return 500, b""
            if repo in self.served:
                return 200, json.dumps({"token": "anon-" + repo}).encode()
            if repo in self.existing:
                return 401, b'{"errors":[]}'
            return 403, b'{"errors":[]}'
        repo = path[len("/v2/") : -len("/tags/list")]
        if repo in self.raising:
            raise OSError("connection reset")
        if headers.get("Authorization") != "Bearer anon-" + repo:
            return 401, b'{"errors":[]}'
        if repo in self.served:
            return 200, b'{"tags":["latest"]}'
        return 404, b'{"errors":[]}'


def run_probe(images: Path, listing: Path, registry: FakeRegistry) -> tuple[int, str]:
    out = io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
        code = probe.run(images, listing, registry)
    return code, out.getvalue()


class RealFilesTest(unittest.TestCase):
    def test_green_when_private_refused_and_control_served(self) -> None:
        registry = FakeRegistry(served={CONTROL})
        code, out = run_probe(REAL_IMAGES, REAL_LIST, registry)
        self.assertEqual(code, 0, out)
        self.assertIn("PRIVATE PROBE OK", out)
        self.assertIn("CONTROL served branchleft/ghost-tenant", out)

    def test_red_when_a_private_package_is_served(self) -> None:
        # Sabotage: the mirror-private package is made readable to anyone.
        registry = FakeRegistry(served={CONTROL, MIRROR_GHOST})
        code, out = run_probe(REAL_IMAGES, REAL_LIST, registry)
        self.assertEqual(code, 1, out)
        self.assertIn(f"served {MIRROR_GHOST}", out)
        self.assertIn("PRIVATE PROBE FAILED", out)

    def test_red_when_the_example_owner_package_is_served(self) -> None:
        # Sabotage: the owner-level private package is made readable to anyone.
        with tempfile.TemporaryDirectory() as raw:
            listing = example_listing(Path(raw))
            existing = real_private_repos() | {EXAMPLE}
            registry = FakeRegistry(served={CONTROL, EXAMPLE}, existing=existing)
            code, out = run_probe(REAL_IMAGES, listing, registry)
        self.assertEqual(code, 1, out)
        self.assertIn(f"served {EXAMPLE}", out)
        self.assertIn(f"[{EXAMPLE!r}]", out)
        self.assertIn("PRIVATE PROBE FAILED", out)

    def test_red_when_the_example_owner_package_is_missing(self) -> None:
        # 403 from a namespace that holds nothing is not a refusal.
        with tempfile.TemporaryDirectory() as raw:
            listing = example_listing(Path(raw))
            registry = FakeRegistry(served={CONTROL}, existing=real_private_repos())
            code, out = run_probe(REAL_IMAGES, listing, registry)
        self.assertEqual(code, 1, out)
        self.assertIn(f"missing {EXAMPLE}", out)

    def test_green_when_the_example_owner_package_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            listing = example_listing(Path(raw))
            registry = FakeRegistry(
                served={CONTROL}, existing=real_private_repos() | {EXAMPLE}
            )
            code, out = run_probe(REAL_IMAGES, listing, registry)
        self.assertEqual(code, 0, out)
        self.assertIn(f"refused {EXAMPLE}", out)
        self.assertIn(
            EXAMPLE,
            {scope_repo(path) for path, _ in registry.calls if path.startswith("/token?")},
        )

    def test_the_real_list_probes_no_owner_private_package(self) -> None:
        # Nothing under the owner's priv/ is private today, so the key is absent.
        private = json.loads(REAL_LIST.read_text())
        self.assertNotIn("owner_private", private)

    def test_storage_gateway_is_public_on_the_register(self) -> None:
        # Public on GitHub and cannot be made private again: registered public and
        # not probed as a private package.
        register = json.loads(REAL_REGISTER.read_text())
        visibility = {e["name"]: e["visibility"] for e in register["packages"]}
        self.assertEqual(visibility["priv/storage-gateway"], "public")

    def test_every_private_priv_package_on_the_register_is_probed(self) -> None:
        # A new image under the priv/ namespace cannot be registered private and
        # then left out of the probe: the register and the list must agree.
        self.assertEqual(unlisted_private_priv(REAL_REGISTER, REAL_LIST), set())

    def test_an_unlisted_private_priv_package_on_the_register_is_red(self) -> None:
        # The same check on a register the test writes: a private priv/ package that
        # the list does not probe is reported, and one that is listed is not.
        with tempfile.TemporaryDirectory() as raw:
            tmp = Path(raw)
            register = tmp / "packages.json"
            register.write_text(
                json.dumps(
                    {"packages": [{"name": EXAMPLE_PATH, "visibility": "private"}]}
                )
            )
            unlisted = tmp / "unlisted.json"
            unlisted.write_text(json.dumps({"mirror": ["ghost"]}))
            listed = example_listing(tmp)
            self.assertEqual(unlisted_private_priv(register, unlisted), {EXAMPLE_PATH})
            self.assertEqual(unlisted_private_priv(register, listed), set())

    def test_derived_image_served_is_inventory_and_does_not_fail(self) -> None:
        # The derived images are public today; serving them must not fail the run.
        registry = FakeRegistry(served={CONTROL, DERIVED_RECOVERY})
        code, out = run_probe(REAL_IMAGES, REAL_LIST, registry)
        self.assertEqual(code, 0, out)
        self.assertIn(f"DERIVED-INVENTORY served {DERIVED_RECOVERY}", out)
        self.assertIn("DERIVED-INVENTORY summary: 1 served, 5 private", out)
        self.assertIn("PRIVATE PROBE OK", out)

    def test_every_derived_image_served_still_exits_zero(self) -> None:
        derived = {f"branchleft/{n}" for n in json.loads(REAL_LIST.read_text())["derived"]}
        code, out = run_probe(REAL_IMAGES, REAL_LIST, FakeRegistry(served={CONTROL} | derived))
        self.assertEqual(code, 0, out)
        self.assertIn("DERIVED-INVENTORY summary: 6 served, 0 private, 0 gone, 0 unknown", out)

    def test_derived_private_and_gone_are_labelled_in_the_inventory(self) -> None:
        existing = real_private_repos() - {DERIVED_RECOVERY, "branchleft/drain-sidecar"}
        registry = FakeRegistry(served={CONTROL}, existing=existing)
        code, out = run_probe(REAL_IMAGES, REAL_LIST, registry)
        self.assertEqual(code, 0, out)
        self.assertIn(f"DERIVED-INVENTORY gone {DERIVED_RECOVERY}", out)
        self.assertIn("DERIVED-INVENTORY private branchleft/mail-collector", out)

    def test_mirror_served_still_fails_when_derived_is_served_too(self) -> None:
        registry = FakeRegistry(served={CONTROL, MIRROR_GHOST, DERIVED_RECOVERY})
        code, out = run_probe(REAL_IMAGES, REAL_LIST, registry)
        self.assertEqual(code, 1, out)
        self.assertIn("PRIVATE PROBE FAILED: 1 package(s)", out)
        self.assertIn(f"[{MIRROR_GHOST!r}]", out)
        self.assertNotIn(f"'{DERIVED_RECOVERY}'", out)

    def test_probes_the_current_names_and_the_retired_public_sets(self) -> None:
        registry = FakeRegistry(
            served={CONTROL} | real_legacy_repos() | real_retired_private_repos()
        )
        code, out = run_probe(REAL_IMAGES, REAL_LIST, registry)
        self.assertEqual(code, 0, out)
        probed = {
            parse_qs(urlsplit(path).query)["scope"][0][len("repository:") : -len(":pull")]
            for path, _ in registry.calls
            if path.startswith("/token?")
        }
        self.assertIn(MIRROR_GHOST, probed)
        self.assertIn(LEGACY_GHOST, probed)
        self.assertIn(RETIRED_PRIVATE_GHOST, probed)
        self.assertIn(DERIVED_RECOVERY, probed)
        self.assertEqual(
            probed,
            {CONTROL}
            | real_private_repos()
            | real_legacy_repos()
            | real_retired_private_repos(),
        )
        self.assertIn(f"LEGACY-PUBLIC served {LEGACY_GHOST}", out)
        self.assertIn(f"LEGACY-PUBLIC served {RETIRED_PRIVATE_GHOST}", out)

    def test_retired_public_packages_served_or_gone_do_not_fail_the_run(self) -> None:
        # GitHub cannot make a public package private; the owner deletes them later.
        both = real_legacy_repos() | real_retired_private_repos()
        for served in (real_legacy_repos(), real_retired_private_repos(), both, set()):
            registry = FakeRegistry(served={CONTROL} | served)
            code, out = run_probe(REAL_IMAGES, REAL_LIST, registry)
            self.assertEqual(code, 0, out)
            self.assertIn("PRIVATE PROBE OK", out)

    def test_retired_private_namespace_row_is_reported_whatever_its_state(self) -> None:
        # Public (not yet deleted), private, deleted, and an unknown answer: each
        # is printed as a LEGACY-PUBLIC row and none turns the run red.
        states = {
            "served": FakeRegistry(served={CONTROL, RETIRED_PRIVATE_GHOST}),
            "refused": FakeRegistry(
                served={CONTROL},
                existing=real_private_repos() | {RETIRED_PRIVATE_GHOST},
            ),
            "missing": FakeRegistry(served={CONTROL}),
            "unknown": FakeRegistry(
                served={CONTROL}, token_500={RETIRED_PRIVATE_GHOST}
            ),
        }
        for verdict, registry in states.items():
            code, out = run_probe(REAL_IMAGES, REAL_LIST, registry)
            self.assertEqual(code, 0, f"{verdict}: {out}")
            self.assertIn(f"LEGACY-PUBLIC {verdict} {RETIRED_PRIVATE_GHOST}", out)
            self.assertIn("PRIVATE PROBE OK", out)

    def test_a_current_name_served_is_red_with_the_retired_ones_gone(self) -> None:
        registry = FakeRegistry(served={CONTROL, MIRROR_GHOST})
        code, out = run_probe(REAL_IMAGES, REAL_LIST, registry)
        self.assertEqual(code, 1, out)
        self.assertIn(f"LEGACY-PUBLIC missing {RETIRED_PRIVATE_GHOST}", out)
        self.assertIn("PRIVATE PROBE FAILED", out)

    def test_the_retired_private_list_is_the_nineteen_published_names(self) -> None:
        # A record of what was published under the retired namespace: frozen, it
        # does not grow when the mirror list does.
        private = json.loads(REAL_LIST.read_text())
        self.assertEqual(len(private["retired_private"]), 19)
        self.assertEqual(len(set(private["retired_private"])), 19)

    def test_red_when_the_control_is_not_served(self) -> None:
        registry = FakeRegistry(served=set())
        code, out = run_probe(REAL_IMAGES, REAL_LIST, registry)
        self.assertEqual(code, 1, out)
        self.assertIn("PROBE BROKEN", out)


class EmptyNamespaceTest(unittest.TestCase):
    """The trap: GHCR answers 403 for a package that does not exist, so a probe
    that counts 403 as a refusal passes against an empty or wrong namespace."""

    def test_red_when_the_private_namespace_holds_nothing(self) -> None:
        # Nothing exists at the current names: every private package answers 403.
        registry = FakeRegistry(served={CONTROL}, existing=set())
        code, out = run_probe(REAL_IMAGES, REAL_LIST, registry)
        self.assertEqual(code, 1, out)
        self.assertIn("missing branchleft/mirror-private2/ghost", out)
        self.assertIn("DERIVED-INVENTORY gone branchleft/db-recovery", out)
        self.assertIn("PRIVATE PROBE FAILED", out)
        self.assertNotIn("PRIVATE PROBE OK", out)

    def test_red_when_the_packages_are_only_in_the_old_namespace(self) -> None:
        # The packages moved to mirror-private2; the old namespaces are all that exist.
        existing = real_private_repos() - {MIRROR_GHOST} | {LEGACY_GHOST, RETIRED_PRIVATE_GHOST}
        registry = FakeRegistry(served={CONTROL}, existing=existing)
        code, out = run_probe(REAL_IMAGES, REAL_LIST, registry)
        self.assertEqual(code, 1, out)
        self.assertIn(f"missing {MIRROR_GHOST}", out)

    def test_a_404_token_answer_is_also_missing(self) -> None:
        class NotFound(FakeRegistry):
            def get(
                self, host: str, path: str, headers: dict[str, str]
            ) -> tuple[int, bytes]:
                if path.startswith("/token?") and scope_repo(path) == MIRROR_GHOST:
                    return 404, b""
                return super().get(host, path, headers)

        code, out = run_probe(REAL_IMAGES, REAL_LIST, NotFound(served={CONTROL}))
        self.assertEqual(code, 1, out)
        self.assertIn(f"missing {MIRROR_GHOST}", out)

    def test_tags_refusal_after_a_token_was_issued_is_unknown_not_refused(self) -> None:
        class TagsRefused(FakeRegistry):
            def get(
                self, host: str, path: str, headers: dict[str, str]
            ) -> tuple[int, bytes]:
                if path.startswith("/token?") and scope_repo(path) == MIRROR_GHOST:
                    return 200, b'{"token": "anon-x"}'
                return super().get(host, path, headers)

        code, out = run_probe(REAL_IMAGES, REAL_LIST, TagsRefused(served={CONTROL}))
        self.assertEqual(code, 1, out)
        self.assertIn(f"unknown {MIRROR_GHOST}", out)


class FailClosedTest(unittest.TestCase):
    def test_unknown_token_answer_fails_closed(self) -> None:
        registry = FakeRegistry(served={CONTROL}, token_500={MIRROR_GHOST})
        code, out = run_probe(REAL_IMAGES, REAL_LIST, registry)
        self.assertEqual(code, 1, out)
        self.assertIn(f"unknown {MIRROR_GHOST}", out)

    def test_network_error_on_a_mirror_package_fails_closed(self) -> None:
        registry = FakeRegistry(
            served={CONTROL, MIRROR_GHOST}, raising={MIRROR_GHOST}
        )
        code, out = run_probe(REAL_IMAGES, REAL_LIST, registry)
        self.assertEqual(code, 1, out)
        self.assertIn(f"unknown {MIRROR_GHOST}", out)

    def test_derived_unknown_answer_exits_zero_but_is_reported(self) -> None:
        # A 5xx on a derived image is inventory, not a failure, and never silent.
        registry = FakeRegistry(served={CONTROL}, token_500={DERIVED_RECOVERY})
        code, out = run_probe(REAL_IMAGES, REAL_LIST, registry)
        self.assertEqual(code, 0, out)
        self.assertIn(f"DERIVED-INVENTORY unknown {DERIVED_RECOVERY}", out)
        self.assertIn("1 unknown", out)
        self.assertIn("PRIVATE PROBE OK", out)

    def test_derived_network_error_exits_zero_but_is_reported_unknown(self) -> None:
        registry = FakeRegistry(
            served={CONTROL, DERIVED_RECOVERY}, raising={DERIVED_RECOVERY}
        )
        code, out = run_probe(REAL_IMAGES, REAL_LIST, registry)
        self.assertEqual(code, 0, out)
        self.assertIn(f"DERIVED-INVENTORY unknown {DERIVED_RECOVERY}", out)

    def test_a_401_token_counts_as_refused(self) -> None:
        class TokenRefused(FakeRegistry):
            def get(
                self, host: str, path: str, headers: dict[str, str]
            ) -> tuple[int, bytes]:
                if path.startswith("/token?"):
                    scope = parse_qs(urlsplit(path).query)["scope"][0]
                    if scope == f"repository:{MIRROR_GHOST}:pull":
                        self.calls.append((path, dict(headers)))
                        return 401, b""
                return super().get(host, path, headers)

        registry = TokenRefused(served={CONTROL})
        code, out = run_probe(REAL_IMAGES, REAL_LIST, registry)
        self.assertEqual(code, 0, out)
        self.assertIn(f"refused {MIRROR_GHOST}", out)


class NoCredentialTest(unittest.TestCase):
    def test_token_request_carries_no_header_and_tags_carry_only_the_anonymous_bearer(
        self,
    ) -> None:
        registry = FakeRegistry(served={CONTROL})
        run_probe(REAL_IMAGES, REAL_LIST, registry)
        token_calls = [
            headers for path, headers in registry.calls if path.startswith("/token?")
        ]
        tag_calls = [
            headers for path, headers in registry.calls if path.startswith("/v2/")
        ]
        self.assertTrue(token_calls)
        self.assertTrue(all(headers == {} for headers in token_calls))
        self.assertTrue(all(set(headers) == {"Authorization"} for headers in tag_calls))
        self.assertTrue(
            all(
                headers["Authorization"].startswith("Bearer anon-")
                for headers in tag_calls
            )
        )


class ListValidationTest(unittest.TestCase):
    def write(self, tmp: Path, name: str, data: object) -> Path:
        path = tmp / name
        path.write_text(json.dumps(data))
        return path

    def images(
        self,
        tmp: Path,
        registry: str = "branchleft.example/branchleft/mirror-private2",
        names: tuple[str, ...] = ("ghost",),
    ) -> Path:
        data = {"registry": registry, "images": [{"name": n} for n in names]}
        return self.write(tmp, "images.json", data)

    def listing(
        self,
        tmp: Path,
        mirror: list[str],
        derived: list[str] | None = None,
        control: str = "ghost-tenant",
    ) -> Path:
        return self.write(
            tmp,
            "private.json",
            {
                "mirror": mirror,
                "derived": derived or ["db-recovery"],
                "control": control,
            },
        )

    def test_mirror_name_missing_from_private_list_is_a_list_error(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            tmp = Path(raw)
            images = self.images(tmp, names=("ghost", "newthing"))
            listing = self.listing(tmp, mirror=["ghost"])
            code, out = run_probe(images, listing, FakeRegistry(served={CONTROL}))
        self.assertEqual(code, 2, out)
        self.assertIn("newthing", out)

    def test_registry_without_a_path_is_a_list_error(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            tmp = Path(raw)
            images = self.images(tmp, registry="no-path")
            listing = self.listing(tmp, mirror=["ghost"])
            code, _ = run_probe(images, listing, FakeRegistry(served={CONTROL}))
        self.assertEqual(code, 2)

    def test_control_listed_as_private_is_a_list_error(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            tmp = Path(raw)
            images = self.images(tmp)
            listing = self.listing(
                tmp, mirror=["ghost", "ghost-tenant"], control="ghost-tenant"
            )
            code, _ = run_probe(images, listing, FakeRegistry(served={CONTROL}))
        self.assertEqual(code, 2)

    def test_unreadable_list_is_a_list_error(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            tmp = Path(raw)
            images = self.images(tmp)
            code, _ = run_probe(
                images, tmp / "absent.json", FakeRegistry(served={CONTROL})
            )
        self.assertEqual(code, 2)

    def test_repeated_name_is_a_list_error(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            tmp = Path(raw)
            images = self.images(tmp)
            listing = self.listing(tmp, mirror=["ghost", "ghost"])
            code, _ = run_probe(images, listing, FakeRegistry(served={CONTROL}))
        self.assertEqual(code, 2)

    def test_derived_name_repeating_a_mirror_name_is_a_list_error(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            tmp = Path(raw)
            images = self.images(tmp)
            listing = self.listing(tmp, mirror=["ghost"], derived=["ghost"])
            code, _ = run_probe(images, listing, FakeRegistry(served={CONTROL}))
        self.assertEqual(code, 2)

    def test_derived_list_unreadable_is_a_list_error(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            tmp = Path(raw)
            images = self.images(tmp)
            for derived in (None, [], "db-recovery", ["Bad Name"]):
                data = {"mirror": ["ghost"], "control": "ghost-tenant"}
                if derived is not None:
                    data["derived"] = derived
                listing = self.write(tmp, "private.json", data)
                code, _ = run_probe(images, listing, FakeRegistry(served={CONTROL}))
                self.assertEqual(code, 2, repr(derived))

    def test_retired_private_list_unreadable_is_a_list_error(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            tmp = Path(raw)
            images = self.images(tmp)
            for retired in ([], "ghost", ["Bad Name"], ["ghost", "ghost"]):
                data = {
                    "mirror": ["ghost"],
                    "derived": ["db-recovery"],
                    "control": "ghost-tenant",
                    "retired_private": retired,
                }
                listing = self.write(tmp, "private.json", data)
                code, _ = run_probe(images, listing, FakeRegistry(served={CONTROL}))
                self.assertEqual(code, 2, repr(retired))

    def test_retired_private_name_may_repeat_a_current_name(self) -> None:
        # The same 19 names exist under both namespaces; that is not a repeat.
        with tempfile.TemporaryDirectory() as raw:
            tmp = Path(raw)
            images = self.images(tmp)
            data = {
                "mirror": ["ghost"],
                "derived": ["db-recovery"],
                "control": "ghost-tenant",
                "retired_private": ["ghost"],
            }
            listing = self.write(tmp, "private.json", data)
            registry = FakeRegistry(
                served={CONTROL}, existing={"branchleft/mirror-private2/ghost"}
            )
            code, out = run_probe(images, listing, registry)
        self.assertEqual(code, 0, out)
        self.assertIn(f"LEGACY-PUBLIC missing {RETIRED_PRIVATE_GHOST}", out)

    def owner_listing(self, tmp: Path, owner_private: object) -> Path:
        return self.write(
            tmp,
            "private.json",
            {
                "mirror": ["ghost"],
                "derived": ["db-recovery"],
                "control": "ghost-tenant",
                "owner_private": owner_private,
            },
        )

    def test_owner_private_list_unreadable_is_a_list_error(self) -> None:
        bad: tuple[object, ...] = (
            [],
            "priv/example",
            ["Bad Name"],
            ["priv//x"],
            ["/priv/x"],
            ["priv/x/"],
            ["priv/../x"],
            ["priv/x", "priv/x"],
            ["db-recovery"],
            ["ghost-tenant"],
        )
        with tempfile.TemporaryDirectory() as raw:
            tmp = Path(raw)
            images = self.images(tmp)
            for value in bad:
                listing = self.owner_listing(tmp, value)
                code, _ = run_probe(images, listing, FakeRegistry(served={CONTROL}))
                self.assertEqual(code, 2, repr(value))

    def test_owner_private_package_is_probed_and_must_be_refused(self) -> None:
        sg = EXAMPLE
        with tempfile.TemporaryDirectory() as raw:
            tmp = Path(raw)
            images = self.images(tmp)
            listing = self.owner_listing(tmp, [EXAMPLE_PATH])
            base = {"branchleft/mirror-private2/ghost", sg}
            cases = {
                "refused": (FakeRegistry(served={CONTROL}, existing=base), 0),
                "served": (FakeRegistry(served={CONTROL, sg}, existing=base), 1),
                "missing": (FakeRegistry(served={CONTROL}, existing=base - {sg}), 1),
                "unknown": (
                    FakeRegistry(served={CONTROL}, existing=base, token_500={sg}),
                    1,
                ),
            }
            for verdict, (registry, want) in cases.items():
                code, out = run_probe(images, listing, registry)
                self.assertEqual(code, want, f"{verdict}: {out}")
                self.assertIn(f"{verdict} {sg}", out)

    def test_owner_private_list_may_be_absent(self) -> None:
        with tempfile.TemporaryDirectory() as raw:
            tmp = Path(raw)
            images = self.images(tmp)
            listing = self.listing(tmp, mirror=["ghost"])
            registry = FakeRegistry(
                served={CONTROL}, existing={"branchleft/mirror-private2/ghost"}
            )
            code, out = run_probe(images, listing, registry)
        self.assertEqual(code, 0, out)

    def test_token_without_a_token_field_is_unknown(self) -> None:
        self.assertIsNone(probe.read_token(b"not json"))
        self.assertIsNone(probe.read_token(b'{"token": ""}'))
        self.assertEqual(probe.read_token(b'{"token": "abc"}'), "abc")


if __name__ == "__main__":
    unittest.main()

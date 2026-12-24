"""Tests for offline_bundle.py. Run from services/release-record, see README.md."""

from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
import tempfile
import unittest
import unittest.mock
from pathlib import Path

import offline_bundle as ob

HERE = Path(__file__).resolve().parent
FIXTURE = HERE / "fixtures" / "ghost-tenant"
TENANT_HEX = "0d8ddc21a9e51237e1d709614973f7b418d9a0c69e0933e4301281ee90481ae4"
GHOST_VERSION = "v6.66.0"


def _sha(body: bytes) -> str:
    return hashlib.sha256(body).hexdigest()


def _stage(root: Path, digest_hex: str, manifest: bytes, bundle: bytes) -> Path:
    """Stage a pair under the names the code gives them: each named by the sha256 of its bytes."""
    folder = root / digest_hex
    folder.mkdir(parents=True)
    (folder / ob.staged_name("manifest", manifest)).write_bytes(manifest)
    (folder / ob.staged_name("bundle", bundle)).write_bytes(bundle)
    return folder


class FakeStore:
    """An in-memory bucket. Records every put; `fail_on_put` stops the run on that put."""

    def __init__(self, fail_on_put: int | None = None) -> None:
        self.objects: dict[str, bytes] = {}
        self.puts = 0
        self.fail_on_put = fail_on_put

    def put(self, key: str, body: bytes) -> None:
        self.puts += 1
        if self.fail_on_put is not None and self.puts == self.fail_on_put:
            raise ob.StoreError("connection dropped mid-run")
        self.objects[key] = body


class ParseAndKeys(unittest.TestCase):
    def test_parses_a_known_image(self) -> None:
        entry = ob.parse_image(f"ghost-tenant=sha256:{TENANT_HEX}")
        self.assertEqual(
            entry.signer, "branchLeft/ghost-platform/.github/workflows/registry-push.yml"
        )

    def test_refuses_an_image_with_no_known_build_workflow(self) -> None:
        with self.assertRaises(ob.RefusedError):
            ob.parse_image(f"unknown-image=sha256:{TENANT_HEX}")

    def test_refuses_a_malformed_entry(self) -> None:
        for bad in (
            "ghost-tenant",
            f"ghost-tenant=sha256:{TENANT_HEX[:10]}",
            f"ghost-tenant={TENANT_HEX}",
        ):
            with self.subTest(bad=bad), self.assertRaises(ob.RefusedError):
                ob.parse_image(bad)

    def test_object_keys_are_named_by_their_own_sha256(self) -> None:
        sha = "a" * 64
        key = ob.object_key(TENANT_HEX, "bundle", sha)
        self.assertEqual(
            key, f"release-records/v1/attestations/{TENANT_HEX}/bundle.{sha}.jsonl"
        )
        self.assertTrue(ob.allowed_object_key(key))
        self.assertTrue(ob.allowed_object_key(ob.object_key(TENANT_HEX, "manifest", sha)))

    def test_refuses_an_object_key_outside_the_attestation_folder(self) -> None:
        sha = "a" * 64
        bad = [
            "release-records/v1/ghost-6.66.0-0d8d.json",  # a release record
            "release-records/v1/consent/ghost-6.66.0-0d8d.json",
            f"release-records/v1/attestations/{TENANT_HEX}/extra.{sha}.json",
            f"release-records/v1/attestations/{TENANT_HEX}/bundle.{sha}.json",  # wrong extension
            f"release-records/v1/attestations/{TENANT_HEX}/nested/bundle.{sha}.jsonl",
            f"release-records/v1/attestations/{TENANT_HEX}/../x/bundle.{sha}.jsonl",
            f"release-records/v1/attestations/short/bundle.{sha}.jsonl",
            f"elsewhere/{TENANT_HEX}/bundle.{sha}.jsonl",
            f"release-attestations/v1/{TENANT_HEX}/bundle.{sha}.jsonl",
            f"release-records/v1/attestations/{TENANT_HEX}/bundle.{sha}.jsonl\n",
        ]
        for key in bad:
            with self.subTest(key=key):
                self.assertFalse(ob.allowed_object_key(key))

    def test_the_index_key_is_per_release_and_refuses_other_names(self) -> None:
        key = ob.index_key(GHOST_VERSION, TENANT_HEX)
        self.assertEqual(
            key, f"release-records/v1/attestations/index/{GHOST_VERSION}-{TENANT_HEX}.json"
        )
        self.assertTrue(ob.allowed_index_key(key))
        self.assertFalse(ob.allowed_index_key(f"release-records/v1/attestations/index/x-{TENANT_HEX}.json"))
        self.assertFalse(ob.allowed_index_key(f"release-records/v1/{GHOST_VERSION}-{TENANT_HEX}.json"))

    def test_the_trusted_root_is_the_pinned_file(self) -> None:
        self.assertEqual(_sha(ob.TRUSTED_ROOT.read_bytes()), ob.TRUSTED_ROOT_SHA256)


class StagedNames(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = Path(tempfile.mkdtemp(prefix="attest-names-"))
        self.manifest = (FIXTURE / "manifest.json").read_bytes()
        self.bundle = (FIXTURE / "bundle.jsonl").read_bytes()

    def tearDown(self) -> None:
        shutil.rmtree(self._tmp, ignore_errors=True)

    def test_a_name_that_does_not_match_its_bytes_is_refused(self) -> None:
        folder = _stage(self._tmp, TENANT_HEX, self.manifest, self.bundle)
        wrong = folder / f"bundle.{'b' * 64}.jsonl"
        (folder / ob.staged_name("bundle", self.bundle)).rename(wrong)  # the name lies about the bytes
        with self.assertRaises(ob.RefusedError):
            ob.staged_files(folder)

    def test_a_folder_must_hold_exactly_one_pair(self) -> None:
        folder = _stage(self._tmp, TENANT_HEX, self.manifest, self.bundle)
        other = self.bundle + b"\n"
        (folder / ob.staged_name("bundle", other)).write_bytes(other)
        with self.assertRaises(ob.RefusedError):
            ob.staged_files(folder)


class VerifyOffline(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = Path(tempfile.mkdtemp(prefix="attest-test-"))
        self.entry = ob.parse_image(f"ghost-tenant=sha256:{TENANT_HEX}")
        self.manifest = (FIXTURE / "manifest.json").read_bytes()
        self.bundle = (FIXTURE / "bundle.jsonl").read_bytes()

    def tearDown(self) -> None:
        shutil.rmtree(self._tmp, ignore_errors=True)

    def test_a_real_attestation_verifies_offline(self) -> None:
        folder = _stage(self._tmp, TENANT_HEX, self.manifest, self.bundle)
        ob.verify_one(self.entry, folder)  # raises on refusal

    def test_a_flipped_byte_in_the_bundle_is_refused(self) -> None:
        flipped = bytearray(self.bundle)
        index = flipped.index(b'"sig":"') + len(b'"sig":"') + 8  # inside the DSSE signature
        flipped[index] = ord("A") if flipped[index] != ord("A") else ord("B")
        folder = _stage(self._tmp, TENANT_HEX, self.manifest, bytes(flipped))
        with self.assertRaises(ob.RefusedError):
            ob.verify_one(self.entry, folder)

    def test_a_bundle_for_another_digest_is_refused(self) -> None:
        other = self.manifest + b"\n"
        other_hex = _sha(other)
        folder = _stage(self._tmp, other_hex, other, self.bundle)
        entry = ob.ImageEntry(name="ghost-tenant", hex=other_hex)
        with self.assertRaises(ob.RefusedError):
            ob.verify_one(entry, folder)

    def test_a_manifest_that_is_not_the_digest_is_refused(self) -> None:
        folder = _stage(self._tmp, TENANT_HEX, self.manifest + b"\n", self.bundle)
        with self.assertRaises(ob.RefusedError):
            ob.verify_one(self.entry, folder)


class PlanAndPublish(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = Path(tempfile.mkdtemp(prefix="attest-plan-"))
        self.entry = ob.parse_image(f"ghost-tenant=sha256:{TENANT_HEX}")
        self.manifest = (FIXTURE / "manifest.json").read_bytes()
        self.bundle_a = (FIXTURE / "bundle.jsonl").read_bytes()
        # The same attestation with one extra newline: different bytes, still a valid bundle.
        self.bundle_b = self.bundle_a + b"\n"

    def tearDown(self) -> None:
        shutil.rmtree(self._tmp, ignore_errors=True)

    def _plan(self, root: Path, bundle: bytes) -> list[tuple[str, bytes]]:
        _stage(root, TENANT_HEX, self.manifest, bundle)
        pairs = ob.plan([self.entry], root, GHOST_VERSION)
        return [(key, path.read_bytes()) for key, path in pairs]

    def test_plan_names_the_two_objects_then_the_index_last(self) -> None:
        items = self._plan(self._tmp / "run1", self.bundle_a)
        keys = [key for key, _ in items]
        self.assertEqual(
            keys,
            [
                ob.object_key(TENANT_HEX, "manifest", _sha(self.manifest)),
                ob.object_key(TENANT_HEX, "bundle", _sha(self.bundle_a)),
                ob.index_key(GHOST_VERSION, TENANT_HEX),
            ],
        )

    def test_the_index_names_each_object_by_key_and_sha256(self) -> None:
        items = self._plan(self._tmp / "run1", self.bundle_a)
        index = json.loads(items[-1][1])
        self.assertEqual(index["schema"], ob.INDEX_SCHEMA)
        self.assertEqual(index["ghostVersion"], GHOST_VERSION)
        listed = index["images"]["ghost-tenant"]["objects"]
        self.assertEqual(
            listed,
            [
                {"key": items[0][0], "sha256": _sha(self.manifest)},
                {"key": items[1][0], "sha256": _sha(self.bundle_a)},
            ],
        )

    def test_stop_after_the_first_of_three_and_a_rerun_completes(self) -> None:
        items = self._plan(self._tmp / "run1", self.bundle_a)
        self.assertEqual(len(items), 3)
        store = FakeStore(fail_on_put=2)  # the second object's put fails after the first is stored
        with self.assertRaises(ob.StoreError):
            ob.publish_objects(items, store)
        self.assertEqual(list(store.objects), [items[0][0]])
        store.fail_on_put = None
        ob.publish_objects(items, store)  # the re-run stores all three again
        self.assertEqual(set(store.objects), {key for key, _ in items})
        self.assertEqual(store.objects[items[2][0]], items[2][1])

    def test_a_rerun_that_fetches_a_new_bundle_adds_an_object_and_the_index_names_it(self) -> None:
        first = self._plan(self._tmp / "run1", self.bundle_a)
        store = FakeStore()
        ob.publish_objects(first[:1], store)  # run one stopped after its manifest
        second = self._plan(self._tmp / "run2", self.bundle_b)
        ob.publish_objects(second, store)
        bundle_b_key = ob.object_key(TENANT_HEX, "bundle", _sha(self.bundle_b))
        self.assertIn(bundle_b_key, store.objects)
        index = json.loads(store.objects[ob.index_key(GHOST_VERSION, TENANT_HEX)])
        named = [obj["key"] for obj in index["images"]["ghost-tenant"]["objects"]]
        self.assertIn(bundle_b_key, named)
        self.assertNotIn(ob.object_key(TENANT_HEX, "bundle", _sha(self.bundle_a)), named)

    def test_an_object_whose_name_does_not_match_its_bytes_is_refused_before_any_put(self) -> None:
        store = FakeStore()
        good = ob.object_key(TENANT_HEX, "bundle", _sha(self.bundle_a))
        with self.assertRaises(ob.RefusedError):
            ob.publish_objects(
                [(good, self.bundle_b), (ob.index_key(GHOST_VERSION, TENANT_HEX), b"{}")], store
            )
        self.assertEqual(store.objects, {})

    def test_a_key_outside_the_attestation_folder_is_refused_before_any_put(self) -> None:
        store = FakeStore()
        with self.assertRaises(ob.RefusedError):
            ob.publish_objects([("release-records/v1/x.json", b"{}")], store)
        self.assertEqual(store.objects, {})

    def test_the_aws_store_fails_on_a_refused_put(self) -> None:
        refused = subprocess.CompletedProcess(
            args=[], returncode=255, stdout=b"", stderr=b"An error occurred (AccessDenied)"
        )
        store = ob.AwsCliStore("https://example.invalid", "bucket", run=lambda *a, **k: refused)
        with self.assertRaises(ob.StoreError):
            store.put(ob.object_key(TENANT_HEX, "manifest", _sha(self.bundle_a)), b"x")


if __name__ == "__main__":
    unittest.main()


def _completed(returncode: int, stderr: bytes = b"") -> subprocess.CompletedProcess[bytes]:
    return subprocess.CompletedProcess(args=[], returncode=returncode, stdout=b"", stderr=stderr)


class StoredProof(unittest.TestCase):
    """The proof-only path: a build attestation alone, verified offline, stored write-once."""

    def setUp(self) -> None:
        self._tmp = Path(tempfile.mkdtemp(prefix="attest-proof-"))
        self.entry = ob.parse_image(f"ghost-tenant=sha256:{TENANT_HEX}")
        self.manifest = (FIXTURE / "manifest.json").read_bytes()
        self.bundle = (FIXTURE / "bundle.jsonl").read_bytes()

    def tearDown(self) -> None:
        shutil.rmtree(self._tmp, ignore_errors=True)

    def test_a_digest_whose_attestation_does_not_verify_is_refused(self) -> None:
        folder = _stage(self._tmp, TENANT_HEX, self.manifest, self.bundle)
        with self.assertRaises(ob.RefusedError):
            ob.verify_one(
                self.entry, folder, run=lambda *a, **k: _completed(1, b"no attestations found")
            )

    def test_the_verifier_is_pinned_to_this_repo_main_and_the_build_workflow(self) -> None:
        folder = _stage(self._tmp, TENANT_HEX, self.manifest, self.bundle)
        seen: list[list[str]] = []

        def run(argv: list[str], **kwargs: object) -> subprocess.CompletedProcess[bytes]:
            seen.append(argv)
            return _completed(0)

        ob.verify_one(self.entry, folder, run=run)
        argv = seen[0]
        self.assertEqual(argv[argv.index("--repo") + 1], "branchLeft/ghost-platform")
        self.assertEqual(argv[argv.index("--source-ref") + 1], "refs/heads/main")
        self.assertEqual(argv[argv.index("--signer-workflow") + 1], self.entry.signer)
        self.assertTrue(self.entry.signer.endswith("/registry-push.yml"))

    def test_an_attestation_from_another_repo_or_branch_is_refused(self) -> None:
        folder = _stage(self._tmp, TENANT_HEX, self.manifest, self.bundle)

        def pinned_only(argv: list[str], **kwargs: object) -> subprocess.CompletedProcess[bytes]:
            # gh refuses a bundle whose source repo or ref is not the one the command names.
            repo = argv[argv.index("--repo") + 1]
            ref = argv[argv.index("--source-ref") + 1]
            ok = repo == "branchLeft/ghost-platform" and ref == "refs/heads/main"
            return _completed(0 if ok else 1, b"" if ok else b"not built on main of this repo")

        ob.verify_one(self.entry, folder, run=pinned_only)  # the pinned source passes
        # The same bytes checked against another repo: gh's answer is the refusal.
        other_repo = unittest.mock.Mock(side_effect=lambda argv, **k: _completed(1, b"x"))
        with self.assertRaises(ob.RefusedError):
            ob.verify_one(self.entry, folder, run=other_repo)

    def test_a_missing_trusted_root_is_refused_before_gh_runs(self) -> None:
        folder = _stage(self._tmp, TENANT_HEX, self.manifest, self.bundle)
        run = unittest.mock.Mock(return_value=_completed(0))
        missing = self._tmp / "missing.jsonl"
        patched = unittest.mock.patch.object(ob, "TRUSTED_ROOT", missing)
        with patched, self.assertRaises(ob.RefusedError):
            ob.verify_one(self.entry, folder, run=run)
        run.assert_not_called()


VERSION_LABEL = "org.opencontainers.image.version"


def _config(version: str | None) -> bytes:
    labels = {} if version is None else {VERSION_LABEL: version}
    return json.dumps({"config": {"Labels": labels}}).encode()


class ProofGate(unittest.TestCase):
    """The checks that run before a proof is stored: the image's own version, one image, no record."""

    def test_the_image_config_version_must_be_the_one_asked_for(self) -> None:
        ob.check_config_version("v6.85.0", _config("6.85.0"))
        ob.check_config_version("v6.85.0", _config("v6.85.0"))

    def test_a_config_for_another_ghost_version_is_refused(self) -> None:
        with self.assertRaises(ob.RefusedError):
            ob.check_config_version("v6.84.0", _config("6.85.0"))

    def test_a_config_with_no_version_label_is_refused(self) -> None:
        with self.assertRaises(ob.RefusedError):
            ob.check_config_version("v6.85.0", _config(None))

    def test_every_platform_config_must_carry_the_version(self) -> None:
        per_platform = json.dumps(
            {
                "linux/amd64": {"config": {"Labels": {VERSION_LABEL: "6.85.0"}}},
                "linux/arm64": {"config": {"Labels": {VERSION_LABEL: "6.84.0"}}},
            }
        ).encode()
        with self.assertRaises(ob.RefusedError):
            ob.check_config_version("v6.85.0", per_platform)

    def test_an_unreadable_config_is_refused(self) -> None:
        with self.assertRaises(ob.RefusedError):
            ob.check_config_version("v6.85.0", b"not json")
        with self.assertRaises(ob.RefusedError):
            ob.check_config_version("v6.85.0", b"{}")

    def test_a_version_that_is_not_a_release_tag_is_refused(self) -> None:
        with self.assertRaises(ob.RefusedError):
            ob.check_config_version("6.85.0; rm", _config("6.85.0"))

    def test_only_ghost_tenant_is_accepted_and_only_one(self) -> None:
        tenant = f"ghost-tenant=sha256:{TENANT_HEX}"
        ob.check_single_tenant([tenant])
        with self.assertRaises(ob.RefusedError):
            ob.check_single_tenant([f"portal-apps=sha256:{TENANT_HEX}"])
        with self.assertRaises(ob.RefusedError):
            ob.check_single_tenant([tenant, f"demo-edge=sha256:{TENANT_HEX}"])
        with self.assertRaises(ob.RefusedError):
            ob.check_single_tenant([])

    def test_a_release_record_already_stored_is_refused(self) -> None:
        with self.assertRaises(ob.RefusedError):
            ob.check_record_absent("https://s3.example.invalid/b/k.json", status=lambda url: 200)

    def test_a_record_not_there_passes(self) -> None:
        ob.check_record_absent("https://s3.example.invalid/b/k.json", status=lambda url: 404)

    def test_any_other_answer_about_a_record_is_a_refusal(self) -> None:
        for code in (403, 500, -1):
            with self.subTest(code=code), self.assertRaises(ob.RefusedError):
                ob.check_record_absent(
                    "https://s3.example.invalid/b/k.json", status=lambda url, c=code: c
                )

    def test_the_record_is_looked_up_under_its_own_key_at_the_public_address(self) -> None:
        seen: list[str] = []

        def status(url: str) -> int:
            seen.append(url)
            return 404

        ob.check_record_absent(
            ob.record_url("https://s3.example.invalid", "bucket", "v6.85.0", TENANT_HEX), status=status
        )
        self.assertEqual(
            seen,
            [f"https://s3.example.invalid/bucket/release-records/v1/v6.85.0-{TENANT_HEX}.json"],
        )

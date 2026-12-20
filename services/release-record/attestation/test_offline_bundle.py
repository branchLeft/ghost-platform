"""Tests for offline_bundle.py. Run: python3 -m unittest discover -s services/release-record/attestation -p 'test_*.py'

The verification tests run the real `gh` offline against a real attestation of the tenant image,
kept as a fixture. They need no network and no token.
"""

from __future__ import annotations

import hashlib
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

import offline_bundle as ob

HERE = Path(__file__).resolve().parent
FIXTURE = HERE / "fixtures" / "ghost-tenant"
TENANT_HEX = "0d8ddc21a9e51237e1d709614973f7b418d9a0c69e0933e4301281ee90481ae4"


def _stage(root: Path, hex_: str, manifest: bytes, bundle: bytes) -> Path:
    folder = root / hex_
    folder.mkdir(parents=True)
    (folder / ob.MANIFEST_NAME).write_bytes(manifest)
    (folder / ob.BUNDLE_NAME).write_bytes(bundle)
    return folder


class ParseAndKeys(unittest.TestCase):
    def test_parses_a_known_image(self) -> None:
        entry = ob.parse_image(f"ghost-tenant=sha256:{TENANT_HEX}")
        self.assertEqual(entry.signer, "branchLeft/ghost-platform/.github/workflows/registry-push.yml")

    def test_refuses_an_image_with_no_known_build_workflow(self) -> None:
        with self.assertRaises(ob.RefusedError):
            ob.parse_image(f"unknown-image=sha256:{TENANT_HEX}")

    def test_refuses_a_malformed_entry(self) -> None:
        for bad in ("ghost-tenant", f"ghost-tenant=sha256:{TENANT_HEX[:10]}", f"ghost-tenant={TENANT_HEX}"):
            with self.subTest(bad=bad), self.assertRaises(ob.RefusedError):
                ob.parse_image(bad)

    def test_allows_only_the_two_files_of_one_digest(self) -> None:
        self.assertTrue(ob.allowed_object_key(ob.object_key(TENANT_HEX, ob.MANIFEST_NAME)))
        self.assertTrue(ob.allowed_object_key(ob.object_key(TENANT_HEX, ob.BUNDLE_NAME)))

    def test_refuses_a_key_outside_the_attestation_folder(self) -> None:
        bad = [
            "release-records/v1/ghost-6.66.0-0d8d.json",  # a release record, not an attestation
            "release-records/v1/consent/ghost-6.66.0-0d8d.json",
            f"release-records/v1/attestations/{TENANT_HEX}/extra.json",  # another file name
            f"release-records/v1/attestations/{TENANT_HEX}/../x/manifest.json",
            f"release-records/v1/attestations/{TENANT_HEX}/nested/manifest.json",
            f"release-records/v1/attestations/short/manifest.json",
            f"elsewhere/{TENANT_HEX}/manifest.json",  # the wrong prefix entirely
            f"release-attestations/v1/{TENANT_HEX}/manifest.json",
            f"release-records/v1/attestations/{TENANT_HEX}/manifest.json\n",
        ]
        for key in bad:
            with self.subTest(key=key):
                self.assertFalse(ob.allowed_object_key(key))

    def test_the_trusted_root_is_the_pinned_file(self) -> None:
        digest = hashlib.sha256(ob.TRUSTED_ROOT.read_bytes()).hexdigest()
        self.assertEqual(digest, ob.TRUSTED_ROOT_SHA256)


class VerifyOffline(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = Path(tempfile.mkdtemp(prefix="attest-test-"))
        self.entry = ob.parse_image(f"ghost-tenant=sha256:{TENANT_HEX}")
        self.manifest = (FIXTURE / ob.MANIFEST_NAME).read_bytes()
        self.bundle = (FIXTURE / ob.BUNDLE_NAME).read_bytes()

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
        # The manifest is changed and staged under its own new digest, so the folder and the
        # manifest agree. The fixture bundle attests the original image, so gh refuses it.
        other = self.manifest + b"\n"
        other_hex = hashlib.sha256(other).hexdigest()
        folder = _stage(self._tmp, other_hex, other, self.bundle)
        entry = ob.ImageEntry(name="ghost-tenant", hex=other_hex)
        with self.assertRaises(ob.RefusedError):
            ob.verify_one(entry, folder)

    def test_a_manifest_that_is_not_the_digest_is_refused(self) -> None:
        folder = _stage(self._tmp, TENANT_HEX, self.manifest + b"\n", self.bundle)
        with self.assertRaises(ob.RefusedError):
            ob.verify_one(self.entry, folder)

    def test_a_missing_bundle_is_refused(self) -> None:
        folder = _stage(self._tmp, TENANT_HEX, self.manifest, self.bundle)
        (folder / ob.BUNDLE_NAME).unlink()
        with self.assertRaises(ob.RefusedError):
            ob.verify_one(self.entry, folder)

    def test_plan_names_both_files_under_the_digest(self) -> None:
        _stage(self._tmp, TENANT_HEX, self.manifest, self.bundle)
        pairs = ob.plan([self.entry], self._tmp)
        self.assertEqual(
            [key for key, _ in pairs],
            [
                f"release-records/v1/attestations/{TENANT_HEX}/manifest.json",
                f"release-records/v1/attestations/{TENANT_HEX}/bundle.jsonl",
            ],
        )
        for key, path in pairs:
            self.assertTrue(ob.allowed_object_key(key))
            self.assertTrue(path.is_file())


class FakeStore:
    """An in-memory bucket. `readable` False models a writer key that may not read objects."""

    def __init__(self, readable: bool = True, fail_on_put: int | None = None) -> None:
        self.objects: dict[str, bytes] = {}
        self.readable = readable
        self.puts = 0
        self.fail_on_put = fail_on_put

    def put_if_absent(self, key: str, body: bytes) -> bool:
        self.puts += 1
        if self.fail_on_put is not None and self.puts == self.fail_on_put:
            raise ob.StoreError("connection dropped mid-run")
        if key in self.objects:
            return False
        self.objects[key] = body
        return True

    def read(self, key: str) -> bytes:
        if not self.readable:
            raise ob.StoreError("AccessDenied")
        return self.objects[key]


def _items(count: int) -> list[tuple[str, bytes]]:
    return [
        (ob.object_key(hashlib.sha256(str(i).encode()).hexdigest(), ob.MANIFEST_NAME), f"body {i}".encode())
        for i in range(count)
    ]


class Publish(unittest.TestCase):
    def test_an_identical_existing_object_passes(self) -> None:
        store = FakeStore()
        items = _items(1)
        store.objects[items[0][0]] = items[0][1]
        done = ob.publish_objects(items, store)
        self.assertEqual(len(done), 1)
        self.assertTrue(done[0].startswith("already stored, identical"))

    def test_an_existing_object_with_different_bytes_fails_and_writes_nothing_further(self) -> None:
        store = FakeStore()
        items = _items(3)
        store.objects[items[0][0]] = b"something else"
        with self.assertRaises(ob.RefusedError):
            ob.publish_objects(items, store)
        self.assertEqual(store.puts, 1)  # the first put was refused; the other two never ran
        self.assertNotIn(items[1][0], store.objects)

    def test_an_existing_object_the_writer_cannot_read_fails(self) -> None:
        store = FakeStore(readable=False)
        items = _items(1)
        store.objects[items[0][0]] = items[0][1]
        with self.assertRaises(ob.RefusedError):
            ob.publish_objects(items, store)

    def test_a_run_stopped_after_the_first_of_three_is_completed_by_a_rerun(self) -> None:
        items = _items(3)
        store = FakeStore(fail_on_put=2)  # the second upload fails after the first has stored
        with self.assertRaises(ob.StoreError):
            ob.publish_objects(items, store)
        self.assertEqual(len(store.objects), 1)
        store.fail_on_put = None
        done = ob.publish_objects(items, store)
        self.assertEqual(len(done), 3)
        self.assertEqual(len(store.objects), 3)
        self.assertTrue(done[0].startswith("already stored, identical"))
        self.assertTrue(done[1].startswith("wrote"))

    def test_a_key_outside_the_attestation_folder_is_refused_before_any_put(self) -> None:
        store = FakeStore()
        with self.assertRaises(ob.RefusedError):
            ob.publish_objects([("release-records/v1/x.json", b"{}")], store)
        self.assertEqual(store.puts, 0)

    def test_the_aws_store_reads_a_precondition_refusal_as_already_stored(self) -> None:
        refused = subprocess.CompletedProcess(
            args=[], returncode=255, stdout=b"",
            stderr=b"An error occurred (PreconditionFailed) when calling the PutObject operation",
        )
        store = ob.AwsCliStore("https://example.invalid", "bucket", run=lambda *a, **k: refused)
        self.assertFalse(store.put_if_absent("release-records/v1/attestations/" + TENANT_HEX + "/manifest.json", b"x"))

    def test_the_aws_store_reports_any_other_refusal_as_an_error(self) -> None:
        denied = subprocess.CompletedProcess(
            args=[], returncode=255, stdout=b"",
            stderr=b"An error occurred (AccessDenied) when calling the PutObject operation",
        )
        store = ob.AwsCliStore("https://example.invalid", "bucket", run=lambda *a, **k: denied)
        with self.assertRaises(ob.StoreError):
            store.put_if_absent("release-records/v1/attestations/" + TENANT_HEX + "/manifest.json", b"x")


if __name__ == "__main__":
    unittest.main()

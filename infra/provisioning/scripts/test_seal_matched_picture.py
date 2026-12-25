"""Tests for seal_matched_picture.py. The record tests use the real age and
age-keygen; they skip with a message when the tools are absent, and fail when
the CI variable is set. The store is in memory and the picture bytes are
generated patterns. No key or identity is printed. See seal_matched_picture.md.
"""

from __future__ import annotations

import dataclasses
import datetime
import hashlib
import io
import os
import re
import shutil
import stat
import subprocess
import tarfile
import tempfile
import unittest
from collections.abc import Callable, Mapping, Sequence
from unittest import mock

import erase_tenant_media as em
import seal_matched_picture as sm

FOLDER = "folderaaaaaaaaaa1"
BUCKET = "shard-one"
IMAGES = f"{FOLDER}/content/images/"
OBJECT = f"{IMAGES}2026/12/photo.png"
REGISTER = [em.RegisteredTenant("tenant-a", FOLDER, BUCKET)]
CONTEXT: Mapping[str, object] = {"match_class": "exact", "source": "upload", "tier": 1}
WHEN = datetime.datetime(2026, 12, 23, 1, 2, 3, tzinfo=datetime.UTC)
KEYGEN_ARGV0 = "age-keygen"


def clock() -> datetime.datetime:
    return WHEN


def pattern(seed: int, size: int) -> bytes:
    return bytes((seed + index) % 256 for index in range(size))


def version(key: str, version_id: str, latest: bool = False) -> em.ObjectVersion:
    return em.ObjectVersion(key, version_id, "version", latest)


def marker(key: str, version_id: str) -> em.ObjectVersion:
    return em.ObjectVersion(key, version_id, "delete_marker", False)


FAMILY_KEYS = {
    version(OBJECT, "v2", True),
    version(OBJECT, "v1"),
    version(f"{IMAGES}2026/12/photo_o.png", "o1"),
    version(f"{IMAGES}size/w600/2026/12/photo.png", "s1"),
    version(f"{IMAGES}size/w600/format/webp/2026/12/photo.png", "f1"),
    marker(OBJECT, "m1"),
}
OTHERS = {
    version(f"{IMAGES}2026/12/photo-2.png", "x1"),
    version(f"{IMAGES}2026/12/my-photo.png", "x2"),
    version(f"{IMAGES}2026/11/photo.png", "x3"),
    version(f"{FOLDER}/content/files/photo.png", "x4"),
}


class FakeStore:
    """A versioned store in memory. Records deletions and reads."""

    def __init__(self, objects: Mapping[em.ObjectVersion, bytes]) -> None:
        self.objects = dict(objects)
        self.deleted: list[em.ObjectVersion] = []
        self.reads = 0
        self.fail_read_at: int | None = None
        self.on_first_read: Callable[[], None] | None = None

    def list_versions(self, prefix: str) -> list[em.ObjectVersion]:
        return sorted(v for v in self.objects if v.key.startswith(prefix))

    def delete_version(self, version_: em.ObjectVersion) -> None:
        self.deleted.append(version_)

    def read_version(self, version_: em.ObjectVersion) -> bytes:
        self.reads += 1
        if self.on_first_read is not None and self.reads == 1:
            self.on_first_read()
        if self.fail_read_at == self.reads:
            raise em.StoreError("read failed", 500)
        return self.objects[version_]


def standard_store() -> FakeStore:
    objects: dict[em.ObjectVersion, bytes] = {}
    for index, key in enumerate(sorted(FAMILY_KEYS | OTHERS, key=lambda v: (v.key, v.version_id))):
        objects[key] = pattern(index, 40 + index) if key.kind == "version" else b""
    return FakeStore(objects)


def family_of(store: FakeStore) -> list[em.ObjectVersion]:
    return sm.family_versions(store.list_versions(em.folder_prefix(FOLDER)), FOLDER, OBJECT)


def retar(tar_bytes: bytes, change: Callable[[str, bytes], bytes]) -> bytes:
    out = io.BytesIO()
    with (
        tarfile.open(fileobj=io.BytesIO(tar_bytes), mode="r:") as source,
        tarfile.open(fileobj=out, mode="w") as target,
    ):
        for info in source.getmembers():
            handle = source.extractfile(info)
            if handle is None:
                raise AssertionError("a member has no data")
            data = change(info.name, handle.read())
            new = tarfile.TarInfo(info.name)
            new.size = len(data)
            new.mode = info.mode
            target.addfile(new, io.BytesIO(data))
    return out.getvalue()


def flip_first_byte(data: bytes) -> bytes:
    return bytes([data[0] ^ 1]) + data[1:] if data else data


class Runner:
    """Runs the real tools and records every argv. Can edit the bytes going into
    encryption or coming out of decryption, to test the checks."""

    def __init__(
        self,
        *,
        edit_encrypt_input: Callable[[bytes], bytes] | None = None,
        edit_decrypted: Callable[[bytes], bytes] | None = None,
    ) -> None:
        self.argvs: list[list[str]] = []
        self.identities: list[bytes] = []
        self.edit_encrypt_input = edit_encrypt_input
        self.edit_decrypted = edit_decrypted

    def __call__(self, argv: Sequence[str], stdin: bytes) -> bytes:
        self.argvs.append(list(argv))
        if len(argv) > 1 and argv[1] == "-r" and self.edit_encrypt_input is not None:
            stdin = self.edit_encrypt_input(stdin)
        out = sm.run_command(argv, stdin)
        if len(argv) > 1 and argv[1] == "-d" and self.edit_decrypted is not None:
            out = self.edit_decrypted(out)
        if argv[0] == KEYGEN_ARGV0:
            self.identities.append(out)
        return out


FAKE_RECIPIENT = "age1" + "q" * 58


class SealRefusalTests(unittest.TestCase):
    """Rules that refuse before any record is made. These need no age."""

    def setUp(self) -> None:
        self.directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.directory, True)

    def seal(
        self,
        store: FakeStore,
        *,
        evidence_recipient: str = FAKE_RECIPIENT,
        directory: str | None = None,
        context: Mapping[str, object] = CONTEXT,
        when: Callable[[], datetime.datetime] = clock,
    ) -> sm.SealedProof:
        return sm.seal(
            store=store,
            register=REGISTER,
            folder=FOLDER,
            bucket=BUCKET,
            object_key=OBJECT,
            context=context,
            evidence_recipient=evidence_recipient,
            directory=self.directory if directory is None else directory,
            clock=when,
            run=StandInTools(),
        )

    def test_family_is_exact_and_matches_the_adapter_naming(self) -> None:
        store = standard_store()
        found = set(family_of(store))
        self.assertEqual(found, FAMILY_KEYS)
        self.assertFalse(found & OTHERS)

    def test_original_given_gives_the_same_family(self) -> None:
        store = standard_store()
        found = sm.family_versions(store.list_versions(em.folder_prefix(FOLDER)), FOLDER, f"{IMAGES}2026/12/photo_o.png")
        self.assertEqual(set(found), FAMILY_KEYS)

    def test_family_key_takes_off_size_format_and_original(self) -> None:
        self.assertEqual(sm.family_key("2026/12/photo_o.png"), "2026/12/photo.png")
        self.assertEqual(sm.family_key("size/w600/format/webp/2026/12/photo.png"), "2026/12/photo.png")
        self.assertEqual(sm.family_key("size/w600/2026/12/a.b.png"), "2026/12/a.b.png")
        self.assertEqual(sm.family_key(".hidden"), ".hidden")
        self.assertEqual(sm.family_key("2026/12/photo.png"), "2026/12/photo.png")

    def test_object_outside_images_is_refused(self) -> None:
        with self.assertRaises(em.Refusal):
            sm.family_versions([], FOLDER, f"{FOLDER}/content/files/a.png")

    def test_empty_family_is_refused_and_nothing_is_read(self) -> None:
        store = FakeStore({version(f"{IMAGES}size/w600/2026/12/photo.png", "s1"): b"x"})
        with self.assertRaises(em.Refusal):
            self.seal(store)
        self.assertEqual(store.reads, 0)
        self.assertEqual(os.listdir(self.directory), [])

    def test_null_and_empty_version_ids_are_refused(self) -> None:
        for bad in ("null", ""):
            store = standard_store()
            store.objects[version(OBJECT, bad)] = b"x"
            with self.assertRaises(em.Refusal):
                self.seal(store)
            self.assertEqual(store.reads, 0)

    def test_read_failure_at_third_version_gives_no_proof_and_deletes_nothing(self) -> None:
        store = standard_store()
        store.fail_read_at = 3
        with self.assertRaises(em.StoreError):
            self.seal(store)
        self.assertEqual(store.deleted, [])
        self.assertEqual(os.listdir(self.directory), [])

    def test_held_bytes_over_the_cap_refuse_with_no_record(self) -> None:
        store = standard_store()
        with mock.patch.object(sm, "MAX_HELD_BYTES", 100), self.assertRaises(em.Refusal):
            self.seal(store)
        self.assertEqual(os.listdir(self.directory), [])

    def test_evidence_recipient_must_be_one_age_key(self) -> None:
        store = standard_store()
        for bad in ("", "age1short", "AGE1" + "q" * 58, "age1" + "b" * 58, "x" + "age1" + "q" * 58, "age1" + "q" * 58 + "\n"):
            with self.assertRaises(em.Refusal):
                self.seal(store, evidence_recipient=bad)
        self.assertEqual(store.reads, 0)

    def test_directory_must_be_private_and_real(self) -> None:
        store = standard_store()
        parent = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, parent, True)
        link = os.path.join(parent, "link")
        os.symlink(self.directory, link)
        for bad in (link, os.path.join(self.directory, "missing")):
            with self.assertRaises(em.Refusal):
                self.seal(store, directory=bad)
        os.chmod(self.directory, 0o750)
        with self.assertRaises(em.Refusal):
            self.seal(store)
        os.chmod(self.directory, 0o700)
        self.assertEqual(stat.S_IMODE(os.lstat(self.directory).st_mode), 0o700)

    def test_context_must_be_json(self) -> None:
        with self.assertRaises(em.Refusal):
            self.seal(standard_store(), context={"when": object()})
        with self.assertRaises(em.Refusal):
            self.seal(standard_store(), context={"score": float("nan")})

    def test_clock_without_zone_is_refused(self) -> None:
        with self.assertRaises(em.Refusal):
            self.seal(standard_store(), when=lambda: datetime.datetime(2026, 1, 1))


def cover(store: FakeStore) -> None:
    """Puts a newer version on the picture, as covering it with a blank does."""
    for old in [v for v in store.objects if v.key == OBJECT and v.is_latest]:
        store.objects[version(OBJECT, old.version_id, False)] = store.objects.pop(old)
    store.objects[version(OBJECT, "blank", True)] = b"blank"


class StandInTools:
    """Answers for age and age-keygen without encrypting: for the rules around
    the record file, not for the encryption."""

    def __init__(self, on_open: Callable[[str], None] | None = None) -> None:
        self.on_open = on_open
        self.sealed = b""

    def __call__(self, argv: Sequence[str], stdin: bytes) -> bytes:
        if argv[1:2] == ["-r"]:
            self.sealed = stdin
            return b"sealed:" + stdin
        if argv[1:2] == ["-d"]:
            if self.on_open is not None:
                self.on_open(argv[-1])
            return self.sealed
        return b"# public key: " + FAKE_RECIPIENT.encode("ascii") + b"\n" + sm.SECRET_KEY_MARKER + b"TEST\n"


class RecordFileTests(unittest.TestCase):
    """What is left on disk, and what may be deleted. These need no age."""

    def setUp(self) -> None:
        self.directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.directory, True)

    def seal(self, store: FakeStore, tools: StandInTools) -> sm.SealedProof:
        return sm.seal(
            store=store,
            register=REGISTER,
            folder=FOLDER,
            bucket=BUCKET,
            object_key=OBJECT,
            context=CONTEXT,
            evidence_recipient=FAKE_RECIPIENT,
            directory=self.directory,
            clock=clock,
            run=tools,
        )

    def only_an_unproven_file_is_left(self) -> None:
        names = os.listdir(self.directory)
        self.assertEqual(len(names), 1)
        self.assertTrue(names[0].endswith(sm.UNPROVEN_SUFFIX))

    def test_the_record_has_no_proven_name_while_it_is_read_back(self) -> None:
        seen: list[str] = []

        def look(path: str) -> None:
            seen.extend(os.listdir(self.directory))

        proof = self.seal(standard_store(), StandInTools(on_open=look))
        self.assertEqual(len(seen), 1)
        self.assertTrue(seen[0].endswith(sm.UNPROVEN_SUFFIX))
        self.assertEqual(os.listdir(self.directory), [os.path.basename(proof.path)])

    def test_an_unexpected_error_in_the_read_back_leaves_no_proven_name(self) -> None:
        def fail(path: str) -> None:
            raise MemoryError

        with self.assertRaises(MemoryError):
            self.seal(standard_store(), StandInTools(on_open=fail))
        self.only_an_unproven_file_is_left()

    def test_a_file_replaced_during_the_read_back_is_not_proven(self) -> None:
        def replace(path: str) -> None:
            with open(path, "wb") as handle:
                handle.write(b"another file")

        with self.assertRaises(sm.RecordNotProven):
            self.seal(standard_store(), StandInTools(on_open=replace))
        self.only_an_unproven_file_is_left()

    def test_an_existing_record_is_never_replaced(self) -> None:
        taken = os.path.join(self.directory, "taken.age")
        with open(taken, "wb") as handle:
            handle.write(b"first")
        with mock.patch.object(sm, "_record_name", return_value="taken.age"), self.assertRaises(em.Refusal):
            self.seal(standard_store(), StandInTools())
        with open(taken, "rb") as handle:
            self.assertEqual(handle.read(), b"first")

    def test_the_proof_holds_the_digest_of_each_sealed_version(self) -> None:
        store = standard_store()
        proof = self.seal(store, StandInTools())
        for item in family_of(store):
            wanted = hashlib.sha256(store.objects[item]).hexdigest() if item.kind == "version" else None
            self.assertEqual(proof.digests.get((item.key, item.version_id, item.kind)), wanted)

    def test_a_proof_cannot_be_made_by_hand(self) -> None:
        with self.assertRaises(TypeError):
            sm.SealedProof(path="record.age", sha256="", covered=frozenset(), digests={}, token=object())

    def test_a_proof_cannot_be_widened(self) -> None:
        proof = self.seal(standard_store(), StandInTools())
        with self.assertRaises((TypeError, ValueError)):
            widen: Callable[..., object] = dataclasses.replace
            widen(proof, covered=frozenset())

    def refused(self, store: FakeStore, proof: sm.SealedProof, item: em.ObjectVersion) -> None:
        with self.assertRaises(em.Refusal):
            sm.delete_proven(store, proof, item)
        self.assertEqual(store.deleted, [])

    def test_an_older_version_stored_after_the_seal_is_never_deleted(self) -> None:
        store = standard_store()
        proof = self.seal(store, StandInTools())
        later = version(OBJECT, "later", False)
        store.objects[later] = b"stored after the seal"
        self.refused(store, proof, later)

    def test_the_newest_version_is_never_deleted(self) -> None:
        store = standard_store()
        proof = self.seal(store, StandInTools())
        self.refused(store, proof, version(OBJECT, "v2", True))

    def test_the_store_is_asked_and_not_the_caller(self) -> None:
        store = standard_store()
        proof = self.seal(store, StandInTools())
        self.refused(store, proof, version(OBJECT, "v2", False))

    def test_the_newest_delete_marker_is_never_deleted(self) -> None:
        store = standard_store()
        store.objects[version(OBJECT, "v2", False)] = store.objects.pop(version(OBJECT, "v2", True))
        store.objects.pop(marker(OBJECT, "m1"))
        store.objects[em.ObjectVersion(OBJECT, "m1", "delete_marker", True)] = b""
        proof = self.seal(store, StandInTools())
        self.refused(store, proof, marker(OBJECT, "m1"))

    def test_nothing_is_deleted_when_no_version_reads_as_the_newest(self) -> None:
        store = standard_store()
        proof = self.seal(store, StandInTools())
        store.objects[version(OBJECT, "v2", False)] = store.objects.pop(version(OBJECT, "v2", True))
        self.refused(store, proof, version(OBJECT, "v1"))

    def test_a_version_the_store_no_longer_lists_is_refused(self) -> None:
        store = standard_store()
        proof = self.seal(store, StandInTools())
        store.objects.pop(version(OBJECT, "v1"))
        self.refused(store, proof, version(OBJECT, "v1"))

    def test_the_list_of_sealed_versions_is_what_the_older_copies_mode_reads(self) -> None:
        proof = self.seal(standard_store(), StandInTools())
        path = os.path.join(self.directory, "versions.json")
        sm.write_sealed_versions(proof, OBJECT, path)
        self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
        self.assertEqual(
            em.read_sealed_versions(path, OBJECT),
            em.SealedList(
                frozenset({("v2", "version"), ("v1", "version"), ("m1", "delete_marker")}),
                os.path.abspath(proof.path),
                proof.sha256,
            ),
        )
        with self.assertRaises(em.Refusal):
            sm.write_sealed_versions(proof, OBJECT, path)
        with self.assertRaises(em.Refusal):
            sm.write_sealed_versions(proof, f"{IMAGES}2026/11/photo.png", f"{path}.other")
        self.assertFalse(os.path.exists(f"{path}.other"))

    def test_a_version_that_is_no_longer_the_newest_is_deleted(self) -> None:
        store = standard_store()
        proof = self.seal(store, StandInTools())
        cover(store)
        sm.delete_proven(store, proof, version(OBJECT, "v2", True))
        self.assertEqual(store.deleted, [version(OBJECT, "v2", False)])


def _require_age() -> None:
    if shutil.which("age") is None or shutil.which("age-keygen") is None:
        message = "age and age-keygen are not on PATH"
        if os.environ.get("CI"):
            raise AssertionError(message)
        raise unittest.SkipTest(message)


class SealedRecordTests(unittest.TestCase):
    """Record tests against the real age. Built in setUp so a missing tool
    skips, or fails under CI, before anything else runs."""

    def setUp(self) -> None:
        _require_age()
        self.keys = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.keys, True)
        self.directory = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.directory, True)
        self.evidence_file = os.path.join(self.keys, "evidence.txt")
        subprocess.run(["age-keygen", "-o", self.evidence_file], check=True, capture_output=True)
        self.evidence_public = self.public_key_of(self.evidence_file)

    @staticmethod
    def public_key_of(path: str) -> str:
        with open(path, encoding="ascii") as handle:
            for line in handle:
                if line.startswith("# public key: "):
                    return line[len("# public key: ") :].strip()
        raise AssertionError("no public key line")

    def seal(self, store: FakeStore, run: Runner | None = None) -> sm.SealedProof:
        return sm.seal(
            store=store,
            register=REGISTER,
            folder=FOLDER,
            bucket=BUCKET,
            object_key=OBJECT,
            context=CONTEXT,
            evidence_recipient=self.evidence_public,
            directory=self.directory,
            clock=clock,
            run=run if run is not None else Runner(),
        )

    def open_with_evidence(self, path: str) -> dict[str, bytes]:
        plain = subprocess.run(
            ["age", "-d", "-i", self.evidence_file, path], check=True, capture_output=True
        ).stdout
        members: dict[str, bytes] = {}
        with tarfile.open(fileobj=io.BytesIO(plain), mode="r:") as archive:
            for info in archive.getmembers():
                handle = archive.extractfile(info)
                assert handle is not None
                members[info.name] = handle.read()
        return members

    def test_clean_record_holds_every_version_byte_for_byte(self) -> None:
        store = standard_store()
        proof = self.seal(store)
        members = self.open_with_evidence(proof.path)
        self.assertEqual(sorted(proof.covered), sorted((v.key, v.version_id, v.kind) for v in family_of(store)))
        stored = [name for name in members if name.startswith("item-")]
        self.assertEqual(len(stored), 5)
        for version_ in family_of(store):
            if version_.kind == "version":
                self.assertEqual(members[self.member_of(store, version_)], store.objects[version_])

    def member_of(self, store: FakeStore, wanted: em.ObjectVersion) -> str:
        count = 0
        for version_ in family_of(store):
            if version_.kind == "version":
                count += 1
                if version_ == wanted:
                    return f"item-{count:04d}"
        raise AssertionError("not a version")

    def test_sabotage_a_record_holds_every_version(self) -> None:
        store = standard_store()
        proof = self.seal(store)
        manifest_members = self.open_with_evidence(proof.path)
        self.assertIn("manifest.json", manifest_members)
        self.assertEqual(len([n for n in manifest_members if n.startswith("item-")]), 5)
        for version_ in family_of(store):
            self.assertTrue(proof.covers(version_))

    def test_sabotage_b_every_item_byte_matches_the_store(self) -> None:
        store = standard_store()
        proof = self.seal(store)
        members = self.open_with_evidence(proof.path)
        for version_ in family_of(store):
            if version_.kind == "version":
                self.assertEqual(members[self.member_of(store, version_)], store.objects[version_])

    def test_one_byte_difference_in_the_file_is_refused(self) -> None:
        store = standard_store()

        def tamper(tar_bytes: bytes) -> bytes:
            return retar(tar_bytes, lambda name, data: flip_first_byte(data) if name == "item-0001" else data)

        with self.assertRaises(sm.RecordNotProven):
            self.seal(store, Runner(edit_encrypt_input=tamper))
        self.assertEqual(store.deleted, [])
        names = os.listdir(self.directory)
        self.assertEqual(len(names), 1)
        self.assertTrue(names[0].endswith(sm.UNPROVEN_SUFFIX))

    def test_sabotage_c_read_back_refuses_a_record_that_differs(self) -> None:
        store = standard_store()

        def tamper(plain: bytes) -> bytes:
            return retar(plain, lambda name, data: flip_first_byte(data) if name == "item-0002" else data)

        with self.assertRaises(sm.RecordNotProven):
            self.seal(store, Runner(edit_decrypted=tamper))
        self.assertTrue(all(not n.endswith(sm.RECORD_SUFFIX) for n in os.listdir(self.directory)))

    def test_version_after_the_listing_is_not_covered(self) -> None:
        store = standard_store()
        late = version(OBJECT, "late", True)

        def add_late() -> None:
            store.objects[late] = b"late bytes"

        store.on_first_read = add_late
        proof = self.seal(store)
        self.assertFalse(proof.covers(late))

    def test_run_key_not_on_disk_and_not_in_argv(self) -> None:
        run = Runner()
        proof = self.seal(standard_store(), run)
        self.assertEqual(len(run.identities), 1)
        secret = next(line for line in run.identities[0].splitlines() if line.startswith(b"AGE-SECRET-KEY-1"))
        for argv in run.argvs:
            self.assertNotIn(secret.decode("ascii"), " ".join(argv))
        for name in os.listdir(self.directory):
            with open(os.path.join(self.directory, name), "rb") as handle:
                self.assertNotIn(secret, handle.read())
        self.assertTrue(os.path.exists(proof.path))

    def test_record_name_and_mode_carry_no_picture_name(self) -> None:
        proof = self.seal(standard_store())
        name = os.path.basename(proof.path)
        self.assertRegex(name, re.compile(r"^20261223T010203Z-[0-9a-f]{16}\.age$"))
        self.assertEqual(stat.S_IMODE(os.lstat(proof.path).st_mode), 0o600)

    def test_delete_proven_deletes_only_a_covered_version(self) -> None:
        store = standard_store()
        proof = self.seal(store)
        covered = next(v for v in family_of(store) if v.kind == "version")
        sm.delete_proven(store, proof, covered)
        self.assertEqual(store.deleted, [covered])
        with self.assertRaises(em.Refusal):
            sm.delete_proven(store, proof, version(f"{IMAGES}2026/12/photo-2.png", "x1"))
        self.assertEqual(store.deleted, [covered])

    def test_delete_proven_refuses_when_the_record_changed(self) -> None:
        store = standard_store()
        proof = self.seal(store)
        covered = next(v for v in family_of(store) if v.kind == "version")
        with open(proof.path, "ab") as handle:
            handle.write(b"x")
        with self.assertRaises(em.Refusal):
            sm.delete_proven(store, proof, covered)
        self.assertEqual(store.deleted, [])

    def test_sabotage_d_delete_proven_refuses_an_uncovered_version(self) -> None:
        store = standard_store()
        proof = self.seal(store)
        with self.assertRaises(em.Refusal):
            sm.delete_proven(store, proof, version(f"{IMAGES}2026/12/photo-2.png", "x1"))
        self.assertEqual(store.deleted, [])

    def test_sabotage_e_family_is_exact_not_by_name_start(self) -> None:
        store = standard_store()
        self.assertNotIn(version(f"{IMAGES}2026/12/photo-2.png", "x1"), family_of(store))
        self.assertNotIn(version(f"{IMAGES}2026/12/my-photo.png", "x2"), family_of(store))
        self.assertNotIn(version(f"{IMAGES}2026/11/photo.png", "x3"), family_of(store))


if __name__ == "__main__":
    unittest.main()

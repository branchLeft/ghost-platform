#!/usr/bin/env python3
"""Unit tests for restore_drill.py. Every docker call is faked except the
`age` and `age-keygen` ones, which FakeDocker runs against the real local
`age` binary with each bind mount mapped back to its host path, so the
recipient check and the erasure proof are exercised on real ciphertext.
The real-container proof is prove-restore-drill.sh."""

from __future__ import annotations

import contextlib
import dataclasses
import datetime
import gc
import io
import os
import pathlib
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
import warnings
from unittest import mock

import backup_manifest as bm
import restore_drill as rd

HAVE_AGE = shutil.which("age") is not None and shutil.which("age-keygen") is not None
HAVE_AGE_PQ = HAVE_AGE and subprocess.run(
    ["age-keygen", "-pq", "-o", os.devnull], capture_output=True
).returncode == 0
DIGEST = "@sha256:" + "a" * 64
NOW = datetime.datetime(2026, 10, 4, 4, 20, tzinfo=datetime.timezone.utc)


def _completed(argv, code=0, out="", err=""):
    return subprocess.CompletedProcess(argv, code, out, err)


def _env(**overrides):
    env = {
        "BACKUP_DRILL_COPY_PRIMARY_BUCKET": "b1",
        "BACKUP_DRILL_COPY_PRIMARY_ENDPOINT": "fsn1.example",
        "BACKUP_DRILL_COPY_PRIMARY_REGION": "fsn1",
        "BACKUP_DRILL_COPY_PRIMARY_ACCESS_KEY_ID": "AK",
        "BACKUP_DRILL_COPY_PRIMARY_SECRET_ACCESS_KEY": "SK",
        "BACKUP_DRILL_RECOVERY_IMAGE": "ghcr.io/x/recovery" + DIGEST,
        "BACKUP_DRILL_MYSQL_IMAGE": "mysql:8.0" + DIGEST,
        "BACKUP_DRILL_GHOST_IMAGE": "ghcr.io/x/ghost" + DIGEST,
        "BACKUP_DRILL_SIDECAR_IMAGE": "ghcr.io/x/sidecar" + DIGEST,
    }
    env.update(overrides)
    return {k: v for k, v in env.items() if v is not None}


def _keygen(directory: pathlib.Path, name: str) -> tuple[pathlib.Path, str]:
    path = directory / f"{name}.key"
    subprocess.run(["age-keygen", "-o", str(path)], check=True, capture_output=True)
    recipient = next(
        line.split(": ", 1)[1] for line in path.read_text().splitlines() if line.startswith("# public key: ")
    )
    return path, recipient


def _encrypt(data: bytes, *recipients: str) -> bytes:
    argv = ["age"]
    for recipient in recipients:
        argv += ["-r", recipient]
    return subprocess.run(argv, input=data, capture_output=True, check=True).stdout


class FakeDocker:
    """Answers the drill's docker calls. `docker run --network none` calls
    run the real local age/age-keygen with mounts mapped; mysql calls on the
    drill network are answered from `snapshot`; everything else succeeds."""

    def __init__(self, *, snapshot="SITE\t1\t2\t3\tNEWEST POST\n", snapshot_code=0, fail=None):
        self.calls: list[list[str]] = []
        self.envs: list[dict] = []
        self.kwargs: list[dict] = []
        self.snapshot = snapshot
        self.snapshot_code = snapshot_code
        self.fail = fail or {}
        self.imports = 0

    def __call__(self, argv, **kwargs):
        self.calls.append(list(argv))
        self.envs.append(dict(kwargs.get("env") or {}))
        self.kwargs.append(dict(kwargs))
        for marker, result in self.fail.items():
            if marker in " ".join(argv):
                return result(argv) if callable(result) else result
        if argv[:2] == ["docker", "run"] and "--network" in argv and argv[argv.index("--network") + 1] == "none":
            return self._local_age(argv, kwargs)
        if argv[:2] == ["docker", "run"] and "mysql" in argv:
            return self._mysql(argv, kwargs)
        if argv[:2] == ["docker", "port"]:
            port = 49001 if argv[-1].startswith(str(rd.SIDECAR_PORT)) else 49000
            return _completed(argv, out=f"127.0.0.1:{port}\n[::1]:{port}\n")
        return _completed(argv)

    def _local_age(self, argv, kwargs):
        mounts = {}
        index = 2
        while index < len(argv):
            if argv[index] == "-v":
                host, container, _ = argv[index + 1].split(":")
                mounts[container] = host
                index += 2
            elif argv[index] in ("--rm", "-i"):
                index += 1
            elif argv[index] in ("--network", "--log-driver", "--user"):
                index += 2
            else:
                break
        command = [mounts.get(part, part) for part in argv[index + 1:]]
        return subprocess.run(command, input=kwargs.get("input"), capture_output=True, check=False)

    def _mysql(self, argv, kwargs):
        if "SELECT 1;" in argv:
            return _completed(argv)
        if "SHOW DATABASES;" in argv:
            return _completed(argv, out="information_schema\nmysql\nperformance_schema\nsys\n")
        if rd.SNAPSHOT_QUERY in argv:
            err = "" if self.snapshot_code == 0 else "ERROR 1049 (42000): Unknown database"
            return _completed(argv, code=self.snapshot_code, out=self.snapshot, err=err)
        if kwargs.get("stdin") is not None:
            self.imports += 1
        return _completed(argv)

    def ran(self, fragment: str) -> bool:
        return any(fragment in " ".join(call) for call in self.calls)


class FakeStore:
    def __init__(self, objects: dict[str, dict[str, bytes]]):
        self.objects = objects

    def list(self, copy, prefix):
        return sorted(k for k in self.objects.get(copy.name, {}) if k.startswith(prefix))

    def get(self, copy, key):
        return self.objects[copy.name][key]

    def head_bytes(self, copy, key, length):
        return self.objects[copy.name][key][:length]


class FakeHttp:
    """Ghost answers 200 with `body`; the sidecar answers 503 while the
    flag exists and 200 once it is gone. Records the order of events."""

    def __init__(self, flag_root: pathlib.Path, body: str):
        self.flag_root = flag_root
        self.body = body
        self.events: list[str] = []

    def _flag_set(self) -> bool:
        return any(self.flag_root.glob(f"run-*/{rd.FLAG_NAME}"))

    def __call__(self, url, timeout_s):
        if url.endswith("/healthz"):
            status = 503 if self._flag_set() else 200
            self.events.append(f"sidecar:{status}")
            return status, ""
        self.events.append("ghost:flag-set" if self._flag_set() else "ghost:flag-clear")
        return 200, self.body


class Clock:
    def __init__(self):
        self.t = 0.0

    def __call__(self):
        self.t += 1.0
        return self.t


class ConfigTests(unittest.TestCase):
    def test_primary_only(self):
        config = rd.config_from_env(_env())
        self.assertEqual([c.name for c in config.copies], ["primary"])
        self.assertEqual(config.copies[0].key_prefix, "dumps/")
        self.assertEqual(config.max_backup_age_s, rd.DEFAULT_MAX_BACKUP_AGE_HOURS * 3600)
        self.assertNotIn("SK", repr(config.copies[0]))

    def test_environment_cannot_disable_the_tmpfs_check(self):
        for value in ("0", "1", ""):
            with self.subTest(value=value), self.assertRaisesRegex(rd.DrillConfigError, "tmpfs check"):
                rd.config_from_env(_env(BACKUP_DRILL_REQUIRE_VOLATILE_WORK_DIR=value))
        self.assertTrue(rd.config_from_env(_env()).require_volatile_work_dir)

    def test_main_refuses_the_environment_override(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            env = _env(BACKUP_DRILL_REQUIRE_VOLATILE_WORK_DIR="0", BACKUP_DRILL_FLAG_ROOT=str(root / "f"),
                       BACKUP_DRILL_METRICS_DIR=str(root / "m"))
            docker = FakeDocker()
            hooks = rd.Hooks(runner=docker, now=lambda: NOW)
            with contextlib.redirect_stderr(io.StringIO()) as err:
                code = rd.main(["--tenants-file", str(root / "t")], hooks=hooks, environ=env)
        self.assertNotEqual(code, 0)
        self.assertIn("tmpfs check", err.getvalue())
        self.assertEqual(docker.calls, [])

    def test_both_copies_in_order(self):
        extra = {f"BACKUP_DRILL_COPY_SECONDARY_{s}": "v" for s in ("BUCKET", "ENDPOINT", "REGION", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY")}
        config = rd.config_from_env(_env(**extra, BACKUP_DRILL_COPY_SECONDARY_OBJECT_KEY_PREFIX="db/"))
        self.assertEqual([c.name for c in config.copies], ["primary", "secondary"])
        self.assertEqual(config.copies[1].key_prefix, "db/")

    def test_missing_primary_refused(self):
        with self.assertRaisesRegex(rd.DrillConfigError, "PRIMARY_BUCKET"):
            rd.config_from_env(_env(BACKUP_DRILL_COPY_PRIMARY_BUCKET=None))

    def test_partial_secondary_refused(self):
        with self.assertRaisesRegex(rd.DrillConfigError, "secondary"):
            rd.config_from_env(_env(BACKUP_DRILL_COPY_SECONDARY_BUCKET="b2"))

    def test_tagged_image_refused(self):
        with self.assertRaisesRegex(rd.DrillConfigError, "GHOST_IMAGE"):
            rd.config_from_env(_env(BACKUP_DRILL_GHOST_IMAGE="ghcr.io/x/ghost:latest"))

    def test_bad_max_age_refused(self):
        with self.assertRaisesRegex(rd.DrillConfigError, "not a number"):
            rd.config_from_env(_env(BACKUP_DRILL_MAX_BACKUP_AGE_HOURS="soon"))
        with self.assertRaisesRegex(rd.DrillConfigError, "positive"):
            rd.config_from_env(_env(BACKUP_DRILL_MAX_BACKUP_AGE_HOURS="0"))


class ChoiceTests(unittest.TestCase):
    def test_consecutive_weeks_alternate_two_copies(self):
        start = datetime.datetime(2026, 12, 20, tzinfo=datetime.timezone.utc)
        picks = [rd.choose_for_week(["primary", "secondary"], start + datetime.timedelta(weeks=n)) for n in range(6)]
        for first, second in zip(picks, picks[1:]):
            self.assertNotEqual(first, second)

    def test_one_copy_is_always_chosen(self):
        self.assertEqual(rd.choose_for_week(["primary"], NOW), "primary")

    def test_nothing_to_choose(self):
        with self.assertRaises(rd.DrillConfigError):
            rd.choose_for_week([], NOW)


@unittest.skipUnless(HAVE_AGE, "needs the age binary")
class RecipientCheckTests(unittest.TestCase):
    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        _, self.r1 = _keygen(self.dir, "one")
        _, self.r2 = _keygen(self.dir, "two")

    def test_one_x25519_recipient_passes(self):
        rd.check_single_recipient(_encrypt(b"x", self.r1), "obj")

    def test_two_recipients_fail(self):
        with self.assertRaisesRegex(rd.RecipientAuditError, "names 2 recipients"):
            rd.check_single_recipient(_encrypt(b"x", self.r1, self.r2), "obj")

    def test_not_age_fails(self):
        with self.assertRaisesRegex(rd.RecipientAuditError, "not an age v1"):
            rd.check_single_recipient(b"-- MySQL dump\n", "obj")

    def test_truncated_header_fails(self):
        with self.assertRaisesRegex(rd.RecipientAuditError, "no end of age header"):
            rd.check_single_recipient(b"age-encryption.org/v1\n-> X25519 abc\n", "obj")

    def test_non_x25519_recipient_fails(self):
        with self.assertRaisesRegex(rd.RecipientAuditError, "not an X25519"):
            rd.check_single_recipient(b"age-encryption.org/v1\n-> scrypt salt 18\nbody\n--- mac\n", "obj")


# A post-quantum (age1pq1) recipient wraps the file key with the hybrid
# mlkem768x25519 stanza. The header is checked structurally, so a synthetic
# header with dummy text exercises the same code path without running age.
PQ_STANZA_HEADER = (
    b"age-encryption.org/v1\n"
    b"-> mlkem768x25519 ZHVtbXk\n"
    + b"QUJD" * 24 + b"\n" * 1
    + b"--- bWFj\n"
)
X25519_STANZA_HEADER = b"age-encryption.org/v1\n-> X25519 ZHVtbXk\nQUJD\n--- bWFj\n"


class PostQuantumRecipientTests(unittest.TestCase):
    def test_one_mlkem768x25519_recipient_passes(self):
        rd.check_single_recipient(PQ_STANZA_HEADER, "obj")

    def test_mlkem_stanza_with_second_x25519_recipient_fails(self):
        two = PQ_STANZA_HEADER.replace(b"--- bWFj", b"-> X25519 ZHVtbXk\nQUJD\n--- bWFj")
        with self.assertRaisesRegex(rd.RecipientAuditError, "names 2 recipients"):
            rd.check_single_recipient(two, "obj")

    def test_two_mlkem_recipients_fail(self):
        two = PQ_STANZA_HEADER.replace(b"--- bWFj", b"-> mlkem768x25519 ZHVtbXk\nQUJD\n--- bWFj")
        with self.assertRaisesRegex(rd.RecipientAuditError, "names 2 recipients"):
            rd.check_single_recipient(two, "obj")

    def test_x25519_still_passes(self):
        rd.check_single_recipient(X25519_STANZA_HEADER, "obj")

    def test_unknown_stanza_type_fails(self):
        header = b"age-encryption.org/v1\n-> mlkem768x25519X ZHVtbXk\nQUJD\n--- bWFj\n"
        with self.assertRaisesRegex(rd.RecipientAuditError, "not an X25519 or mlkem768x25519"):
            rd.check_single_recipient(header, "obj")


@unittest.skipUnless(HAVE_AGE and HAVE_AGE_PQ, "needs an age binary with post-quantum keys")
class PostQuantumAgeTests(unittest.TestCase):
    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        path = self.dir / "pq.key"
        subprocess.run(["age-keygen", "-pq", "-o", str(path)], check=True, capture_output=True)
        self.recipient = next(
            line.split(": ", 1)[1] for line in path.read_text().splitlines() if line.startswith("# public key: ")
        )

    def test_real_pq_ciphertext_passes(self):
        rd.check_single_recipient(_encrypt(b"dummy text", self.recipient), "obj")


def _copy(name="primary"):
    return rd.DrillCopy(name=name, bucket="b", endpoint="e", region="r", access_key="a", secret_key="s")


@unittest.skipUnless(HAVE_AGE, "needs the age binary")
class AuditAndNewestTests(unittest.TestCase):
    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        _, self.r1 = _keygen(self.dir, "one")
        _, self.r2 = _keygen(self.dir, "two")

    def test_audits_every_object_of_every_tenant(self):
        store = FakeStore({"primary": {
            "dumps/a/20261001T014000Z.sql.age": _encrypt(b"x", self.r1),
            "dumps/a/20261002T014000Z.sql.age": _encrypt(b"x", self.r1),
            "dumps/b/20261002T014000Z.sql.age": _encrypt(b"x", self.r2),
        }})
        self.assertEqual(rd.audit_recipients(store, _copy(), ["a", "b"]), 3)

    def test_an_old_two_recipient_object_fails_the_audit(self):
        store = FakeStore({"primary": {
            "dumps/a/20200101T000000Z.sql.age": _encrypt(b"x", self.r1, self.r2),
            "dumps/a/20261002T014000Z.sql.age": _encrypt(b"x", self.r1),
        }})
        with self.assertRaisesRegex(rd.RecipientAuditError, "20200101T000000Z"):
            rd.audit_recipients(store, _copy(), ["a"])

    def test_tenant_without_objects_fails(self):
        with self.assertRaises(rd.NoBackupError):
            rd.audit_recipients(FakeStore({"primary": {}}), _copy(), ["a"])

    def test_newest_by_timestamp_ignoring_other_names(self):
        store = FakeStore({"primary": {
            "dumps/a/20261001T014000Z.sql.age": b"",
            "dumps/a/20261003T014000Z.sql.age": b"",
            "dumps/a/notes.txt": b"",
            "dumps/ab/20261009T014000Z.sql.age": b"",
        }})
        newest = rd.newest_backup(store, _copy(), "a")
        self.assertEqual(newest.key, "dumps/a/20261003T014000Z.sql.age")
        self.assertEqual(newest.taken_at, datetime.datetime(2026, 10, 3, 1, 40, tzinfo=datetime.timezone.utc))

    def test_no_dump_named_object(self):
        with self.assertRaises(rd.NoBackupError):
            rd.newest_backup(FakeStore({"primary": {"dumps/a/x": b""}}), _copy(), "a")


class ObjectStoreTests(unittest.TestCase):
    def setUp(self):
        self.s3 = mock.Mock()
        self.store = rd.ObjectStore(self.s3)

    def test_list_and_get_pass_the_copy_credentials(self):
        self.s3.list_objects.return_value = [{"key": "k1"}, {"key": "k2"}]
        self.s3.get_object.return_value = b"data"
        self.assertEqual(self.store.list(_copy(), "p/"), ["k1", "k2"])
        self.assertEqual(self.store.get(_copy(), "k1"), b"data")
        kwargs = self.s3.list_objects.call_args.kwargs
        self.assertEqual((kwargs["bucket"], kwargs["secret_key"], kwargs["prefix"]), ("b", "s", "p/"))

    def test_head_bytes_is_a_range_request(self):
        self.s3.signed_request.return_value = (206, b"0123456789")
        self.assertEqual(self.store.head_bytes(_copy(), "k", 4), b"0123")
        self.assertEqual(self.s3.signed_request.call_args.kwargs["extra_headers"], {"range": "bytes=0-3"})

    def test_head_bytes_refuses_an_error_status(self):
        self.s3.signed_request.return_value = (403, b"denied")
        with self.assertRaisesRegex(rd.DrillError, "HTTP 403"):
            self.store.head_bytes(_copy(), "k", 4)


@unittest.skipUnless(HAVE_AGE, "needs the age binary")
class ErasureTests(unittest.TestCase):
    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        self.ids = self.dir / "ids"
        self.scratch = self.dir / "scratch"
        self.ids.mkdir()
        self.scratch.mkdir()
        _keygen(self.ids, "blog")

    def test_destroyed_key_fails_for_the_right_reason(self):
        docker = FakeDocker()
        reason = rd.prove_erasure(runner=docker, image="img", identity_dir=self.ids, scratch_dir=self.scratch)
        self.assertIn(rd.NO_IDENTITY_MATCHED, reason)
        self.assertEqual(list(self.scratch.iterdir()), [])
        self.assertTrue(docker.ran("age-keygen"))

    def test_a_kept_key_breaks_erasure(self):
        def keep_key(path):
            shutil.copy(path, self.ids / f"kept{rd.IDENTITY_SUFFIX}")
            path.unlink()

        with mock.patch.object(rd, "_destroy_file", keep_key):
            with self.assertRaises(rd.ErasureBrokenError):
                rd.prove_erasure(runner=FakeDocker(), image="img", identity_dir=self.ids, scratch_dir=self.scratch)

    def test_a_key_left_on_disk_is_refused(self):
        with mock.patch.object(rd, "_destroy_file", lambda path: None):
            with self.assertRaisesRegex(rd.DrillError, "still exists"):
                rd.prove_erasure(runner=FakeDocker(), image="img", identity_dir=self.ids, scratch_dir=self.scratch)

    def test_a_failure_for_another_reason_is_not_erasure(self):
        docker = FakeDocker()
        real = docker._local_age

        def local_age(argv, kwargs):
            ids = [a for a in argv if a.startswith(str(self.ids))]
            if ids:
                return _completed(argv, code=1, out=b"", err=b"age: error: failed to read header: unexpected EOF")
            return real(argv, kwargs)

        docker._local_age = local_age
        with self.assertRaisesRegex(rd.ErasureWrongReasonError, "unexpected EOF"):
            rd.prove_erasure(runner=docker, image="img", identity_dir=self.ids, scratch_dir=self.scratch)

    def test_keygen_failure(self):
        docker = FakeDocker(fail={"age-keygen": _completed([], code=1, out=b"", err=b"boom")})
        with self.assertRaisesRegex(rd.DrillError, "age-keygen"):
            rd.prove_erasure(runner=docker, image="img", identity_dir=self.ids, scratch_dir=self.scratch)

    def test_encrypt_failure(self):
        def fail_encrypt(argv):
            if "-r" in argv:
                return _completed(argv, code=1, out=b"", err=b"bad")
            return None

        docker = FakeDocker()
        real = docker._local_age
        docker._local_age = lambda argv, kw: fail_encrypt(argv) or real(argv, kw)
        with self.assertRaisesRegex(rd.DrillError, "could not encrypt"):
            rd.prove_erasure(runner=docker, image="img", identity_dir=self.ids, scratch_dir=self.scratch)

    def test_own_key_must_open_it_before_destruction(self):
        docker = FakeDocker()
        real = docker._local_age

        def local_age(argv, kwargs):
            if any(f"shredded{rd.IDENTITY_SUFFIX}:" in a for a in argv):
                return _completed(argv, code=0, out=b"something else", err=b"")
            return real(argv, kwargs)

        docker._local_age = local_age
        with self.assertRaisesRegex(rd.DrillError, "before destruction"):
            rd.prove_erasure(runner=docker, image="img", identity_dir=self.ids, scratch_dir=self.scratch)
        self.assertEqual(list(self.scratch.iterdir()), [])

    def test_no_held_identity_is_a_config_error(self):
        for key in self.ids.iterdir():
            key.unlink()
        with self.assertRaises(rd.DrillConfigError):
            rd.prove_erasure(runner=FakeDocker(), image="img", identity_dir=self.ids, scratch_dir=self.scratch)


class AgeDecryptUserTests(unittest.TestCase):
    """The identity is a 0600 file in a 0700 directory, so the recovery image,
    which no longer runs as root, can only read it as the caller's own uid."""

    def test_the_container_runs_as_the_callers_uid_and_gid(self):
        calls: list[list[str]] = []

        def runner(argv, **_kwargs):
            calls.append(list(argv))
            return _completed(argv)

        rd.age_decrypt(runner=runner, image="img", ciphertext=b"x", identity_paths=[pathlib.Path("/k/a.key")])
        argv = calls[0]
        self.assertIn("--user", argv)
        self.assertEqual(argv[argv.index("--user") + 1], f"{os.getuid()}:{os.getgid()}")
        self.assertLess(argv.index("--user"), argv.index("img"))

    def test_the_shell_proof_passes_the_same_flag_on_its_identity_mount(self):
        script = (pathlib.Path(__file__).parent / "prove-restore-drill.sh").read_text(encoding="utf-8")
        mounts = [line for line in script.splitlines() if "docker run" in line and "/identities:" in line]
        self.assertTrue(mounts)
        for line in mounts:
            self.assertIn('--user "$(id -u):$(id -g)"', line)


class DestroyFileTests(unittest.TestCase):
    def test_overwrites_then_unlinks_and_tolerates_absence(self):
        directory = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, directory)
        path = directory / "k"
        path.write_bytes(b"secret")
        written = []
        real_open = open

        def spy_open(p, mode="r", *a, **kw):
            handle = real_open(p, mode, *a, **kw)
            if "+" in mode:
                original = handle.write
                handle.write = lambda data: (written.append(data), original(data))[1]
            return handle

        with mock.patch("builtins.open", spy_open):
            rd._destroy_file(path)
        self.assertEqual(written, [b"\0" * 6])
        self.assertFalse(path.exists())
        rd._destroy_file(path)


MANIFEST = bm.Manifest(site_title="SITE", users=1, published_posts=2, members=3,
                       newest_post_title="NEWEST POST", newest_post_slug="newest-post")


class SnapshotTests(unittest.TestCase):
    def _run(self, out="", code=0, err=""):
        return lambda argv, **kw: _completed(argv, code=code, out=out, err=err)

    def _content(self, out="SITE\t1\t2\t3\tNEWEST POST\n", code=0, err=""):
        return rd.snapshot_restored_content(run=self._run(out, code, err), host="h", password="p", database="ghost_a")

    def test_parses_the_row(self):
        content = self._content("My\\tSite\t2\t5\t7\tA \\\\ post\n")
        self.assertEqual((content.site_title, content.users, content.published_posts, content.members),
                         ("My\tSite", 2, 5, 7))
        self.assertEqual(content.newest_post_title, "A \\ post")

    def test_a_restore_matching_its_backup_passes(self):
        rd.compare_with_manifest(self._content(), MANIFEST)
        self.assertEqual(rd.expected_from_manifest(MANIFEST), ("SITE", "NEWEST POST"))

    def test_ghost_install_defaults_are_refused(self):
        defaults = self._content("Ghost\t1\t1\t0\tComing soon\n")
        with self.assertRaisesRegex(rd.ContentFloorError, "site_title: restored 'Ghost', backed up 'SITE'"):
            rd.compare_with_manifest(defaults, MANIFEST)

    def test_a_missing_member_is_refused(self):
        with self.assertRaisesRegex(rd.ContentFloorError, "members: restored 2, backed up 3"):
            rd.compare_with_manifest(self._content("SITE\t1\t2\t2\tNEWEST POST\n"), MANIFEST)

    def test_nulls(self):
        content = self._content("NULL\t1\t0\t0\tNULL\n")
        self.assertEqual((content.site_title, content.newest_post_title), ("", None))

    def test_no_schema_is_the_empty_restore(self):
        content = self._content("", code=1, err="Unknown database")
        with self.assertRaisesRegex(rd.ContentFloorError, "no Ghost schema.*Unknown database"):
            rd.compare_with_manifest(content, MANIFEST)

    def test_malformed_output_is_a_problem(self):
        with self.assertRaisesRegex(rd.ContentFloorError, "unexpected snapshot output"):
            rd.compare_with_manifest(self._content("x\ty\n"), MANIFEST)


class ManifestReadTests(unittest.TestCase):
    def test_reads_the_trailer(self):
        self.assertEqual(rd.read_manifest(b"-- dump\n" + MANIFEST.to_trailer()), MANIFEST)

    def test_no_manifest_is_refused(self):
        with self.assertRaisesRegex(rd.ContentFloorError, "carries no manifest"):
            rd.read_manifest(b"")

    def test_a_manifest_with_an_error_is_refused(self):
        bad = bm.Manifest("SITE", 1, 0, 0, None, None, error="ValueError: x")
        with self.assertRaisesRegex(rd.ContentFloorError, "not recorded cleanly"):
            rd.read_manifest(bad.to_trailer())

    def test_a_manifest_with_nothing_to_assert_is_refused(self):
        for empty in (bm.Manifest(None, 1, 0, 0, None, None), bm.Manifest("T", 0, 0, 0, None, None)):
            with self.assertRaisesRegex(rd.ContentFloorError, "no site title or no staff user"):
                rd.read_manifest(empty.to_trailer())


class VolatileWorkDirTests(unittest.TestCase):
    MOUNTS = "sysfs /sys sysfs rw 0 0\n/dev/sda1 / ext4 rw 0 0\ntmpfs /run tmpfs rw 0 0\nbad\n"

    def test_longest_mount_wins(self):
        self.assertEqual(rd.mount_filesystem(pathlib.Path("/run/branchleft-restore-drill/work"), self.MOUNTS), "tmpfs")
        self.assertEqual(rd.mount_filesystem(pathlib.Path("/var/lib/x"), self.MOUNTS), "ext4")

    def test_require_volatile(self):
        directory = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, directory)
        mounts = directory / "mounts"
        mounts.write_text(f"/dev/sda1 / ext4 rw 0 0\ntmpfs {directory.resolve()} tmpfs rw 0 0\n")
        rd.require_volatile(directory, str(mounts))
        mounts.write_text("/dev/sda1 / ext4 rw 0 0\n")
        with self.assertRaisesRegex(rd.DrillConfigError, "on ext4, not tmpfs"):
            rd.require_volatile(directory, str(mounts))
        with self.assertRaisesRegex(rd.DrillConfigError, "cannot tell"):
            rd.require_volatile(directory, str(directory / "absent"))


class RunnerAdapterTests(unittest.TestCase):
    def test_mysql_runs_in_the_recovery_image_with_the_password_out_of_argv(self):
        docker = FakeDocker()
        run = rd.container_mysql_runner(runner=docker, image="rec" + DIGEST, network="net")
        run(["mysql", "-e", "SELECT 1;"], env={"MYSQL_PWD": "pw"}, capture_output=True, text=True)
        with open(os.devnull, "rb") as stdin:
            run(["mysql"], env={"MYSQL_PWD": "pw"}, stdin=stdin)
        first, second = docker.calls
        self.assertEqual(first[:7], ["docker", "run", "--rm", "--log-driver", "none", "--network", "net"])
        self.assertNotIn("-i", first)
        self.assertIn("-i", second)
        self.assertNotIn("pw", " ".join(first + second))
        self.assertEqual(docker.envs[0]["MYSQL_PWD"], "pw")

    def test_timeout_is_forwarded_to_the_container_runner(self):
        docker = FakeDocker()
        run = rd.container_mysql_runner(runner=docker, image="rec" + DIGEST, network="net")
        run(["mysql", "-e", "SELECT 1;"], env={"MYSQL_PWD": "pw"}, capture_output=True, text=True, timeout=7)
        run(["mysql", "-e", "SELECT 1;"], env={"MYSQL_PWD": "pw"}, capture_output=True, text=True)
        self.assertEqual(docker.kwargs[0]["timeout"], 7)
        self.assertIsNone(docker.kwargs[1]["timeout"])


ISOLATION_SETTINGS = {
    "mail__transport": "stub",
    "bulkEmail__mailgun__baseUrl": "http://127.0.0.1:9/v3",
    "adapters__scheduling__active": "SchedulingDisabled",
    "backgroundJobs__emailAnalytics": "false",
    "backgroundJobs__clickTrackingLastSeenAtUpdater": "false",
}


def env_args(argv):
    """The name=value pairs given with -e, as a dict."""
    return {argv[i + 1].split("=", 1)[0]: argv[i + 1].split("=", 1)[1]
            for i in range(len(argv) - 1) if argv[i] == "-e" and "=" in argv[i + 1]}


class ContainersTests(unittest.TestCase):
    def start_drill_colour(self):
        docker = FakeDocker()
        containers = rd.Containers(runner=docker, run_id="r")
        containers.start_mysql(image="m" + DIGEST, password="rootpw", memory="1g")
        containers.start_colour(ghost_image="g" + DIGEST, sidecar_image="s" + DIGEST, database="ghost_a",
                                password="rootpw", memory="1g", flag_dir="/run/x")
        return docker, containers

    def test_restore_target_mysql_runs_under_an_init_so_a_first_boot_zombie_is_reaped(self):
        docker = FakeDocker()
        containers = rd.Containers(runner=docker, run_id="r")
        containers.start_mysql(image="m" + DIGEST, password="rootpw", memory="1g")
        mysql_run = next(c for c in docker.calls
                         if c[:3] == ["docker", "run", "-d"] and c[c.index("--name") + 1] == containers.mysql)
        self.assertIn("--init", mysql_run)

    def ghost_run(self, docker, containers):
        return next(c for c in docker.calls
                    if c[:3] == ["docker", "run", "-d"] and c[c.index("--name") + 1] == containers.ghost)

    def test_ghost_is_isolated_from_mail_scheduling_and_jobs(self):
        docker, containers = self.start_drill_colour()
        env = env_args(self.ghost_run(docker, containers))
        for name, value in ISOLATION_SETTINGS.items():
            self.assertEqual(env.get(name), value, name)
        self.assertTrue(env.get("bulkEmail__mailgun__apiKey"))
        self.assertTrue(env.get("bulkEmail__mailgun__domain", "").endswith(".invalid"))

    def test_ghost_address_is_https_because_ghost_refuses_plain_http_with_stripe_connected(self):
        docker, containers = self.start_drill_colour()
        env = env_args(self.ghost_run(docker, containers))
        self.assertEqual(env.get("url"), f"https://127.0.0.1:{rd.GHOST_PORT}")

    def test_webhook_secret_is_named_in_argv_and_valued_in_the_environment_per_run(self):
        docker, containers = self.start_drill_colour()
        argv = self.ghost_run(docker, containers)
        self.assertEqual(argv[argv.index("WEBHOOK_SECRET") - 1], "-e")
        self.assertFalse(any(a.startswith("WEBHOOK_SECRET=") for a in argv))
        first = docker.envs[docker.calls.index(argv)]["WEBHOOK_SECRET"]
        other, other_containers = self.start_drill_colour()
        second = other.envs[other.calls.index(self.ghost_run(other, other_containers))]["WEBHOOK_SECRET"]
        self.assertTrue(first)
        self.assertTrue(second)
        self.assertNotEqual(first, second)

    def test_only_the_ghost_resolves_stripe_to_loopback(self):
        docker, containers = self.start_drill_colour()
        ghost = self.ghost_run(docker, containers)
        self.assertEqual(ghost.count("--add-host"), 1)
        self.assertEqual(ghost[ghost.index("--add-host") + 1], "api.stripe.com:127.0.0.1")
        sidecar = next(c for c in docker.calls if f"container:{containers.ghost}" in c)
        mysql = next(c for c in docker.calls if c[:3] == ["docker", "run", "-d"] and containers.mysql in c)
        self.assertNotIn("--add-host", sidecar)
        self.assertNotIn("--add-host", mysql)

    def test_sweep_removes_labelled_leftovers(self):
        docker = FakeDocker(fail={
            "ps -aq": _completed([], out="c1\nc2\n"),
            "network ls": _completed([], out="n1\n"),
        })
        rd.Containers(runner=docker, run_id="r").sweep()
        self.assertIn(["docker", "rm", "-f", "-v", "c1", "c2"], docker.calls)
        self.assertIn(["docker", "network", "rm", "n1"], docker.calls)

    def test_sweep_with_nothing_left(self):
        docker = FakeDocker()
        rd.Containers(runner=docker, run_id="r").sweep()
        self.assertEqual(len(docker.calls), 2)

    def test_secrets_cross_as_environment_never_argv(self):
        docker = FakeDocker()
        containers = rd.Containers(runner=docker, run_id="r")
        containers.start_mysql(image="m" + DIGEST, password="rootpw", memory="1g")
        ports = containers.start_colour(ghost_image="g" + DIGEST, sidecar_image="s" + DIGEST, database="ghost_a",
                                        password="rootpw", memory="1g", flag_dir="/run/x")
        self.assertEqual(ports, (49000, 49001))
        self.assertNotIn("rootpw", " ".join(" ".join(c) for c in docker.calls))
        self.assertIn("rootpw", [e.get("MYSQL_ROOT_PASSWORD") for e in docker.envs])
        self.assertIn("rootpw", [e.get("database__connection__password") for e in docker.envs])
        sidecar = next(c for c in docker.calls if "container:restore-drill-ghost-r" in c)
        self.assertIn(f"/run/x:{rd.FLAG_MOUNT_DIR}:ro", sidecar)
        for call in docker.calls:
            if call[:3] == ["docker", "run", "-d"]:
                self.assertIn(f"{rd.CONTAINER_LABEL}=r", call)

    def test_mysql_datadir_is_a_bounded_tmpfs(self):
        docker = FakeDocker()
        rd.Containers(runner=docker, run_id="r").start_mysql(image="m" + DIGEST, password="rootpw", memory="1g")
        run = next(c for c in docker.calls if c[:3] == ["docker", "run", "-d"] and "restore-drill-mysql-r" in c)
        self.assertEqual(run[run.index("--tmpfs") + 1], f"{rd.MYSQL_DATADIR}:rw,noexec,nosuid,size={rd.MYSQL_TMPFS_SIZE}")
        self.assertEqual(rd.MYSQL_DATADIR, "/var/lib/mysql")

    def test_pull_only_the_images_not_already_present(self):
        images = rd.Images(recovery="r" + DIGEST, mysql="m" + DIGEST, ghost="g" + DIGEST, sidecar="s" + DIGEST)
        docker = FakeDocker(fail={"inspect --format {{.Id}} g": _completed([], code=1, err="No such image")})
        rd.Containers(runner=docker, run_id="r").pull(images)
        pulls = [c[-1] for c in docker.calls if c[1] == "pull"]
        self.assertEqual(pulls, [images.ghost])

    def test_docker_failure_is_a_drill_error(self):
        docker = FakeDocker(fail={
            "image inspect": _completed([], code=1, err="No such image"),
            "pull": _completed([], code=1, err="denied"),
        })
        with self.assertRaisesRegex(rd.DrillError, "denied"):
            rd.Containers(runner=docker, run_id="r").pull(
                rd.Images(recovery="r", mysql="m", ghost="g", sidecar="s"))

    def test_unpublished_port(self):
        docker = FakeDocker(fail={"docker port": _completed([], out="")})
        with self.assertRaisesRegex(rd.DrillError, "publishes nothing"):
            rd.Containers(runner=docker, run_id="r").host_port(2368)


# The export colour's overrides, which the drill's isolation mirrors. Read from
# the source, never copied, so a rename on either side fails a test.
EXPORT_BUNDLER_ISOLATION = (
    pathlib.Path(__file__).resolve().parents[3] / "services" / "export-bundler" / "src" / "colourIsolation.ts"
)
# Settings where the two sides carry different labels on purpose: the drill's
# dummy API key and domain name its own sink, so only the names are compared.
LABEL_ONLY_SETTINGS = {"bulkEmail__mailgun__apiKey", "bulkEmail__mailgun__domain"}
_TS_CONSTANT = re.compile(r"^export const (\w+) = '([^']*)';", re.M)
_TS_SETTING = re.compile(r"^[ \t]+(\w+):[ \t]*(?:'([^']*)'|(\w+))[ \t]*,?[ \t]*$", re.M)


class ExportBundlerIsolationTests(unittest.TestCase):
    def test_drill_isolation_names_and_values_match_the_export_colour(self):
        """Each of the seven GHOST_ISOLATION_ENV names must be set by
        exportColourOverrides in colourIsolation.ts. Values are compared where
        both are fixed text; apiKey and domain are compared by name only
        (LABEL_ONLY_SETTINGS). The test fails, not skips, if the file is missing."""
        source = EXPORT_BUNDLER_ISOLATION
        self.assertTrue(source.is_file(), f"{source} is missing, so the isolation cannot be compared")
        text = source.read_text(encoding="utf-8")
        self.assertIn("export function exportColourOverrides", text)
        body = text.split("export function exportColourOverrides", 1)[1].split("\n}\n", 1)[0]
        constants = dict(_TS_CONSTANT.findall(text))
        overrides = {name: literal or constants.get(ident, "")
                     for name, literal, ident in _TS_SETTING.findall(body)}
        self.assertGreaterEqual(len(overrides), len(rd.GHOST_ISOLATION_ENV))
        self.assertEqual(len(rd.GHOST_ISOLATION_ENV), 7)
        for name, value in rd.GHOST_ISOLATION_ENV:
            self.assertIn(name, overrides, f"{name} is not set by colourIsolation.ts")
            if name not in LABEL_ONLY_SETTINGS:
                self.assertEqual(overrides[name], value, name)


class WaitForStatusTests(unittest.TestCase):
    def test_times_out_naming_the_last_status(self):
        with self.assertRaisesRegex(rd.ColourStateError, "answered 200, never 503"):
            rd.wait_for_status(get=lambda url, t: (200, ""), url="u", want=503, timeout_s=3, sleep=lambda s: None,
                               now=Clock())

    def test_http_get_reports_every_outcome_as_a_status(self):
        response = mock.MagicMock(status=200)
        response.read.return_value = b"<p>ok</p>"
        response.__enter__.return_value = response
        error = rd.urllib.error.HTTPError("u", 503, "drained", {}, io.BytesIO(b"drained"))
        with mock.patch.object(rd.urllib.request, "urlopen", side_effect=[response, error, OSError("refused")]) as op:
            self.assertEqual(rd.http_get("http://127.0.0.1:1/", 1), (200, "<p>ok</p>"))
            self.assertEqual(rd.http_get("http://127.0.0.1:1/", 1), (503, "drained"))
            self.assertEqual(rd.http_get("http://127.0.0.1:1/", 1), (0, "refused"))
        self.assertEqual(op.call_args_list[0].args[0].get_header("X-forwarded-proto"), "https")

    def test_unescaping_get(self):
        get = rd.unescaping_get(lambda url, t: (200, "Tom &amp; Jerry&#x27;s"))
        self.assertEqual(get("u", 1), (200, "Tom & Jerry's"))


@unittest.skipUnless(HAVE_AGE, "needs the age binary")
class RunDrillTests(unittest.TestCase):
    """The whole chain against fakes, with real age on real ciphertext."""

    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        self.ids = self.dir / "ids"
        self.ids.mkdir()
        _, self.recipient = _keygen(self.ids, "blog")
        self.config = rd.DrillConfig(
            copies=(_copy("primary"), _copy("secondary")),
            images=rd.Images(recovery="r" + DIGEST, mysql="m" + DIGEST, ghost="g" + DIGEST, sidecar="s" + DIGEST),
            identity_dir=self.ids, work_dir=self.dir / "work", flag_root=self.dir / "flags",
            metrics_dir=self.dir / "metrics", max_backup_age_s=48 * 3600, require_volatile_work_dir=False,
        )
        self.plaintext = b"CREATE DATABASE ghost_blog;\n" + MANIFEST.to_trailer()
        dump = _encrypt(self.plaintext, self.recipient)
        self.key = "dumps/blog/20261003T014000Z.sql.age"
        self.store = FakeStore({"primary": {self.key: dump}, "secondary": {self.key: dump}})

    def hooks(self, docker, body="<title>SITE</title><h2>NEWEST POST</h2>"):
        self.http = FakeHttp(self.config.flag_root, body)
        return rd.Hooks(runner=docker, store=self.store, get=self.http, sleep=lambda s: None, clock=Clock(),
                        now=lambda: NOW, run_id=lambda: "abcd", content_timeout_s=3, sidecar_timeout_s=3)

    def assert_cleaned_up(self, docker):
        self.assertIn(["docker", "rm", "-f", "-v", "restore-drill-mysql-abcd"], docker.calls)
        self.assertIn(["docker", "network", "rm", "restore-drill-abcd"], docker.calls)
        self.assertFalse((self.config.work_dir / "run-abcd").exists())
        self.assertFalse((self.config.flag_root / "run-abcd").exists())

    def test_green(self):
        docker = FakeDocker()
        report = rd.run_drill(config=self.config, tenants=["blog"], hooks=self.hooks(docker), copy_name="primary")
        self.assertTrue(report.ok, report.error)
        self.assertEqual((report.tenant, report.copy, report.object_key), ("blog", "primary", self.key))
        self.assertEqual(report.objects_audited, 1)
        self.assertEqual(report.bytes_recovered, len(self.plaintext))
        self.assertEqual(report.content.site_title, "SITE")
        self.assertEqual(report.manifest, MANIFEST)
        transient = [c for c in docker.calls if c[:3] == ["docker", "run", "--rm"]]
        self.assertGreaterEqual(len(transient), 6)
        for call in transient:
            pairs = list(zip(call, call[1:]))
            self.assertIn(("--log-driver", "none"), pairs, call)
        self.assertIn(rd.NO_IDENTITY_MATCHED, report.erasure_reason)
        self.assertAlmostEqual(report.object_age_s, (NOW - datetime.datetime(2026, 10, 3, 1, 40, tzinfo=datetime.timezone.utc)).total_seconds())
        self.assertEqual(docker.imports, 1)
        self.assertEqual(self.http.events[0], "sidecar:503")
        self.assertEqual(self.http.events[-1], "sidecar:200")
        self.assertTrue(all(e == "ghost:flag-set" for e in self.http.events if e.startswith("ghost")))
        self.assert_cleaned_up(docker)

    def test_copy_follows_the_week_when_not_named(self):
        report = rd.run_drill(config=self.config, tenants=["blog"], hooks=self.hooks(FakeDocker()))
        self.assertEqual(report.copy, rd.choose_for_week(["primary", "secondary"], NOW))

    def test_empty_restore_is_refused_before_any_colour_starts(self):
        docker = FakeDocker(snapshot="", snapshot_code=1)
        report = rd.run_drill(config=self.config, tenants=["blog"], hooks=self.hooks(docker), copy_name="primary")
        self.assertFalse(report.ok)
        self.assertIn("ContentFloorError", report.error)
        self.assertFalse(docker.ran("restore-drill-ghost-abcd --network"))
        self.assertEqual(self.http.events, [])
        self.assert_cleaned_up(docker)

    def test_ghost_defaults_restored_are_refused_before_any_colour_starts(self):
        docker = FakeDocker(snapshot="Ghost\t1\t1\t0\tComing soon\n")
        report = rd.run_drill(config=self.config, tenants=["blog"], hooks=self.hooks(docker), copy_name="primary")
        self.assertIn("site_title: restored 'Ghost', backed up 'SITE'", report.error or "")
        self.assertEqual(self.http.events, [])

    def test_a_backup_without_a_manifest_is_refused(self):
        self.store.objects["primary"][self.key] = _encrypt(b"CREATE DATABASE ghost_blog;\n", self.recipient)
        report = rd.run_drill(config=self.config, tenants=["blog"], hooks=self.hooks(FakeDocker()), copy_name="primary")
        self.assertIn("carries no manifest", report.error)
        self.assert_cleaned_up_files()

    def test_the_page_must_carry_the_backed_up_title_not_the_restored_one(self):
        docker = FakeDocker()
        report = rd.run_drill(config=self.config, tenants=["blog"],
                              hooks=self.hooks(docker, body="<title>Ghost</title><h2>NEWEST POST</h2>"),
                              copy_name="primary")
        self.assertIn("'SITE' not found", report.error)

    def test_without_the_comparison_the_page_is_still_checked_against_the_backup(self):
        docker = FakeDocker(snapshot="Ghost\t1\t1\t0\tComing soon\n")
        with mock.patch.object(rd, "compare_with_manifest", lambda content, manifest: None):
            report = rd.run_drill(config=self.config, tenants=["blog"],
                                  hooks=self.hooks(docker, body="<title>Ghost</title><h2>Coming soon</h2>"),
                                  copy_name="primary")
        self.assertIn("'SITE' not found", report.error or "")
        self.assertNotIn("sidecar:200", self.http.events)

    def test_stale_run_directories_are_swept(self):
        for root in (self.config.work_dir, self.config.flag_root):
            (root / "run-dead" / "x").mkdir(parents=True)
        report = rd.run_drill(config=self.config, tenants=["blog"], hooks=self.hooks(FakeDocker()), copy_name="primary")
        self.assertTrue(report.ok, report.error)
        self.assertFalse((self.config.work_dir / "run-dead").exists())
        self.assertFalse((self.config.flag_root / "run-dead").exists())

    def test_a_non_volatile_work_dir_is_refused_before_decrypting(self):
        config = dataclasses.replace(self.config, require_volatile_work_dir=True)
        docker = FakeDocker()
        with mock.patch.object(rd, "require_volatile", side_effect=rd.DrillConfigError("on ext4, not tmpfs")):
            report = rd.run_drill(config=config, tenants=["blog"], hooks=self.hooks(docker), copy_name="primary")
        self.assertIn("not tmpfs", report.error or "")
        self.assertFalse(docker.ran("age --decrypt"))

    def test_sigterm_mid_run_removes_containers_and_the_decrypted_dump(self):
        def interrupt(argv):
            self.assertTrue((self.config.work_dir / "run-abcd" / "dump.sql").exists())
            raise rd.DrillInterrupted()

        docker = FakeDocker(fail={"network create": interrupt})
        report = rd.run_drill(config=self.config, tenants=["blog"], hooks=self.hooks(docker), copy_name="primary")
        self.assertTrue(report.interrupted)
        self.assertIn("SIGTERM", report.error)
        self.assert_cleaned_up(docker)

    def assert_cleaned_up_files(self):
        self.assertFalse((self.config.work_dir / "run-abcd").exists())
        self.assertFalse((self.config.flag_root / "run-abcd").exists())

    def test_content_missing_from_the_page_never_undrains(self):
        docker = FakeDocker()
        report = rd.run_drill(config=self.config, tenants=["blog"], hooks=self.hooks(docker, body="<title>Ghost</title>"),
                              copy_name="primary")
        self.assertFalse(report.ok)
        self.assertIn("ContentVerificationError", report.error)
        self.assertNotIn("sidecar:200", self.http.events)

    def test_colour_not_drained_is_refused(self):
        docker = FakeDocker()
        hooks = self.hooks(docker)
        hooks.get = lambda url, t: (200, "SITE NEWEST POST")
        report = rd.run_drill(config=self.config, tenants=["blog"], hooks=hooks, copy_name="primary")
        self.assertIn("ColourStateError", report.error)

    def test_stale_backup(self):
        hooks = self.hooks(FakeDocker())
        hooks.now = lambda: NOW + datetime.timedelta(days=3)
        report = rd.run_drill(config=self.config, tenants=["blog"], hooks=hooks, copy_name="primary")
        self.assertIn("StaleBackupError", report.error)

    def test_missing_identity(self):
        report = rd.run_drill(config=self.config, tenants=["other"], hooks=self.hooks(FakeDocker()), tenant="other")
        self.assertIn("DrillConfigError", report.error)

    def test_invalid_tenant_name(self):
        report = rd.run_drill(config=self.config, tenants=["Bad_Name"], hooks=self.hooks(FakeDocker()))
        self.assertIn("InvalidTenantName", report.error)

    def test_unknown_copy(self):
        report = rd.run_drill(config=self.config, tenants=["blog"], hooks=self.hooks(FakeDocker()), copy_name="third")
        self.assertIn("no configured copy", report.error)

    def test_wrong_key_cannot_decrypt(self):
        _, other = _keygen(self.dir, "other")
        self.store.objects["primary"][self.key] = _encrypt(b"x", other)
        report = rd.run_drill(config=self.config, tenants=["blog"], hooks=self.hooks(FakeDocker()), copy_name="primary")
        self.assertIn("DecryptError", report.error)


class MetricsTests(unittest.TestCase):
    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        self.path = self.dir / rd.METRICS_FILENAME

    def _gauge(self, name):
        for line in self.path.read_text().splitlines():
            if line.startswith(rd.METRIC_PREFIX + name + " "):
                return float(line.split()[1])
        return None

    def test_success_then_failure_keeps_the_last_success(self):
        ok = rd.DrillReport(tenant="blog", copy="primary", ok=True, restore_s=1.0, verify_s=2.0, object_age_s=3.0,
                            bytes_recovered=10, objects_audited=4)
        rd.record_metrics(ok, metrics_dir=self.dir, ran_at=1000.0)
        self.assertEqual(self._gauge("last_success_timestamp_seconds"), 1000.0)
        self.assertEqual(self._gauge("last_run_success"), 1.0)
        self.assertIn('restore_drill_last_run_info{tenant="blog",copy="primary"} 1', self.path.read_text())
        rd.record_metrics(rd.DrillReport(tenant="blog", copy="primary", error="x"), metrics_dir=self.dir, ran_at=2000.0)
        self.assertEqual(self._gauge("last_success_timestamp_seconds"), 1000.0)
        self.assertEqual(self._gauge("last_run_timestamp_seconds"), 2000.0)
        self.assertEqual(self._gauge("last_run_success"), 0.0)
        self.assertIsNone(self._gauge("restore_duration_seconds"))

    def test_never_succeeded_exports_no_last_success(self):
        rd.record_metrics(rd.DrillReport(tenant="blog", copy="primary"), metrics_dir=self.dir, ran_at=5.0)
        self.assertIsNone(self._gauge("last_success_timestamp_seconds"))

    def test_a_run_that_ran_clears_an_earlier_refusal(self):
        rd.record_metrics(rd.DrillReport(tenant="blog", copy="primary", error="x"), metrics_dir=self.dir,
                          ran_at=1.0, refusal="lock")
        self.assertEqual(self._gauge("last_run_refused"), 1.0)
        rd.record_metrics(rd.DrillReport(tenant="blog", copy="primary", error="x"), metrics_dir=self.dir, ran_at=2.0)
        self.assertEqual(self._gauge("last_run_refused"), 0.0)
        self.assertNotIn("last_run_refused_info", self.path.read_text())


class MainTests(unittest.TestCase):
    def setUp(self):
        self.dir = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        self.tenants = self.dir / "tenants"
        self.tenants.write_text("# comment\nblog\n\nblog\n")
        self.env = _env(BACKUP_DRILL_FLAG_ROOT=str(self.dir / "flags"), BACKUP_DRILL_METRICS_DIR=str(self.dir))
        self.hooks = rd.Hooks(now=lambda: NOW)

    def _main(self, report=None, argv=None):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(rd, "run_drill", return_value=report) as run, \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = rd.main(argv or ["--tenants-file", str(self.tenants)], hooks=self.hooks, environ=self.env)
        return code, out.getvalue(), err.getvalue(), run

    def test_pass_exports_and_exits_zero(self):
        report = rd.DrillReport(tenant="blog", copy="primary", ok=True, restore_s=1, verify_s=1, object_age_s=3600,
                                content=rd.RestoredContent("ghost_blog", "T", 1, 1, 0, "P"),
                                erasure_reason="age: error: no identity matched any of the recipients")
        code, out, _, run = self._main(report)
        self.assertEqual(code, 0)
        self.assertEqual(run.call_args.kwargs["tenants"], ["blog"])
        self.assertIn("PASS", out)
        self.assertIn("right reason", out)
        self.assertTrue((self.dir / rd.METRICS_FILENAME).exists())

    def test_failure_exits_one(self):
        code, _, err, _ = self._main(rd.DrillReport(tenant="blog", copy="primary", error="ContentFloorError: x"))
        self.assertEqual(code, 1)
        self.assertIn("FAIL ContentFloorError", err)

    def test_config_error_exits_two(self):
        self.env.pop("BACKUP_DRILL_GHOST_IMAGE")
        code, _, err, run = self._main()
        self.assertEqual(code, 2)
        run.assert_not_called()

    def test_empty_tenants_file_exits_two(self):
        self.tenants.write_text("# nothing\n")
        code, _, err, _ = self._main()
        self.assertEqual((code, "names no tenant" in err), (2, True))

    def test_lock_held_exits_two(self):
        with mock.patch.object(rd.fcntl, "flock", side_effect=BlockingIOError("held")):
            code, _, err, run = self._main()
        self.assertEqual(code, 2)
        run.assert_not_called()

    def test_a_lock_that_cannot_be_taken_leaves_no_file_handle_open(self):
        # The drill.lock handle is opened before flock is tried. When flock
        # refuses, nothing used to close it, so its ResourceWarning fired at
        # some later garbage collection, inside another test's captured stderr.
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always", ResourceWarning)
            with mock.patch.object(rd.fcntl, "flock", side_effect=BlockingIOError("held")):
                self._main()
            gc.collect()
        self.assertEqual([str(w.message) for w in caught if issubclass(w.category, ResourceWarning)], [])

    def test_content_timeout_from_the_environment(self):
        self.env["BACKUP_DRILL_CONTENT_TIMEOUT_S"] = "42"
        self._main(rd.DrillReport(tenant="blog", copy="primary", error="x"))
        self.assertEqual(self.hooks.content_timeout_s, 42.0)
        self.env["BACKUP_DRILL_CONTENT_TIMEOUT_S"] = "soon"
        code, _, err, _ = self._main()
        self.assertEqual((code, "not a number" in err), (2, True))

    def test_unwritable_metrics_exits_one(self):
        report = rd.DrillReport(tenant="blog", copy="primary", error="x")
        with mock.patch.object(rd, "record_metrics", side_effect=OSError("read-only")):
            code, _, err, _ = self._main(report)
        self.assertEqual(code, 1)
        self.assertIn("could not export", err)

    def _seed_last_success(self):
        ok = rd.DrillReport(tenant="blog", copy="primary", ok=True, restore_s=1.0, verify_s=1.0, object_age_s=3600.0)
        rd.record_metrics(ok, metrics_dir=self.dir, ran_at=1000.0)

    def _assert_refused(self, reason):
        text = (self.dir / rd.METRICS_FILENAME).read_text()
        for line in (
            "restore_drill_last_run_refused 1.0",
            f'restore_drill_last_run_refused_info{{reason="{reason}"}} 1',
            "restore_drill_last_run_success 0.0",
            f"restore_drill_last_run_timestamp_seconds {NOW.timestamp()}",
            "restore_drill_last_success_timestamp_seconds 1000.0",
        ):
            self.assertIn(line, text)

    def test_refused_content_timeout_writes_the_refusal(self):
        self._seed_last_success()
        self.env["BACKUP_DRILL_CONTENT_TIMEOUT_S"] = "soon"
        code, _, _, run = self._main()
        self.assertEqual(code, 2)
        run.assert_not_called()
        self._assert_refused("config")

    def test_refused_config_writes_the_refusal(self):
        self._seed_last_success()
        self.env.pop("BACKUP_DRILL_GHOST_IMAGE")
        code, _, _, run = self._main()
        self.assertEqual(code, 2)
        run.assert_not_called()
        self._assert_refused("config")

    def test_refused_no_tenants_writes_the_refusal(self):
        self._seed_last_success()
        self.tenants.write_text("# nothing\n")
        code, _, _, run = self._main()
        self.assertEqual(code, 2)
        run.assert_not_called()
        self._assert_refused("no_tenants")

    def test_refused_lock_writes_the_refusal(self):
        self._seed_last_success()
        with mock.patch.object(rd.fcntl, "flock", side_effect=BlockingIOError("held")):
            code, _, _, run = self._main()
        self.assertEqual(code, 2)
        run.assert_not_called()
        self._assert_refused("lock")


_SIGTERM_CHILD = r"""
import pathlib, sys, time
sys.path.insert(0, sys.argv[1])
import test_restore_drill as t
import restore_drill as rd

root = pathlib.Path(sys.argv[2])
ids = root / "ids"
recipient = sys.argv[3]
env = t._env(BACKUP_DRILL_IDENTITY_DIR=str(ids), BACKUP_DRILL_WORK_DIR=str(root / "work"),
             BACKUP_DRILL_FLAG_ROOT=str(root / "flags"), BACKUP_DRILL_METRICS_DIR=str(root / "metrics"))
dump = t._encrypt(b"CREATE DATABASE ghost_blog;\n" + t.MANIFEST.to_trailer(), recipient)
store = t.FakeStore({"primary": {"dumps/blog/20261003T014000Z.sql.age": dump}})

def block(argv):
    (root / "ready").write_text("dump on disk")
    time.sleep(60)

docker = t.FakeDocker(fail={"network create": block})
hooks = rd.Hooks(runner=docker, store=store, now=lambda: t.NOW, run_id=lambda: "sig1")
code = rd.main(["--allow-disk-work-dir", "--tenants-file", str(root / "tenants"), "--copy", "primary"],
               hooks=hooks, environ=env)
removed = [c for c in docker.calls if c[:4] == ["docker", "rm", "-f", "-v"]]
(root / "removed").write_text(str(len(removed)))
sys.exit(code)
"""


@unittest.skipUnless(HAVE_AGE, "needs the age binary")
class SigtermTests(unittest.TestCase):
    """A real SIGTERM, delivered to a real process mid-restore, after the
    decrypted dump has been written: the run must still clean up."""

    def test_sigterm_cleans_up_and_exits_143(self):
        root = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, root)
        (root / "ids").mkdir()
        _, recipient = _keygen(root / "ids", "blog")
        (root / "tenants").write_text("blog\n")
        child = subprocess.Popen(
            [sys.executable, "-c", _SIGTERM_CHILD, str(pathlib.Path(__file__).parent), str(root), recipient],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        deadline = time.monotonic() + 60
        while not (root / "ready").exists():
            self.assertIsNone(child.poll(), child.stderr.read() if child.poll() is not None else "")
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.05)
        self.assertTrue((root / "work" / "run-sig1" / "dump.sql").exists())
        child.send_signal(signal.SIGTERM)
        _, err = child.communicate(timeout=60)
        self.assertEqual(child.returncode, 143, err)
        self.assertFalse((root / "work" / "run-sig1").exists())
        self.assertFalse((root / "flags" / "run-sig1").exists())
        self.assertEqual((root / "removed").read_text(), "3")
        self.assertIn("restore_drill_last_run_success 0.0", (root / "metrics" / rd.METRICS_FILENAME).read_text())
        self.assertIn(b"SIGTERM", err)

    def test_handler_ignores_a_second_sigterm_and_raises(self):
        previous = signal.getsignal(signal.SIGTERM)
        self.addCleanup(signal.signal, signal.SIGTERM, previous)
        with self.assertRaises(rd.DrillInterrupted):
            rd._on_sigterm(signal.SIGTERM, None)
        self.assertEqual(signal.getsignal(signal.SIGTERM), signal.SIG_IGN)


class CleanupModeTests(unittest.TestCase):
    def setUp(self):
        self.root = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        self.env = {"BACKUP_DRILL_WORK_DIR": str(self.root / "work"), "BACKUP_DRILL_FLAG_ROOT": str(self.root / "flags")}

    def test_removes_containers_and_stale_runs(self):
        (self.root / "work" / "run-old").mkdir(parents=True)
        (self.root / "flags" / "run-old").mkdir(parents=True)
        (self.root / "flags" / "drill.lock").write_text("")
        docker = FakeDocker(fail={"ps -aq": _completed([], out="c1\n")})
        with contextlib.redirect_stdout(io.StringIO()):
            code = rd.main(["--cleanup"], hooks=rd.Hooks(runner=docker), environ=self.env)
        self.assertEqual(code, 0)
        self.assertIn(["docker", "rm", "-f", "-v", "c1"], docker.calls)
        self.assertEqual(sorted(p.name for p in (self.root / "flags").iterdir()), ["drill.lock"])
        self.assertEqual(list((self.root / "work").iterdir()), [])

    def test_docker_failure_is_reported(self):
        docker = FakeDocker(fail={"ps -aq": _completed([], code=1, err="daemon down")})
        with contextlib.redirect_stderr(io.StringIO()) as err:
            code = rd.main(["--cleanup"], hooks=rd.Hooks(runner=docker), environ=self.env)
        self.assertEqual(code, 1)
        self.assertIn("daemon down", err.getvalue())


if __name__ == "__main__":
    unittest.main()

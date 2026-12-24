"""Tests for storage_files_unchanged.py, with no Docker. Run: python3 -m unittest discover -s adapters/scanning-storage/probe -p 'test_storage_files_unchanged.py' -v"""

from __future__ import annotations

import io
import tarfile
import tempfile
import unittest
from collections.abc import Mapping, Sequence
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import dataclass
from pathlib import Path
from typing import IO

import storage_files_unchanged as m

OLD_REF = m.READ_BASES[-1]
OLD_VERSION = "6.85.0"
LISTED_REF = m.READ_BASES[0]
NEW_VERSION = "6.90.0"
NEW_REF = "ghost:6.90.0-alpine@sha256:" + "f" * 64
OTHER_DIGEST_REF = "ghost:6.85.0-alpine@sha256:" + "e" * 64

STORAGE_BASE = (
    "node_modules/.pnpm/x+storage-base@1.0.0/node_modules/@acme/storage-base/index.js"
)
AWS_LICENSE = "node_modules/.pnpm/@aws-sdk+client-s3@3.1.2/node_modules/@aws-sdk/client-s3/LICENSE"
AWS_INDEX = "node_modules/.pnpm/@aws-sdk+client-s3@3.1.2/node_modules/@aws-sdk/client-s3/dist/index.js"
S3 = "core/server/adapters/storage/S3Storage.js"
REDIRECTS = "core/server/adapters/redirects/S3RedirectsStore.js"
LOCAL_BASE = "core/server/adapters/storage/LocalStorageBase.js"


@dataclass(frozen=True)
class Sym:
    target: str


@dataclass(frozen=True)
class Hard:
    target: str


Content = bytes | Sym | Hard


def base_files() -> dict[str, Content]:
    """A small image: the storage files, the words that must not count, and the proof packages."""
    return {
        S3: b"class S3Storage { /* storage */ }\n",
        LOCAL_BASE: b"class LocalStorageBase { }\n// storage notes\n",
        "core/server/other.js": b"module.exports = 1;\n",
        "core/server/uses-local.js": b"localStorage.getItem('k');\n",
        "core/server/readme.md": b"storage docs\n",
        "core/server/link.js": Sym("S3Storage.js"),
        REDIRECTS: b"const { S3Client } = require('@aws-sdk/client-s3');\n",
        "core/built/admin/storage.js": b"storage\n",
        "core/frontend/public/storage.js": b"storage\n",
        AWS_INDEX: b"exports.a = 1;\n",
        AWS_LICENSE: b"license\n",
        "node_modules/.pnpm/@aws-sdk+client-s3@3.1.2/node_modules/@aws-sdk/client-s3/dist/copy.js": Hard(
            AWS_INDEX
        ),
        "node_modules/.pnpm/x+storage-base@1.0.0/node_modules/@acme/storage-base/index.js": b"exports.b = 2;\n",
        "node_modules/@tryghost/thing/index.js": b"// storage helper\n",
        "node_modules/@tryghost/other/index.js": b"plain\n",
    }


def make_tar(
    version: str, files: Mapping[str, Content], extra_dirs: Sequence[str] = ()
) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tar:
        for name in ["versions", f"versions/{version}", *extra_dirs]:
            info = tarfile.TarInfo(name)
            info.type = tarfile.DIRTYPE
            tar.addfile(info)
        for rel, content in files.items():
            info = tarfile.TarInfo(f"versions/{version}/{rel}")
            if isinstance(content, bytes):
                info.size = len(content)
                tar.addfile(info, io.BytesIO(content))
            elif isinstance(content, Sym):
                info.type = tarfile.SYMTYPE
                info.linkname = content.target
                tar.addfile(info)
            else:
                info.type = tarfile.LNKTYPE
                info.linkname = f"versions/{version}/{content.target}"
                tar.addfile(info)
    return buf.getvalue()


class FakeChild:
    def __init__(self, out: bytes = b"", err: bytes = b"", code: int = 0) -> None:
        self._stdout: IO[bytes] = io.BytesIO(out)
        self._stderr: IO[bytes] = io.BytesIO(err)
        self._code = code
        self.closed = False

    @property
    def stdout(self) -> IO[bytes]:
        return self._stdout

    @property
    def stderr(self) -> IO[bytes]:
        return self._stderr

    def wait(self) -> int:
        return self._code


class FakeDocker:
    """Stands in for docker: create, cp and rm, answered from a map of reference to tar bytes."""

    def __init__(
        self,
        images: Mapping[str, bytes],
        *,
        cp_code: int = 0,
        create_stdout: str | None = None,
    ) -> None:
        self.images = dict(images)
        self.cp_code = cp_code
        self.create_stdout = create_stdout
        self.calls: list[list[str]] = []
        self.ids: dict[str, str] = {}

    def __call__(self, argv: Sequence[str]) -> FakeChild:
        argv = list(argv)
        self.calls.append(argv)
        if argv[:2] == ["docker", "create"]:
            ref = argv[2]
            if ref not in self.images:
                return FakeChild(err=b"manifest unknown", code=1)
            container = f"{len(self.ids) + 1:064x}"
            self.ids[container] = ref
            out = (
                self.create_stdout
                if self.create_stdout is not None
                else container + "\n"
            )
            return FakeChild(out=out.encode())
        if argv[:2] == ["docker", "cp"]:
            container = argv[2].split(":", 1)[0]
            assert argv[2].endswith(f":{m.VERSIONS_ROOT}") and argv[3] == "-", argv
            ref = self.ids[container]
            return FakeChild(
                out=self.images[ref], err=b"no such path", code=self.cp_code
            )
        if argv[:3] == ["docker", "rm", "-v"]:
            return FakeChild()
        raise AssertionError(f"unexpected command {argv}")

    def verbs(self) -> list[str]:
        return [call[1] for call in self.calls]


def dockerfile_text(ref: str) -> str:
    return f"FROM scratch\nARG GHOST_BASE={ref}\n"


class MainCase(unittest.TestCase):
    def run_main(self, text: str, fake: FakeDocker) -> tuple[int, str, str]:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "Dockerfile"
            path.write_text(text, encoding="utf-8")
            out, err = io.StringIO(), io.StringIO()
            with redirect_stdout(out), redirect_stderr(err):
                code = m.main(["--dockerfile", str(path)], run=fake)
        return code, out.getvalue(), err.getvalue()

    def check(
        self,
        new_files: Mapping[str, Content],
        *,
        old_files: Mapping[str, Content] | None = None,
        new_version: str = NEW_VERSION,
        ref: str = NEW_REF,
    ) -> tuple[int, str, str, FakeDocker]:
        fake = FakeDocker(
            {
                ref: make_tar(new_version, new_files),
                OLD_REF: make_tar(OLD_VERSION, old_files or base_files()),
            }
        )
        code, out, err = self.run_main(dockerfile_text(ref), fake)
        return code, out, err, fake

    def expect_usage(self, text: str, fake: FakeDocker, message: str) -> FakeDocker:
        code, out, err = self.run_main(text, fake)
        self.assertEqual(code, m.EXIT_USAGE, out + err)
        self.assertIn("unusable input", err)
        self.assertIn(message, err)
        return fake


def pair(new_tar: bytes) -> dict[str, bytes]:
    """Both images: the new one as given, and the newest listed base, which is always read after it."""
    return {NEW_REF: new_tar, OLD_REF: make_tar(OLD_VERSION, base_files())}


class PassAndFailTest(MainCase):
    def test_identical_apart_from_the_version_directory_passes(self) -> None:
        code, out, _, fake = self.check(base_files())
        self.assertEqual(code, m.EXIT_OK, out)
        self.assertEqual(fake.verbs().count("create"), 2)
        self.assertEqual(fake.verbs().count("rm"), 2)

    def test_one_changed_byte_in_s3storage_fails_and_names_it(self) -> None:
        files = base_files()
        files[S3] = b"class S3Storage { /* storagE */ }\n"
        code, out, _, _ = self.check(files)
        self.assertEqual(code, m.EXIT_PROBLEM)
        self.assertIn(f"changed: {S3}", out.splitlines())

    def test_one_changed_byte_in_an_aws_sdk_file_fails(self) -> None:
        files = base_files()
        files[AWS_LICENSE] = b"licensE\n"
        code, out, _, _ = self.check(files)
        self.assertEqual(code, m.EXIT_PROBLEM)
        self.assertIn(f"changed: {AWS_LICENSE}", out.splitlines())

    def test_added_storage_file_fails(self) -> None:
        files = base_files()
        files["core/server/adapters/storage/Extra.js"] = b"// storage\n"
        code, out, _, _ = self.check(files)
        self.assertEqual(code, m.EXIT_PROBLEM)
        self.assertIn("added: core/server/adapters/storage/Extra.js", out.splitlines())

    def test_removed_storage_file_fails(self) -> None:
        files = base_files()
        del files["node_modules/@tryghost/thing/index.js"]
        code, out, _, _ = self.check(files)
        self.assertEqual(code, m.EXIT_PROBLEM)
        self.assertIn(
            "removed: node_modules/@tryghost/thing/index.js", out.splitlines()
        )

    def test_new_core_file_that_mentions_storage_fails(self) -> None:
        files = base_files()
        files["core/server/new.js"] = b"storage();\n"
        code, out, _, _ = self.check(files)
        self.assertEqual(code, m.EXIT_PROBLEM)
        self.assertIn("added: core/server/new.js", out.splitlines())

    def test_changed_core_file_without_the_word_passes(self) -> None:
        files = base_files()
        files["core/server/other.js"] = b"module.exports = 2;\n"
        code, out, _, _ = self.check(files)
        self.assertEqual(code, m.EXIT_OK, out)

    def test_localstorage_alone_does_not_count(self) -> None:
        files = base_files()
        files["core/server/uses-local.js"] = (
            b"localStorage.setItem('k', 1);\nsessionStorage.x;\n"
        )
        code, out, _, _ = self.check(files)
        self.assertEqual(code, m.EXIT_OK, out)

    def test_change_under_core_built_and_public_passes(self) -> None:
        files = base_files()
        files["core/built/admin/storage.js"] = b"other storage\n"
        files["core/frontend/public/storage.js"] = b"other storage\n"
        code, out, _, _ = self.check(files)
        self.assertEqual(code, m.EXIT_OK, out)

    def test_a_changed_symlink_under_core_fails_by_target_text(self) -> None:
        files = base_files()
        files["core/server/link.js"] = Sym("LocalStorageBase.js")
        code, out, _, _ = self.check(files)
        self.assertEqual(code, m.EXIT_PROBLEM)
        self.assertIn("changed: core/server/link.js", out.splitlines())

    def test_a_hard_link_follows_its_target_content(self) -> None:
        files = base_files()
        files[AWS_INDEX] = b"exports.a = 2;\n"
        code, out, _, _ = self.check(files)
        lines = out.splitlines()
        self.assertEqual(code, m.EXIT_PROBLEM)
        self.assertIn(f"changed: {AWS_INDEX}", lines)
        self.assertIn(
            "changed: node_modules/.pnpm/@aws-sdk+client-s3@3.1.2/node_modules/@aws-sdk/client-s3/dist/copy.js",
            lines,
        )

    def test_one_changed_byte_in_a_core_file_that_only_requires_the_aws_sdk_fails(
        self,
    ) -> None:
        files = base_files()
        files[REDIRECTS] = b"const { S3Client } = require('@aws-sdk/client-s3');\n\n"
        code, out, _, _ = self.check(files)
        self.assertEqual(code, m.EXIT_PROBLEM)
        self.assertIn(f"changed: {REDIRECTS}", out.splitlines())

    def test_a_new_core_file_that_only_requires_the_aws_sdk_fails(self) -> None:
        files = base_files()
        files["core/server/adapters/route-settings/Other.js"] = (
            b"require('@smithy/middleware');\n"
        )
        code, out, _, _ = self.check(files)
        self.assertEqual(code, m.EXIT_PROBLEM)
        self.assertIn(
            "added: core/server/adapters/route-settings/Other.js", out.splitlines()
        )

    def test_a_listed_base_reads_one_image_and_passes(self) -> None:
        fake = FakeDocker({LISTED_REF: make_tar("6.78.0", base_files())})
        code, out, _ = self.run_main(dockerfile_text(LISTED_REF), fake)
        self.assertEqual(code, m.EXIT_OK, out)
        self.assertEqual(fake.verbs().count("create"), 1)
        self.assertIn("a base already read", out)

    def test_a_listed_version_with_another_digest_is_compared(self) -> None:
        fake = FakeDocker(
            {
                OTHER_DIGEST_REF: make_tar(OLD_VERSION, base_files()),
                OLD_REF: make_tar(OLD_VERSION, base_files()),
            }
        )
        code, out, _ = self.run_main(dockerfile_text(OTHER_DIGEST_REF), fake)
        self.assertEqual(code, m.EXIT_OK, out)
        self.assertEqual(fake.verbs().count("create"), 2)


class UnusableInputTest(MainCase):
    def test_no_base_line_is_unusable(self) -> None:
        self.expect_usage(
            "FROM scratch\n", FakeDocker({}), "has no `ARG GHOST_BASE=<image>` line"
        )

    def test_two_base_lines_are_unusable(self) -> None:
        text = dockerfile_text(NEW_REF) + dockerfile_text(OLD_REF)
        self.expect_usage(text, FakeDocker({}), "has 2 `ARG GHOST_BASE=` lines")

    def test_a_base_line_without_a_digest_is_unusable(self) -> None:
        self.expect_usage(
            "ARG GHOST_BASE=ghost:6.90.0-alpine\n", FakeDocker({}), "no digest"
        )

    def test_a_tag_without_a_version_is_unusable(self) -> None:
        ref = "ghost:latest@sha256:" + "f" * 64
        self.expect_usage(
            dockerfile_text(ref), FakeDocker({ref: b""}), "no x.y.z version"
        )

    def test_a_failed_create_is_unusable_and_runs_no_cp(self) -> None:
        fake = FakeDocker({OLD_REF: make_tar(OLD_VERSION, base_files())})
        self.expect_usage(dockerfile_text(NEW_REF), fake, "docker create failed")
        self.assertNotIn("cp", fake.verbs())

    def test_a_create_id_that_is_not_64_hex_is_unusable(self) -> None:
        fake = FakeDocker(
            pair(make_tar(NEW_VERSION, base_files())), create_stdout="not-an-id\n"
        )
        self.expect_usage(
            dockerfile_text(NEW_REF), fake, "did not print a 64-hex container id"
        )
        self.assertNotIn("cp", fake.verbs())

    def test_a_failed_cp_is_unusable_and_the_container_is_removed(self) -> None:
        fake = FakeDocker(pair(make_tar(NEW_VERSION, base_files())), cp_code=1)
        self.expect_usage(dockerfile_text(NEW_REF), fake, "docker cp failed (exit 1)")
        self.assertIn("rm", fake.verbs())

    def test_a_truncated_tar_is_unusable_and_the_container_is_removed(self) -> None:
        tar = make_tar(NEW_VERSION, base_files())
        fake = FakeDocker(pair(tar[: len(tar) // 3]))
        self.expect_usage(
            dockerfile_text(NEW_REF), fake, "unreadable or truncated tar stream"
        )
        self.assertIn("rm", fake.verbs())

    def test_a_stream_that_is_not_a_tar_is_unusable(self) -> None:
        fake = FakeDocker(pair(b"this is not a tar archive\n" * 200))
        self.expect_usage(
            dockerfile_text(NEW_REF), fake, "unreadable or truncated tar stream"
        )
        self.assertIn("rm", fake.verbs())

    def test_a_tar_with_no_regular_files_is_unusable(self) -> None:
        fake = FakeDocker(pair(make_tar(NEW_VERSION, {})))
        self.expect_usage(dockerfile_text(NEW_REF), fake, "has no regular files")

    def test_two_version_directories_are_unusable(self) -> None:
        tar = make_tar(NEW_VERSION, base_files(), extra_dirs=["versions/6.91.0"])
        self.expect_usage(
            dockerfile_text(NEW_REF),
            FakeDocker(pair(tar)),
            "exactly one version directory",
        )

    def test_a_version_that_differs_from_the_tag_is_unusable(self) -> None:
        fake = FakeDocker(pair(make_tar("6.91.0", base_files())))
        self.expect_usage(
            dockerfile_text(NEW_REF), fake, "holds version 6.91.0, its tag says 6.90.0"
        )

    def test_a_hard_link_to_nothing_is_unusable(self) -> None:
        files = base_files()
        files["node_modules/.pnpm/x/copy.js"] = Hard("core/server/nowhere.js")
        self.expect_usage(
            dockerfile_text(NEW_REF),
            FakeDocker(pair(make_tar(NEW_VERSION, files))),
            "names no regular file read before it",
        )

    def test_each_proof_file_must_be_seen(self) -> None:
        cases: list[tuple[str, str]] = [
            (S3, "S3Storage.js"),
            (LOCAL_BASE, "LocalStorageBase.js"),
            (AWS_LICENSE, "@aws-sdk/client-s3"),
            (STORAGE_BASE, "storage-base"),
        ]
        for gone, named in cases:
            with self.subTest(gone=gone):
                files = base_files()
                for path in list(files):
                    if path == gone or (
                        gone == AWS_LICENSE and "@aws-sdk/client-s3" in path
                    ):
                        del files[path]
                if gone == STORAGE_BASE:
                    files = {k: v for k, v in files.items() if "storage-base" not in k}
                fake = FakeDocker(pair(make_tar(NEW_VERSION, files)))
                self.expect_usage(dockerfile_text(NEW_REF), fake, named)
                self.assertIn("rm", fake.verbs())


class RuleTest(unittest.TestCase):
    def test_counts_by_rule(self) -> None:
        self.assertTrue(m.counts("core/server/x.js", b"STORAGE"))
        self.assertFalse(m.counts("core/server/x.ts", b"storage"))
        self.assertFalse(m.counts("core/server/x.js", b"localStorage"))
        self.assertFalse(m.counts("core/built/x.js", b"storage"))
        self.assertFalse(m.counts("core/frontend/public/x.js", b"storage"))
        self.assertTrue(m.counts("node_modules/@aws-sdk/x/README.md", b""))
        self.assertTrue(m.counts("node_modules/@tryghost/x/a.js", b"Storage"))
        self.assertFalse(m.counts("node_modules/@tryghost/x/a.png", b"storage"))
        self.assertFalse(m.counts("node_modules/@other/x/a.js", b"storage"))
        self.assertTrue(m.counts("core/server/x.js", b"require('@aws-sdk/client-s3')"))
        self.assertTrue(m.counts("core/server/x.mjs", b"from '@smithy/types'"))
        self.assertFalse(m.counts("core/server/x.ts", b"@aws-sdk/client-s3"))
        self.assertFalse(m.counts("core/server/x.js", b"no store here"))


if __name__ == "__main__":
    unittest.main()

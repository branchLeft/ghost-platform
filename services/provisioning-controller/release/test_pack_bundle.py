"""Tests for pack_bundle.py: determinism, the bundle contract, and the refusals.

Run from this directory: python3 -m unittest -v test_pack_bundle
"""

from __future__ import annotations

import hashlib
import io
import os
import tarfile
import tempfile
import unittest
from pathlib import Path

import pack_bundle


def _write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def _make_dist(root: Path, order: list[str], stamp: int) -> Path:
    """A build-output tree (``src/`` and a ``mock/`` beside it), files created in ``order``, all stamped."""
    dist = root / "dist"
    files = {
        "src/bin.js": "#!/usr/bin/env node\nimport './main.js';\n",
        "src/main.js": "export const a = 1;\n",
        "src/service/store.js": "export const s = 2;\n",
        "mock/main.js": "export const m = 3;\n",
    }
    for name in order:
        target = dist / name
        _write(target, files[name])
        os.utime(target, (stamp, stamp))
    return dist


def _make_node_modules(root: Path, stamp: int) -> Path:
    """A flat production install: one package of real files, plus the installer's dot-bookkeeping."""
    modules = root / "node_modules"
    _write(modules / "zod" / "package.json", '{"name": "zod"}\n')
    _write(modules / "zod" / "index.js", "export const z = 1;\n")
    _write(modules / ".modules.yaml", f"prunedAt: {stamp}\n")
    _write(modules / ".pnpm" / "state", f"{stamp}\n")
    _write(modules / "zod" / ".hidden-inside", "kept: only top-level dot names are bookkeeping\n")
    for path in modules.rglob("*"):
        os.utime(path, (stamp, stamp))
    return modules


def _make_launcher(root: Path, mode: int = 0o644) -> Path:
    launcher = root / "provisioning-controller"
    _write(launcher, "#!/bin/sh\nexit 69\n")
    os.chmod(launcher, mode)
    return launcher


ALL_DIST = ["src/bin.js", "src/main.js", "src/service/store.js", "mock/main.js"]


class PackBundleTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _pack(
        self,
        dist: Path,
        modules: Path,
        launcher: Path,
        out: Path,
        version: str = "0.1.0",
    ) -> Path:
        stage = self.root / f"stage-{out.name}"
        pack_bundle.assemble(dist, modules, launcher, stage)
        return pack_bundle.pack(stage, version, out)

    def _pack_default(self, out: str = "out") -> Path:
        dist = _make_dist(self.root, ALL_DIST, stamp=5)
        modules = _make_node_modules(self.root, stamp=5)
        return self._pack(dist, modules, _make_launcher(self.root), self.root / out)

    def test_two_packs_of_the_same_tree_are_byte_identical(self) -> None:
        # Opposite creation order and different times: the bytes must not care.
        dist_a = _make_dist(self.root / "a", ALL_DIST, stamp=1_000_000_000)
        dist_b = _make_dist(self.root / "b", list(reversed(ALL_DIST)), stamp=2_000_000_000)
        modules_a = _make_node_modules(self.root / "a", stamp=1_000_000_000)
        modules_b = _make_node_modules(self.root / "b", stamp=2_000_000_000)
        launcher_a = _make_launcher(self.root / "a")
        launcher_b = _make_launcher(self.root / "b", mode=0o600)
        first = self._pack(dist_a, modules_a, launcher_a, self.root / "out-a")
        second = self._pack(dist_b, modules_b, launcher_b, self.root / "out-b")
        self.assertEqual(first.read_bytes(), second.read_bytes())

    def test_the_digest_file_names_the_bytes_it_sits_beside(self) -> None:
        tarball = self._pack_default()
        digest = hashlib.sha256(tarball.read_bytes()).hexdigest()
        sidecar = (self.root / "out" / (tarball.name + ".sha256")).read_text(encoding="utf-8")
        self.assertEqual(sidecar, f"{digest}  {tarball.name}\n")

    def test_the_bundle_holds_the_binary_as_a_regular_executable(self) -> None:
        tarball = self._pack_default()
        with tarfile.open(tarball, mode="r:gz") as tar:
            names = tar.getnames()
            binary = tar.getmember(pack_bundle.BINARY_RELATIVE)
            self.assertTrue(binary.isreg())
            self.assertEqual(binary.mode, 0o755)
            self.assertEqual((binary.uid, binary.gid, binary.mtime), (0, 0, 0))
            self.assertEqual(names, sorted(names))
        pack_bundle.check_bundle(tarball)

    def test_the_bundle_layout_is_the_controller_its_dependencies_and_a_module_marker(self) -> None:
        tarball = self._pack_default()
        with tarfile.open(tarball, mode="r:gz") as tar:
            names = tar.getnames()
            marker = tar.extractfile("lib/package.json")
            self.assertIsNotNone(marker)
            assert marker is not None
            self.assertEqual(marker.read().decode("utf-8"), pack_bundle.package_json_text())
        self.assertEqual(
            names,
            [
                "bin/provisioning-controller",
                "lib/node_modules/zod/.hidden-inside",
                "lib/node_modules/zod/index.js",
                "lib/node_modules/zod/package.json",
                "lib/package.json",
                "lib/src/bin.js",
                "lib/src/main.js",
                "lib/src/service/store.js",
            ],
        )

    def test_the_mock_and_the_installers_bookkeeping_are_left_out(self) -> None:
        tarball = self._pack_default()
        with tarfile.open(tarball, mode="r:gz") as tar:
            names = tar.getnames()
        self.assertFalse([name for name in names if name.startswith("lib/mock")])
        self.assertFalse([name for name in names if "/.modules.yaml" in name or "/.pnpm/" in name])

    def test_the_module_marker_says_the_compiled_files_are_modules(self) -> None:
        self.assertEqual(pack_bundle.package_json_text(), '{\n  "private": true,\n  "type": "module"\n}\n')

    def test_the_bundle_name_ends_in_tgz_as_the_attest_action_requires(self) -> None:
        name = pack_bundle.bundle_name("1.2.3")
        self.assertEqual(name, "provisioning-controller-bundle-1.2.3.tgz")
        self.assertTrue(name.endswith(".tgz"))

    def test_a_version_that_is_not_semver_is_refused(self) -> None:
        dist = _make_dist(self.root, ALL_DIST, stamp=1)
        modules = _make_node_modules(self.root, stamp=1)
        with self.assertRaisesRegex(pack_bundle.BundleError, "not MAJOR.MINOR.PATCH"):
            self._pack(dist, modules, _make_launcher(self.root), self.root / "out", version="0.1")

    def test_a_missing_launcher_is_refused(self) -> None:
        dist = _make_dist(self.root, ALL_DIST, stamp=1)
        modules = _make_node_modules(self.root, stamp=1)
        with self.assertRaisesRegex(pack_bundle.BundleError, "not a regular file"):
            self._pack(dist, modules, self.root / "absent", self.root / "out")

    def test_a_build_with_no_entry_is_refused(self) -> None:
        dist = _make_dist(self.root, ["src/main.js"], stamp=1)
        modules = _make_node_modules(self.root, stamp=1)
        with self.assertRaisesRegex(pack_bundle.BundleError, "no src/bin.js"):
            self._pack(dist, modules, _make_launcher(self.root), self.root / "out")

    def test_a_missing_dependencies_directory_is_refused(self) -> None:
        dist = _make_dist(self.root, ALL_DIST, stamp=1)
        with self.assertRaisesRegex(pack_bundle.BundleError, "production install"):
            self._pack(dist, self.root / "absent", _make_launcher(self.root), self.root / "out")

    def test_a_link_in_the_compiled_output_is_refused(self) -> None:
        dist = _make_dist(self.root, ALL_DIST, stamp=1)
        modules = _make_node_modules(self.root, stamp=1)
        os.symlink(dist / "src" / "main.js", dist / "src" / "link.js")
        with self.assertRaisesRegex(pack_bundle.BundleError, "holds a link"):
            self._pack(dist, modules, _make_launcher(self.root), self.root / "out")

    def test_a_link_in_the_dependencies_is_refused(self) -> None:
        # A pnpm default (non-hoisted) install is all links: it must fail here, not on the host.
        dist = _make_dist(self.root, ALL_DIST, stamp=1)
        modules = _make_node_modules(self.root, stamp=1)
        os.symlink(modules / "zod", modules / "linked")
        with self.assertRaisesRegex(pack_bundle.BundleError, "holds a link at lib/node_modules/linked"):
            self._pack(dist, modules, _make_launcher(self.root), self.root / "out")

    def test_a_bundle_with_no_binary_is_refused_on_pack(self) -> None:
        stage = self.root / "stage"
        _write(stage / "lib" / "src" / "bin.js", "x\n")
        with self.assertRaisesRegex(pack_bundle.BundleError, "has no bin/provisioning-controller"):
            pack_bundle.pack(stage, "0.1.0", self.root / "out")

    def test_a_bundle_whose_binary_lost_its_executable_bit_is_refused(self) -> None:
        stage = self.root / "stage"
        _write(stage / "bin" / "provisioning-controller", "x\n")
        os.chmod(stage / "bin" / "provisioning-controller", 0o644)
        # pack() sets the mode itself, whatever the disk says.
        tarball = pack_bundle.pack(stage, "0.1.0", self.root / "out")
        with tarfile.open(tarball, mode="r:gz") as tar:
            self.assertEqual(tar.getmember(pack_bundle.BINARY_RELATIVE).mode, 0o755)
        # A bundle built with the binary stripped of its executable bit is refused.
        bare = self.root / "bare.tar.gz"
        with tarfile.open(bare, mode="w:gz") as tar:
            info = tarfile.TarInfo(pack_bundle.BINARY_RELATIVE)
            data = b"x\n"
            info.size = len(data)
            info.mode = 0o644
            tar.addfile(info, io.BytesIO(data))
        with self.assertRaisesRegex(pack_bundle.BundleError, "not executable"):
            pack_bundle.check_bundle(bare)

    def test_a_bundle_that_has_the_binary_but_not_what_it_runs_is_refused(self) -> None:
        stage = self.root / "stage"
        _write(stage / "bin" / "provisioning-controller", "x\n")
        tarball = pack_bundle.pack(stage, "0.1.0", self.root / "out")
        with self.assertRaisesRegex(pack_bundle.BundleError, "has no lib/src/bin.js"):
            pack_bundle.check_bundle(tarball)


if __name__ == "__main__":
    unittest.main()

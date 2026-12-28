"""The entrypoint's bundled-theme refresh (docker-entrypoint.branchleft.sh,
refresh_bundled_themes). The upstream entrypoint seeds a bundled theme into the
content volume only when that theme directory is absent, so a site whose volume
already holds an older copy never gets the platform footer credit
(themes/footer-credit/README.md). The wrapper replaces such a copy before Ghost
starts, and only while the copy still matches the pinned, unpatched bundle hash.
These tests run the real wrapper with a stub for the upstream entrypoint.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import signal
import subprocess
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
WRAPPER = ROOT / "docker-entrypoint.branchleft.sh"
PARTIAL = Path("partials") / "platform-footer-credit.hbs"
CREDIT = '<span class="platform-footer-credit">PLATFORM</span>'
# The credit partial the image shipped before the "Published on" wording.
OLD_CREDIT = '<span class="platform-footer-credit">Powered by PublicPress. Published with Ghost.</span>'
GHOST_BOOT = ["node", "current/index.js"]
# Storage guard settings that pass the wrapper's checks without a real S3 setup.
STORAGE_OK = {
    "BRANCHLEFT_ALLOW_LOCAL_STORAGE": "true",
    **{
        f"storage__{feature}__adapter": "ScanningStorageAdapter"
        for feature in ("images", "media", "files")
    },
    **{f"storage__{feature}__wraps": "LocalImagesStorage" for feature in ("images", "media", "files")},
}
# The unpatched bundle of the "older" theme, as the manifest pins it.
PRISTINE_OLDER = {
    "package.json": '{"name":"older","version":"2"}',
    "default.hbs": "pristine footer\n",
}
# The same theme as the images before the footer step installed it: the bundle
# plus the font files the Dockerfile's theme loop copied in (the font step and
# the footer patch came later). This is a state that really shipped, and it lacks
# the credit partial, so it is the state the refresh exists for.
FONTS_OLDER = {
    **PRISTINE_OLDER,
    "assets/platform-fonts/fonts.css": "@font-face { font-family: X; src: url(X.woff2); }\n",
    "assets/platform-fonts/X/X.woff2": "font bytes\n",
}


# The image's own Casper as an earlier image installed it: the fetched bundle, the
# font files and the footer partial of that image's wording. A later image's
# partial differs, so a volume holding this copy is the state the refresh exists for.
IMAGE_CASPER = {
    "package.json": '{"name":"casper","version":"5.12.5"}',
    "default.hbs": "casper bundle\n",
    "partials/platform-footer-credit.hbs": OLD_CREDIT,
    "assets/platform-fonts/fonts.css": "@font-face { font-family: X; src: url(X.woff2); }\n",
    "assets/platform-fonts/X/X.woff2": "font bytes\n",
}
REAL_MV = shutil.which("mv") or "/bin/mv"
# A stand-in mv for the races: after the copy is moved aside into the backup folder,
# another start is simulated by creating a folder (or a link) at the theme's own name.
RACE_STUB = """#!/bin/sh
"$REAL_MV" "$@" || exit $?
case "$2" in
*theme-backup-pre-footer-credit/*)
    case "$RACE_KIND" in
    dir) mkdir -p "$RACE_TARGET" && echo other > "$RACE_TARGET/marker" ;;
    link) ln -s "$RACE_LINK" "$RACE_TARGET" ;;
    esac ;;
esac
"""


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)


def tree_sha256(root: Path) -> str:
    """The same hash as themes/lib/treehash.mjs treeSha256, for regular files."""
    lines = []
    files = sorted(
        (p for p in root.rglob("*") if p.is_file() and not p.is_symlink()),
        key=lambda p: p.relative_to(root).as_posix(),
    )
    for path in files:
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        lines.append(f"{digest}  {path.relative_to(root).as_posix()}\n")
    return hashlib.sha256("".join(lines).encode()).hexdigest()


class ThemeRefreshTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.install = self.tmp / "ghost"
        self.content = self.tmp / "content"
        self.seed = self.install / "content.orig" / "themes"
        self.site = self.content / "themes"
        self.bin = self.tmp / "bin"
        self.bin.mkdir()
        stub = self.bin / "docker-entrypoint.sh"
        stub.write_text('#!/bin/sh\necho "UPSTREAM $*"\n')
        stub.chmod(0o755)

        # The image's bundled themes: "fresh" is patched (has the credit partial).
        write(self.seed / "fresh" / "package.json", '{"name":"fresh","version":"2"}')
        write(self.seed / "fresh" / PARTIAL, CREDIT)
        write(self.seed / "fresh" / "default.hbs", "{{> platform-footer-credit}}\n")
        # "older" is patched in the image; the site's copy predates the credit.
        write(self.seed / "older" / "package.json", '{"name":"older","version":"2"}')
        write(self.seed / "older" / PARTIAL, CREDIT)
        write(self.seed / "older" / "default.hbs", "image footer\n")

        # The trees shipped images installed for "older": the unpatched bundle
        # (the image before the footer and font steps) is listed.
        self.write_shipped("older", PRISTINE_OLDER)

    def write_shipped(self, name: str, files: dict[str, str]) -> None:
        """Add the tree an earlier image installed for `name` to the shipped list."""
        root = Path(tempfile.mkdtemp(prefix=f"shipped-{name}-", dir=self.tmp))
        for rel, text in files.items():
            write(root / rel, text)
        pins = self.install / "bundled-theme-pins.txt"
        with pins.open("a") as out:
            out.write(f"{name} {tree_sha256(root)}\n")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def site_older_pristine(self) -> None:
        """The site holds an unmodified copy of the older bundled theme."""
        for rel, text in PRISTINE_OLDER.items():
            write(self.site / "older" / rel, text)

    def run_wrapper(
        self, args: list[str], extra_env: dict[str, str] | None = None, timeout: float = 20.0
    ) -> subprocess.CompletedProcess[str]:
        env = {
            "PATH": f"{self.bin}{os.pathsep}/usr/bin{os.pathsep}/bin",
            "GHOST_INSTALL": str(self.install),
            "GHOST_CONTENT": str(self.content),
            **STORAGE_OK,
            **(extra_env or {}),
        }
        # Its own process group, so a hung hash child is killed with the wrapper and
        # never outlives the test (a FIFO or /dev/zero read blocks forever).
        proc = subprocess.Popen(
            ["sh", str(WRAPPER), *args],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
        try:
            out, err = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.communicate()
            self.fail(f"the wrapper did not return within {timeout}s")
        return subprocess.CompletedProcess(proc.args, proc.returncode, out, err)

    def assert_no_staged_copies(self) -> None:
        self.assertEqual(list(self.site.glob(".older.refresh*")), [])

    def test_unmodified_stale_bundled_theme_is_replaced_and_backed_up(self) -> None:
        self.site_older_pristine()
        result = self.run_wrapper(GHOST_BOOT)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("UPSTREAM", result.stdout)
        self.assertEqual((self.site / "older" / "default.hbs").read_text(), "image footer\n")
        self.assertEqual((self.site / "older" / PARTIAL).read_text(), CREDIT)
        kept = list((self.content / "theme-backup-pre-footer-credit").glob("older.*"))
        self.assertEqual(len(kept), 1, "the replaced copy is moved aside, not deleted")
        self.assertEqual((kept[0] / "default.hbs").read_text(), "pristine footer\n")
        self.assert_no_staged_copies()

    def test_copy_as_an_earlier_image_installed_it_with_fonts_is_replaced(self) -> None:
        # The shipped list holds the tree an earlier image installed after its
        # font step, not the bare bundle; the site's copy is exactly that tree.
        self.write_shipped("older", FONTS_OLDER)
        for rel, text in FONTS_OLDER.items():
            write(self.site / "older" / rel, text)
        result = self.run_wrapper(GHOST_BOOT)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.site / "older" / "default.hbs").read_text(), "image footer\n")
        self.assertEqual((self.site / "older" / PARTIAL).read_text(), CREDIT)
        kept = list((self.content / "theme-backup-pre-footer-credit").glob("older.*"))
        self.assertEqual(len(kept), 1)
        self.assertEqual((kept[0] / "assets" / "platform-fonts" / "fonts.css").read_text(),
                         FONTS_OLDER["assets/platform-fonts/fonts.css"])
        self.assert_no_staged_copies()

    def test_copy_with_an_older_footer_wording_is_replaced(self) -> None:
        # A shipped image installed "older" with the previous footer wording: its
        # partial is not the image's own, so the refresh replaces it like an absent one.
        shipped = {**PRISTINE_OLDER, PARTIAL.as_posix(): OLD_CREDIT}
        self.write_shipped("older", shipped)
        for rel, text in shipped.items():
            write(self.site / "older" / rel, text)
        result = self.run_wrapper(GHOST_BOOT)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.site / "older" / "default.hbs").read_text(), "image footer\n")
        self.assertEqual((self.site / "older" / PARTIAL).read_text(), CREDIT)
        kept = list((self.content / "theme-backup-pre-footer-credit").glob("older.*"))
        self.assertEqual(len(kept), 1, "the replaced copy is moved aside, not deleted")
        self.assertEqual((kept[0] / PARTIAL).read_text(), OLD_CREDIT)
        self.assert_no_staged_copies()

    def test_older_footer_wording_that_is_not_shipped_is_left_alone(self) -> None:
        # The same old partial, but the tenant changed the copy: it matches no shipped tree.
        write(self.site / "older" / "default.hbs", "tenant's own footer\n")
        write(self.site / "older" / "package.json", PRISTINE_OLDER["package.json"])
        write(self.site / "older" / PARTIAL, OLD_CREDIT)
        result = self.run_wrapper(GHOST_BOOT)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.site / "older" / PARTIAL).read_text(), OLD_CREDIT)
        self.assertEqual((self.site / "older" / "default.hbs").read_text(), "tenant's own footer\n")
        self.assertFalse((self.content / "theme-backup-pre-footer-credit").exists())

    def test_modified_bundled_theme_is_left_untouched(self) -> None:
        self.site_older_pristine()
        write(self.site / "older" / "default.hbs", "tenant's own footer\n")
        result = self.run_wrapper(GHOST_BOOT)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.site / "older" / "default.hbs").read_text(), "tenant's own footer\n")
        self.assertFalse((self.site / "older" / PARTIAL).exists())
        self.assertFalse((self.content / "theme-backup-pre-footer-credit").exists())
        # Every start runs this; a customised copy is left with no line at all.
        self.assertEqual(result.stderr, "")

    def test_partial_that_is_a_symlink_to_a_fifo_or_device_never_blocks(self) -> None:
        # A symlink whose target blocks a read (a FIFO, or an endless device) must
        # return promptly and leave the theme alone, not stall the start.
        fifo = self.tmp / "fifo"
        os.mkfifo(fifo)
        for target in (fifo, Path("/dev/zero")):
            with self.subTest(target=str(target)):
                self.site_older_pristine()
                partial = self.site / "older" / PARTIAL
                partial.parent.mkdir(parents=True, exist_ok=True)
                os.symlink(target, partial)
                result = self.run_wrapper(GHOST_BOOT, timeout=10.0)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("UPSTREAM", result.stdout)
                self.assertTrue(partial.is_symlink())
                self.assertEqual((self.site / "older" / "default.hbs").read_text(), "pristine footer\n")
                self.assertFalse((self.content / "theme-backup-pre-footer-credit").exists())
                self.assert_no_staged_copies()
                partial.unlink()
                shutil.rmtree(self.site / "older")

    def make_ghost_own_theme(self, name: str) -> Path:
        """Ghost's own copy of a theme under versions/, reached through `current`."""
        version = self.install / "versions" / "6.78.0"
        write(version / "content" / "themes" / name / "default.hbs", "ghost's own footer\n")
        current = self.install / "current"
        if not current.is_symlink():
            os.symlink(version, current)
        return version / "content" / "themes" / name

    def test_link_into_ghost_own_copy_is_replaced_by_the_image_copy(self) -> None:
        ghost_copy = self.make_ghost_own_theme("older")
        self.site.mkdir(parents=True)
        os.symlink(self.install / "current" / "content" / "themes" / "older", self.site / "older")
        result = self.run_wrapper(GHOST_BOOT)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("UPSTREAM", result.stdout)
        self.assertFalse((self.site / "older").is_symlink(), "the link is gone")
        self.assertEqual((self.site / "older" / "default.hbs").read_text(), "image footer\n")
        self.assertEqual((self.site / "older" / PARTIAL).read_text(), CREDIT)
        kept = list((self.content / "theme-backup-pre-footer-credit").glob("older.*"))
        self.assertEqual(len(kept), 1, "the link is moved aside, not deleted")
        self.assertTrue(kept[0].is_symlink())
        self.assertEqual((ghost_copy / "default.hbs").read_text(), "ghost's own footer\n",
                         "Ghost's own copy is never written")
        self.assert_no_staged_copies()

    def test_link_the_site_owner_made_elsewhere_is_left_alone(self) -> None:
        elsewhere = self.tmp / "tenant-own" / "older"
        write(elsewhere / "default.hbs", "tenant's linked footer\n")
        self.site.mkdir(parents=True)
        os.symlink(elsewhere, self.site / "older")
        result = self.run_wrapper(GHOST_BOOT)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.site / "older").is_symlink(), "the owner's link is kept")
        self.assertEqual((elsewhere / "default.hbs").read_text(), "tenant's linked footer\n")
        self.assertFalse((self.content / "theme-backup-pre-footer-credit").exists())

    def test_a_volume_holding_this_images_casper_is_refreshed_by_a_later_image(self) -> None:
        # The copy an earlier image installed is recorded, as the image's pins record it.
        self.write_shipped("casper", IMAGE_CASPER)
        for rel, text in IMAGE_CASPER.items():
            write(self.site / "casper" / rel, text)
        # A later image ships Casper with another footer partial.
        later = dict(IMAGE_CASPER, **{"partials/platform-footer-credit.hbs": CREDIT})
        for rel, text in later.items():
            write(self.seed / "casper" / rel, text)
        result = self.run_wrapper(GHOST_BOOT)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.site / "casper" / PARTIAL).read_text(), CREDIT)
        self.assertIn("replaced a stale shipped copy", result.stderr)
        kept = list((self.content / "theme-backup-pre-footer-credit").glob("casper.*"))
        self.assertEqual(len(kept), 1, "the earlier Casper is kept in the backup")

    def install_race_mv(self) -> None:
        stub = self.bin / "mv"
        stub.write_text(RACE_STUB)
        stub.chmod(0o755)

    def race_env(self, kind: str, link: Path | None = None) -> dict[str, str]:
        return {
            "REAL_MV": REAL_MV,
            "RACE_KIND": kind,
            "RACE_TARGET": str(self.site / "older"),
            "RACE_LINK": str(link or self.tmp),
        }

    def test_a_start_that_loses_the_race_leaves_the_other_result(self) -> None:
        self.site_older_pristine()
        self.install_race_mv()
        result = self.run_wrapper(GHOST_BOOT, self.race_env("dir"))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("another start", result.stderr)
        self.assertEqual((self.site / "older" / "marker").read_text(), "other\n")
        self.assertEqual(list(self.site.glob(".older.*")), [], "no staged copy is left")
        kept = list((self.content / "theme-backup-pre-footer-credit").glob("older.*"))
        self.assertEqual(len(kept), 1, "the previous copy is kept in the backup")
        self.assertEqual((kept[0] / "default.hbs").read_text(), PRISTINE_OLDER["default.hbs"])

    def test_a_copy_is_never_moved_through_a_link_another_start_made(self) -> None:
        self.site_older_pristine()
        elsewhere = self.tmp / "elsewhere"
        write(elsewhere / "keep.txt", "kept\n")
        self.install_race_mv()
        result = self.run_wrapper(GHOST_BOOT, self.race_env("link", elsewhere))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.site / "older").is_symlink(), "the other start's link is left as it is")
        self.assertEqual(sorted(p.name for p in elsewhere.iterdir()), ["keep.txt"])
        self.assertEqual(list(self.site.glob(".older.*")), [], "no staged copy is left")

    def test_failed_copy_leaves_the_old_theme_live(self) -> None:
        self.site_older_pristine()
        # A dangling symlink in the image copy makes `cp -RL` fail.
        os.remove(self.seed / "older" / "default.hbs")
        os.symlink(self.tmp / "nowhere", self.seed / "older" / "default.hbs")
        result = self.run_wrapper(GHOST_BOOT)
        self.assertEqual(result.returncode, 0, "a failed refresh must not stop Ghost")
        self.assertIn("UPSTREAM", result.stdout)
        self.assertIn("WARNING: could not copy bundled theme older", result.stderr)
        self.assertEqual((self.site / "older" / "default.hbs").read_text(), "pristine footer\n")
        self.assertFalse((self.site / "older" / PARTIAL).exists())
        self.assertFalse((self.content / "theme-backup-pre-footer-credit").exists())
        self.assert_no_staged_copies()

    def test_unreadable_tenant_copy_never_stops_ghost(self) -> None:
        # A bundled name whose copy cannot be read: the hash or the owner lookup
        # may fail, and the refresh must warn and leave it, not stop the start.
        self.site_older_pristine()
        locked = self.site / "older" / "locked"
        write(locked / "x.txt", "y\n")
        os.chmod(locked, 0)
        try:
            result = self.run_wrapper(GHOST_BOOT)
        finally:
            os.chmod(locked, 0o755)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("UPSTREAM", result.stdout)

    def test_current_bundled_theme_is_left_alone(self) -> None:
        write(self.site / "fresh" / "default.hbs", "tenant edit\n")
        write(self.site / "fresh" / PARTIAL, CREDIT)
        result = self.run_wrapper(GHOST_BOOT)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.site / "fresh" / "default.hbs").read_text(), "tenant edit\n")
        self.assertFalse((self.content / "theme-backup-pre-footer-credit").exists())

    def test_tenant_theme_outside_the_bundle_is_left_alone(self) -> None:
        write(self.site / "tenant-custom" / "default.hbs", "custom\n")
        result = self.run_wrapper(GHOST_BOOT)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.site / "tenant-custom" / "default.hbs").read_text(), "custom\n")

    def test_missing_bundled_theme_is_left_to_upstream_seed(self) -> None:
        self.site.mkdir(parents=True)
        result = self.run_wrapper(GHOST_BOOT)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((self.site / "older").exists())

    def test_refresh_runs_only_when_ghost_starts(self) -> None:
        self.site_older_pristine()
        result = self.run_wrapper(["sh", "-c", "true"])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.site / "older" / "default.hbs").read_text(), "pristine footer\n")

    def test_storage_guard_still_refuses_before_any_refresh(self) -> None:
        self.site_older_pristine()
        env = {
            "PATH": f"{self.bin}{os.pathsep}/usr/bin{os.pathsep}/bin",
            "GHOST_INSTALL": str(self.install),
            "GHOST_CONTENT": str(self.content),
        }
        result = subprocess.run(
            ["sh", str(WRAPPER), *GHOST_BOOT], env=env, capture_output=True, text=True, check=False
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("FATAL:", result.stderr)
        self.assertEqual((self.site / "older" / "default.hbs").read_text(), "pristine footer\n")


# The installed tree of each bundled theme that carries the previous footer wording
# ("Powered by PublicPress. Published with Ghost."), as the image installed it from
# e9f16425 until this change. Taken from the generator's output at the PR's base.
PREVIOUS_WORDING_TREES = {
    "bulletin": "8b93bdd8e70d74026c2b59c6c376eb17501de1582a5d5ae3565cc0ef2955d035",
    "digest": "2e22a6efd3a1c7bd1b0e23fd7465f8d4500658a9f14ad5878aa7bb1a355a13a7",
    "edition": "4ece5afd21fb1a1e08c670e19935de03b67c1e2f10d51faa191762bbf7a6ffba",
    "episode": "030c9ccaf62c18f24303a9e0b081f3687ce3ba8a082245c8472ae2b6fb25bd5b",
    "headline": "c9cfe5d0cdb74e11109e6f40afced9f5366adeb2a363194b0b28d53b92f5c5c2",
    "journal": "907cc2f5436945ef2b4993e0360a66499a65302a442d6d7b43c9c925bae75822",
    "london": "cacbfd7d7fa30caf0e2cb79779c927f1df6d3cc6503fd4a5e86d5d4b865bdfd0",
    "ruby": "6b65f75ea17caf036310f23465473591cd5940e7fabeb2554de665c922d4f5cb",
    "solo": "82ea2f936991e7e73ed48025dda21fb4e3ef0a977420e6e0c14314f38c099217",
    "starter": "376c8ffb6c6805423a7383e5cca96a4a00f8817969d76615de754e99775ab3ab",
}


class RealShippedList(unittest.TestCase):
    """The committed themes/shipped-trees.txt, not a list the test writes itself."""

    def test_every_fetched_theme_has_a_listed_tree(self) -> None:
        """A fetched theme with no listed tree is never refreshed. The lines' values are
        checked by the image build's own proof, not here: the test cannot hold the bytes."""
        manifest = json.loads((ROOT / "themes" / "manifest.json").read_text())
        listed = {
            line.split(" ")[0]
            for line in (ROOT / "themes" / "shipped-trees.txt").read_text().splitlines()
        }
        missing = [
            theme["name"]
            for theme in manifest["themes"]
            if theme.get("source") == "github" and theme["name"] not in listed
        ]
        self.assertEqual(missing, [], "themes/shipped-trees.txt lacks a tree for these fetched themes")

    def test_previous_wording_trees_are_listed(self) -> None:
        listed = set()
        for line in (ROOT / "themes" / "shipped-trees.txt").read_text().splitlines():
            name, _, digest = line.partition(" ")
            listed.add((name, digest))
        missing = sorted(
            f"{name} {digest}"
            for name, digest in PREVIOUS_WORDING_TREES.items()
            if (name, digest) not in listed
        )
        self.assertEqual(
            missing,
            [],
            "themes/shipped-trees.txt lacks the trees that carry the previous footer "
            "wording, so a site holding them would never be refreshed",
        )


if __name__ == "__main__":
    unittest.main()

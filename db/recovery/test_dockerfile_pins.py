#!/usr/bin/env python3
"""Pin tests for db/recovery/Dockerfile.

These read the Dockerfile text only. They prove that every base image is
digest-pinned, that the base digest is the one the image scan judged, that
the apt-supplied `age` and python3 are purged, that `age` comes from the
pinned source build, and that the package removal names exactly the expected
packages, keeps what the MySQL programs and the proofs need, purges perl-base
last and alone, and never touches dpkg's records. The live scan of the built
image runs in CI through the image-scan gate, not here.
"""

from __future__ import annotations

import pathlib
import re
import unittest

DOCKERFILE = pathlib.Path(__file__).with_name("Dockerfile")

# The digest the scan judged: debian:trixie-slim as published on 2026-11-10.
SCANNED_BASE_DIGEST = "sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2"
# The Go builder for the pinned age source build (golang:1.27.5-trixie).
GO_BUILDER_DIGEST = "sha256:9e90ede802d84ae4c908cea5ebd9751386bd5c925d94e51c45b38844341e4e50"
# The age source tag v1.3.2 and the commit it names.
AGE_TAG = "v1.3.2"
AGE_COMMIT = "b74dce4cdbe35b5e5f66c06d9612b72f89028758"
# The zlib1g version that clears the base's zlib finding.
ZLIB_FIXED = "1:1.3.dfsg+really1.3.1-1+deb13u1"
# The glibc version that clears the glibc findings that have a fix.
LIBC_FIXED = "2.41-12+deb13u6"

# The MySQL client plugins package is purged with --force-depends alone:
# mysql-community-client-core declares it as a Depends.
FORCED_DEPENDS_PACKAGE = "mysql-community-client-plugins"
# perl-base is Essential, is purged in its own call, and is the last removal.
LAST_PACKAGE = "perl-base"

# Packages the removal step purges, exactly: the REMOVED list plus the two above.
REMOVED_LIST_PACKAGES = {
    "adduser", "apt", "bsdutils", "debian-archive-keyring", "dirmngr", "gnupg", "gnupg-l10n",
    "gpg", "gpg-agent", "gpgconf", "gpgsm", "krb5-locales", "libapt-pkg7.0", "libassuan9",
    "libaudit-common", "libaudit1", "libblkid1", "libbsd0", "libcap-ng0", "libcrypt1",
    "libdb5.3t64", "libffi8", "libgcrypt20", "libgnutls30t64", "libgpg-error0", "libhogweed6t64",
    "libidn2-0", "libksba8", "liblastlog2-2", "libldap2", "liblz4-1", "libmount1", "libncursesw6",
    "libnettle8t64", "libnpth0t64", "libp11-kit0", "libpam-modules", "libpam-modules-bin",
    "libpam-runtime", "libpam0g", "libreadline8t64", "libsasl2-2", "libsasl2-modules-db",
    "libseccomp2", "libsemanage-common", "libsemanage2", "libsepol2", "libsmartcols1",
    "libsqlite3-0", "libtasn1-6", "libudev1", "libunistring5", "libuuid1", "libxxhash0", "login",
    "login.defs", "mecab-ipadic", "mecab-ipadic-utf8", "mecab-utils", "mount", "ncurses-bin",
    "passwd", "pinentry-curses", "readline-common", "sqv", "util-linux",
}
# Essential packages in the removal: each needs --force-remove-essential.
ESSENTIAL_REMOVED = {"bsdutils", "ncurses-bin", "util-linux", "perl-base"}
# Packages that must still be present after the removal: the MySQL programs and
# what they link, the shell and tools the proofs use, and dpkg itself.
MUST_STAY = {
    "mysql-community-client", "mysql-community-client-core", "mysql-community-server-core",
    "mysql-common", "libtirpc3t64", "libgssapi-krb5-2", "libmecab2", "libnuma1", "libaio1",
    "bash", "dash", "coreutils", "grep", "dpkg", "libc-bin", "ca-certificates", "openssl",
    "tzdata",
}

FROM_RE = re.compile(r"^FROM\s+(\S+)", re.MULTILINE)
DIGEST_RE = re.compile(r"@sha256:[0-9a-f]{64}\b")
REMOVED_RE = re.compile(r'REMOVED="([^"]*)"')
DPKG_PURGE_RE = re.compile(r"dpkg --purge[^;\n]*")
# Shell line continuations inside the RUN, joined the way the Dockerfile parser joins them.
CONTINUATION_RE = re.compile(r"\\\n")


def _joined(text: str) -> str:
    return CONTINUATION_RE.sub("", text)


class DockerfilePinTests(unittest.TestCase):
    def setUp(self) -> None:
        self.text = DOCKERFILE.read_text(encoding="utf-8")
        self.joined = _joined(self.text)
        self.froms = FROM_RE.findall(self.text)

    def removal_run(self) -> str:
        """The RUN that removes packages and proves what is left."""
        match = re.search(r"^RUN set -eu;.*?(?=^\S)", self.joined, re.MULTILINE | re.DOTALL)
        if match is None:
            self.fail("no RUN that removes packages")
        return match.group(0)

    def removed_names(self) -> list[str]:
        match = REMOVED_RE.search(self.removal_run())
        if match is None:
            self.fail("the removal RUN does not name REMOVED packages")
        return match.group(1).split()

    def test_every_from_is_digest_pinned(self) -> None:
        self.assertTrue(self.froms, "no FROM line found")
        for image in self.froms:
            self.assertRegex(image, DIGEST_RE, f"FROM is not digest-pinned: {image}")

    def test_final_base_is_the_scanned_digest(self) -> None:
        final = self.froms[-1]
        self.assertEqual(
            final,
            f"debian:trixie-slim@{SCANNED_BASE_DIGEST}",
            "the final FROM must be the base digest the image scan judged",
        )

    def test_go_builder_is_digest_pinned(self) -> None:
        self.assertIn(f"golang:1.27.5-trixie@{GO_BUILDER_DIGEST}", self.froms)

    def test_age_source_is_pinned_to_tag_and_commit(self) -> None:
        self.assertIn(f"--branch {AGE_TAG}", self.text)
        self.assertIn(AGE_COMMIT, self.text)

    def test_zlib_is_pinned_to_the_fixed_version(self) -> None:
        self.assertIn(f"zlib1g={ZLIB_FIXED}", self.text)

    def test_glibc_is_pinned_to_the_fixed_version(self) -> None:
        for package in ("libc6", "libc-bin"):
            self.assertIn(f"{package}={LIBC_FIXED}", self.text)

    def test_passwd_and_login_defs_are_not_pinned(self) -> None:
        for package in ("passwd", "login.defs"):
            self.assertNotRegex(self.joined, rf"\b{re.escape(package)}=", f"{package} is pinned")

    def test_python3_is_purged_in_the_run_that_uses_it(self) -> None:
        run = re.search(r"RUN python3 /opt/branchleft/install_host_prereqs\.py(?:[^\n]*\\\n)*[^\n]*", self.joined)
        if run is None:
            self.fail("no RUN runs install_host_prereqs.py under python3")
        purge = re.search(r"apt-get purge[^\n]*", run.group(0))
        if purge is None:
            self.fail("that RUN does not purge anything")
        purge_line = purge.group(0)
        self.assertIn("--auto-remove", purge_line)
        for package in ("python3", "python3-minimal"):
            self.assertRegex(purge_line, rf"\b{package}\b")

    def test_debian_age_is_purged(self) -> None:
        self.assertRegex(self.text, r"apt-get purge[^\n]*\bage\b")

    def test_age_binary_comes_from_the_build_stage(self) -> None:
        self.assertIn("COPY --from=age-build", self.text)

    def test_removed_packages_are_exactly_the_expected_set(self) -> None:
        names = self.removed_names()
        self.assertEqual(len(names), len(set(names)), "a package is named twice")
        self.assertEqual(set(names), REMOVED_LIST_PACKAGES)

    def test_no_kept_package_is_removed(self) -> None:
        purged = set(self.removed_names()) | {FORCED_DEPENDS_PACKAGE, LAST_PACKAGE}
        self.assertFalse(MUST_STAY & purged, "a package the image needs is purged")

    def test_forced_depends_is_only_for_the_plugins_package(self) -> None:
        run = self.removal_run()
        self.assertEqual(run.count("--force-depends"), 1)
        self.assertIn(f"dpkg --purge --force-depends {FORCED_DEPENDS_PACKAGE};", run)
        code = "\n".join(line for line in self.joined.splitlines() if not line.lstrip().startswith("#"))
        self.assertEqual(code.count("--force-depends"), 1, "--force-depends is used outside the plugins call")

    def test_essential_force_names_only_essential_packages(self) -> None:
        run = self.removal_run()
        forced = [c for c in DPKG_PURGE_RE.findall(run) if "--force-remove-essential" in c]
        self.assertEqual(len(forced), 2, "expected one call for the list and one for perl-base")
        self.assertIn("--force-remove-essential $REMOVED", forced[0])
        self.assertTrue(ESSENTIAL_REMOVED - {LAST_PACKAGE} <= set(self.removed_names()))
        self.assertEqual(forced[1].split()[-1], LAST_PACKAGE)

    def test_perl_base_is_purged_last_and_alone(self) -> None:
        calls = DPKG_PURGE_RE.findall(self.removal_run())
        self.assertEqual(calls[-1].split()[-1], LAST_PACKAGE, "perl-base is not the last dpkg purge")
        self.assertNotIn(LAST_PACKAGE, " ".join(c for c in calls[:-1]))
        self.assertEqual(calls[-1].split()[-1], LAST_PACKAGE)

    def test_apt_cache_is_cleared_before_apt_is_purged(self) -> None:
        run = self.removal_run()
        self.assertLess(run.index("apt-get clean"), run.index("dpkg --purge --force-remove-essential $REMOVED"))
        self.assertNotIn("apt-get purge", run)

    def test_apt_is_purged_with_its_libraries(self) -> None:
        names = set(self.removed_names())
        for package in ("apt", "libapt-pkg7.0", "adduser", "passwd", "login.defs"):
            self.assertIn(package, names)

    def test_removal_uses_dpkg_only(self) -> None:
        self.assertNotIn("apt-get purge", self.removal_run())

    def test_removal_is_followed_by_proofs(self) -> None:
        run = self.removal_run()
        self.assertIn("dpkg-query -W", run)
        self.assertIn("install ok installed", run)
        self.assertIn(f"for pkg in {FORCED_DEPENDS_PACKAGE} {LAST_PACKAGE} $REMOVED", run)
        self.assertIn("for prog in mysql mysqldump mysqlbinlog age; do \"$prog\" --version", run)
        self.assertIn("age-keygen", run)
        self.assertIn("ldd", run)
        self.assertIn("'not found'", run)
        self.assertIn("/usr/lib/mysql/plugin/*.so", run)
        self.assertIn("exit 1", run)
        self.assertNotIn("python3 --version", run)
        self.assertGreater(run.index("for prog in"), run.index("perl-base"))

    def test_removal_follows_the_age_copy(self) -> None:
        self.assertLess(self.joined.index("COPY --from=age-build"), self.joined.index("RUN set -eu;"))

    def test_nothing_edits_dpkg_records(self) -> None:
        for line in self.joined.splitlines():
            if "/var/lib/dpkg" not in line:
                continue
            self.assertNotRegex(line, r"\b(rm|unlink|truncate|sed|cp|mv|tee|install)\b", line)
            self.assertNotIn(">", line, line)
        self.assertNotRegex(self.joined, r"COPY[^\n]*/var/lib/dpkg")


if __name__ == "__main__":
    unittest.main()

#!/usr/bin/env python3
"""Unit tests for provision_tenant_volume.

Covers the one runtime-isolation control that fails open, including the
UID-freeing regression a slug-only assertion once missed. See
test_provision_tenant_volume.md for the coverage rationale.

Every `docker` invocation and every filesystem call is mocked; no daemon, no
network, no root.
"""

from __future__ import annotations

import json
import os
import pathlib
import re
import tempfile
import unittest
from unittest import mock

import provision_tenant_volume as ptv

# The component's volume-name functions, read as text. Each is a single
# template literal of the form `ghost-${slug}<suffix>`.
NAMING_TS = pathlib.Path(__file__).resolve().parents[2] / "infra" / "tenant" / "naming.ts"
TS_VOLUME_RE = re.compile(
    r"export function (contentVolumeName|adaptersVolumeName)\(slug: string\): string \{\s*"
    r"return `([a-z-]*)\$\{slug\}([a-z-]*)`;"
)

# Literal, so these tests do not depend on the list under test.
INFRASTRUCTURE_NAMES = ("website", "edge", "db", "monitoring", "nextcloud1", "mail-spool", "activitypub")


class FakeDocker:
    """Stands in for `subprocess.run` against the `docker` CLI.

    `volumes` is the host's state: volume name -> mountpoint.
    """

    def __init__(self, volumes=None, fail_on=None):
        self.volumes = dict(volumes or {})
        self.fail_on = fail_on
        self.calls: list[list[str]] = []

    def __call__(self, argv, capture_output=None, text=None, check=None):
        self.calls.append(argv)
        args = argv[1:]

        if self.fail_on and self.fail_on in " ".join(args):
            return _Result(1, "", "docker refused")

        if args[:3] == ["volume", "ls", "--quiet"]:
            if "--filter" in args:
                wanted = args[args.index("--filter") + 1].removeprefix("name=^").removesuffix("$")
                names = [name for name in self.volumes if name == wanted]
            else:
                names = list(self.volumes)
            return _Result(0, "".join(f"{name}\n" for name in names), "")

        if args[:2] == ["volume", "inspect"]:
            name = args[2]
            if name not in self.volumes:
                return _Result(1, "", f"no such volume: {name}")
            return _Result(0, f'"{self.volumes[name]}"\n', "")

        if args[:2] == ["volume", "create"]:
            name = args[2]
            self.volumes[name] = f"/var/lib/docker/volumes/{name}/_data"
            return _Result(0, f"{name}\n", "")

        raise AssertionError(f"unexpected docker call: {argv}")


class _Result:
    def __init__(self, returncode, stdout, stderr):
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


class FakeFs:
    """An in-memory stand-in for the script's filesystem operations."""

    def __init__(self, files=None, dirs=None):
        self.files: dict[str, str] = dict(files or {})
        self.dirs: set[str] = set(dirs or [])
        self.owners: dict[str, tuple[int, int]] = {}
        self.modes: dict[str, int] = {}
        self.write_modes: dict[str, int] = {}

    def listdir(self, path):
        if path not in self.dirs:
            return []
        prefix = path.rstrip("/") + "/"
        return [name[len(prefix) :] for name in self.files if name.startswith(prefix)]

    def read_text(self, path):
        if path not in self.files:
            raise FileNotFoundError(path)
        return self.files[path]

    def write_text(self, path, text, mode):
        self.files[path] = text
        self.write_modes[path] = mode

    def makedirs(self, path, mode):
        self.dirs.add(path)
        self.modes[path] = mode

    def chown(self, path, uid, gid):
        self.owners[path] = (uid, gid)

    def chmod(self, path, mode):
        self.modes[path] = mode


CLAIMS = "/etc/branchleft/tenant-uids"


def provision(slug, uid, docker, fs):
    return ptv.provision_tenant_volumes(slug, uid, run=docker, claim_dir=CLAIMS, fs=fs)


class ValidationTests(unittest.TestCase):
    def test_rejects_a_slug_the_component_would_also_reject(self):
        for slug in ("1blog", "Blog", "blog_one", "blog one", "", "blog/../website", "blog-", "-blog"):
            with self.subTest(slug=slug):
                with self.assertRaises(ptv.ProvisionError):
                    ptv.validate_slug(slug)

    def test_accepts_the_slug_length_boundary(self):
        # The control that the trailing-hyphen rejection above narrows the
        # accepted set rather than breaking it: a single character and the
        # maximum length both still pass, and the maximum length still fails
        # if it ends in a hyphen.
        ptv.validate_slug("a")
        ptv.validate_slug("a" * ptv.MAX_SLUG_LENGTH)
        with self.assertRaises(ptv.ProvisionError):
            ptv.validate_slug(("a" * (ptv.MAX_SLUG_LENGTH - 1)) + "-")

    def test_rejects_a_reserved_stack_name(self):
        # `website` already runs under /opt/branchleft/website on app1.
        for slug in INFRASTRUCTURE_NAMES:
            with self.subTest(slug=slug):
                with self.assertRaises(ptv.ProvisionError):
                    ptv.validate_slug(slug)

    def test_rejects_the_reserved_website_stack_slug(self):
        # The platform's own website runs as a stack on the shared host under
        # this slug; a tenant must not take its project directory or unit name.
        with self.assertRaises(ptv.ProvisionError):
            ptv.validate_slug("publicpress-website")

    def test_accepts_tenant_zero_and_an_unregistered_slug(self):
        # Controls: the refusal above is the register's infrastructure
        # entries only, not every registered name.
        ptv.validate_slug("blog")
        ptv.validate_slug("demo-1")

    def test_reads_the_register_beside_the_script_first(self):
        with tempfile.TemporaryDirectory() as directory:
            beside = os.path.join(directory, "tenant-names.json")
            with open(beside, "w", encoding="utf-8") as handle:
                json.dump({"version": 1, "names": [{"name": "only-this", "kind": "infrastructure"}]}, handle)
            with mock.patch.object(ptv, "REGISTER_CANDIDATES", (beside, "/nonexistent/x.json")):
                self.assertEqual(ptv.reserved_stack_names(), ("only-this",))
                with self.assertRaises(ptv.ProvisionError):
                    ptv.validate_slug("only-this")
                ptv.validate_slug("website")

    def test_fails_closed_when_the_register_is_absent(self):
        # No register means no list to check against: every slug is refused,
        # including ones that would otherwise pass, and the error names the file.
        with mock.patch.object(ptv, "REGISTER_CANDIDATES", ("/nonexistent/tenant-names.json",)):
            for slug in ("demo-1", "blog"):
                with self.subTest(slug=slug):
                    with self.assertRaisesRegex(ptv.ProvisionError, "tenant-names.json"):
                        ptv.validate_slug(slug)

    def test_fails_closed_when_the_register_is_unreadable(self):
        with tempfile.TemporaryDirectory() as directory:
            broken = os.path.join(directory, "tenant-names.json")
            with open(broken, "w", encoding="utf-8") as handle:
                handle.write("{not json")
            with mock.patch.object(ptv, "REGISTER_CANDIDATES", (broken,)):
                with self.assertRaises(ptv.ProvisionError):
                    ptv.validate_slug("demo-1")

    def test_rejects_a_uid_outside_the_reserved_range(self):
        for uid in (0, 999, ptv.TENANT_UID_MIN - 1, ptv.TENANT_UID_MAX + 1):
            with self.subTest(uid=uid):
                with self.assertRaises(ptv.ProvisionError):
                    ptv.validate_uid(uid)

    def test_volume_names_match_the_component(self):
        # infra/tenant/naming.ts derives the same two strings; a disagreement
        # here produces a stack whose external volumes do not exist.
        self.assertEqual(ptv.content_volume_name("blog"), "ghost-blog-content")
        self.assertEqual(ptv.adapters_volume_name("blog"), "ghost-blog-adapters")
        # render-core/src/naming.ts#metricsVolumeName is the other side.
        self.assertEqual(ptv.metrics_volume_name("blog"), "ghost-blog-metrics")

    def test_the_metrics_volume_is_scoped_to_its_tenant(self):
        self.assertNotEqual(ptv.metrics_volume_name("blog"), ptv.metrics_volume_name("news"))
        self.assertNotEqual(ptv.metrics_volume_name("blog"), ptv.content_volume_name("blog"))
        self.assertNotEqual(ptv.metrics_volume_name("blog"), ptv.adapters_volume_name("blog"))


class ClaimParsingTests(unittest.TestCase):
    def test_round_trips(self):
        self.assertEqual(ptv.parse_claim(ptv.render_claim("blog", 30001)), ("blog", 30001))

    def test_refuses_an_unreadable_claim_rather_than_guessing(self):
        for text in ("", "slug=blog\n", "uid=30001\n", "nonsense\n", "slug=blog\nuid=x\n"):
            with self.subTest(text=text):
                with self.assertRaises(ptv.ProvisionError):
                    ptv.parse_claim(text)


class FirstProvisionTests(unittest.TestCase):
    def setUp(self):
        self.docker = FakeDocker()
        self.fs = FakeFs()
        self.actions = provision("blog", 30001, self.docker, self.fs)

    def test_creates_exactly_the_three_volumes(self):
        # The exact set, not a membership check: a fourth volume, or one fewer,
        # is a different stack from the one render-core declares `external`.
        self.assertEqual(
            sorted(self.docker.volumes),
            ["ghost-blog-adapters", "ghost-blog-content", "ghost-blog-metrics"],
        )
        created = [call[-1] for call in self.docker.calls if call[1:3] == ["volume", "create"]]
        self.assertEqual(
            sorted(created), ["ghost-blog-adapters", "ghost-blog-content", "ghost-blog-metrics"]
        )

    def test_owns_the_metrics_volume_to_the_tenant_uid_at_0755(self):
        # The tenant's own process writes the file; the host's exporter, another
        # user, reads it, so the directory is traversable by everyone.
        path = self.docker.volumes["ghost-blog-metrics"]
        self.assertEqual(self.fs.owners[path], (30001, 30001))
        self.assertEqual(self.fs.modes[path], 0o755)

    def test_the_metrics_volume_gets_no_seed_file(self):
        # It holds only the file the tenant's process creates.
        path = self.docker.volumes["ghost-blog-metrics"]
        self.assertEqual([p for p in self.fs.files if p.startswith(path)], [])

    def test_the_three_volumes_carry_their_three_owners_side_by_side(self):
        owners = {
            name: (self.fs.owners[path], self.fs.modes[path])
            for name, path in self.docker.volumes.items()
        }
        self.assertEqual(
            owners,
            {
                "ghost-blog-content": ((30001, 30001), 0o700),
                "ghost-blog-adapters": ((0, 0), 0o555),
                "ghost-blog-metrics": ((30001, 30001), 0o755),
            },
        )

    def test_owns_the_content_volume_to_the_tenant_uid_at_0700(self):
        path = self.docker.volumes["ghost-blog-content"]
        self.assertEqual(self.fs.owners[path], (30001, 30001))
        self.assertEqual(self.fs.modes[path], 0o700)

    def test_leaves_the_adapters_volume_unwritable_by_the_tenant(self):
        # Ghost `require()`s JavaScript out of this path; writable, an
        # arbitrary-file-write bug becomes Node execution at the next restart.
        path = self.docker.volumes["ghost-blog-adapters"]
        self.assertEqual(self.fs.owners[path], (0, 0))
        self.assertEqual(self.fs.modes[path], 0o555)

    def test_seeds_the_volume_so_dockers_copy_up_never_fires(self):
        # A non-empty volume is never populated from the image path, which is
        # what stops Docker re-applying the image's world-writable content
        # directory over the ownership set above.
        path = f"{self.docker.volumes['ghost-blog-content']}/{ptv.SEED_FILE}"
        self.assertIn(path, self.fs.files)

    def test_writes_the_claim_where_the_tenant_cannot_reach_it(self):
        # Not in the content volume: unlink is governed by the containing
        # directory, and the tenant owns that one.
        entry = f"{CLAIMS}/blog"
        self.assertEqual(self.fs.files[entry], "slug=blog\nuid=30001\n")
        self.assertEqual(self.fs.owners[entry], (0, 0))
        self.assertEqual(self.fs.modes[entry], 0o600)
        self.assertEqual(self.fs.owners[CLAIMS], (0, 0))
        self.assertEqual(self.fs.modes[CLAIMS], 0o700)

    def test_the_claim_is_not_inside_the_content_volume(self):
        content = self.docker.volumes["ghost-blog-content"]
        for path, text in self.fs.files.items():
            if path.startswith(content):
                self.assertNotIn("uid=", text)

    def test_reports_what_it_did(self):
        self.assertTrue(any("created volume ghost-blog-content" in a for a in self.actions))
        self.assertTrue(any("claimed uid 30001" in a for a in self.actions))


class IdempotencyTests(unittest.TestCase):
    def test_a_second_run_with_the_same_uid_changes_nothing_material(self):
        docker, fs = FakeDocker(), FakeFs()
        provision("blog", 30001, docker, fs)
        before = dict(fs.files)
        actions = provision("blog", 30001, docker, fs)
        self.assertEqual(fs.files, before)
        self.assertTrue(any("already existed" in a for a in actions))


class TopUpTests(unittest.TestCase):
    """A tenant provisioned before the metrics volume existed is topped up by a re-run."""

    def snapshot(self, docker, fs):
        content = docker.volumes["ghost-blog-content"]
        adapters = docker.volumes["ghost-blog-adapters"]
        return {
            "files": dict(fs.files),
            "content": (fs.owners[content], fs.modes[content]),
            "adapters": (fs.owners[adapters], fs.modes[adapters]),
            "register": (fs.files[f"{CLAIMS}/blog"], fs.owners[f"{CLAIMS}/blog"], fs.modes[f"{CLAIMS}/blog"]),
            "seed": fs.files[f"{content}/{ptv.SEED_FILE}"],
        }

    def host_with_only_the_first_two_volumes(self):
        docker, fs = FakeDocker(), FakeFs()
        provision("blog", 30001, docker, fs)
        # What a host provisioned by the earlier two-volume script holds.
        metrics = docker.volumes.pop("ghost-blog-metrics")
        fs.owners.pop(metrics)
        fs.modes.pop(metrics)
        docker.calls.clear()
        return docker, fs

    def test_a_rerun_creates_only_the_missing_metrics_volume(self):
        docker, fs = self.host_with_only_the_first_two_volumes()
        before = self.snapshot(docker, fs)
        actions = provision("blog", 30001, docker, fs)
        created = [call[-1] for call in docker.calls if call[1:3] == ["volume", "create"]]
        self.assertEqual(created, ["ghost-blog-metrics"])
        self.assertIn("created volume ghost-blog-metrics", actions)
        self.assertIn("volume ghost-blog-content already existed", actions)
        self.assertIn("volume ghost-blog-adapters already existed", actions)
        # The content volume, its seed file and the register entry are untouched.
        self.assertEqual(self.snapshot(docker, fs), before)
        path = docker.volumes["ghost-blog-metrics"]
        self.assertEqual((fs.owners[path], fs.modes[path]), ((30001, 30001), 0o755))

    def test_a_rerun_with_all_three_present_creates_nothing_and_changes_no_ownership(self):
        docker, fs = FakeDocker(), FakeFs()
        provision("blog", 30001, docker, fs)
        owners, modes, files = dict(fs.owners), dict(fs.modes), dict(fs.files)
        docker.calls.clear()
        actions = provision("blog", 30001, docker, fs)
        self.assertEqual([c for c in docker.calls if c[1:3] == ["volume", "create"]], [])
        for name in ("content", "adapters", "metrics"):
            self.assertIn(f"volume ghost-blog-{name} already existed", actions)
        self.assertEqual(fs.owners, owners)
        self.assertEqual(fs.modes, modes)
        self.assertEqual(fs.files, files)


class UidCollisionTests(unittest.TestCase):
    def test_refuses_a_uid_another_tenant_already_holds(self):
        docker, fs = FakeDocker(), FakeFs()
        provision("blog", 30001, docker, fs)
        with self.assertRaises(ptv.ProvisionError) as caught:
            provision("news", 30001, docker, fs)
        self.assertIn("already claimed", str(caught.exception))

    def test_the_check_reads_the_host_not_an_argument(self):
        # The claim is recovered from the host's own register, so a second
        # tenant repo that has never seen the first repo's config is still
        # refused.
        docker = FakeDocker({"ghost-blog-content": "/v/blog"})
        fs = FakeFs(files={f"{CLAIMS}/blog": "slug=blog\nuid=30007\n"}, dirs={CLAIMS})
        with self.assertRaises(ptv.ProvisionError):
            provision("news", 30007, docker, fs)

    def test_allows_a_free_uid_alongside_an_existing_tenant(self):
        docker, fs = FakeDocker(), FakeFs()
        provision("blog", 30001, docker, fs)
        provision("news", 30002, docker, fs)
        self.assertIn("ghost-news-content", docker.volumes)

    def test_each_tenant_gets_its_own_metrics_volume_owned_to_its_own_uid(self):
        docker, fs = FakeDocker(), FakeFs()
        provision("blog", 30001, docker, fs)
        provision("news", 30002, docker, fs)
        blog, news = docker.volumes["ghost-blog-metrics"], docker.volumes["ghost-news-metrics"]
        self.assertNotEqual(blog, news)
        self.assertEqual(fs.owners[blog], (30001, 30001))
        self.assertEqual(fs.owners[news], (30002, 30002))

    def test_refuses_changing_a_provisioned_tenants_uid(self):
        # The content is 0700 to the old uid; re-owning it is a migration with
        # a copy step, not a re-run.
        docker, fs = FakeDocker(), FakeFs()
        provision("blog", 30001, docker, fs)
        with self.assertRaises(ptv.ProvisionError) as caught:
            provision("blog", 30002, docker, fs)
        self.assertIn("already holds uid 30001", str(caught.exception))


class DeletedClaimTests(unittest.TestCase):
    """The regression that a slug-only assertion did not catch."""

    def setUp(self):
        self.docker, self.fs = FakeDocker(), FakeFs()
        provision("blog", 30001, self.docker, self.fs)
        # Whatever the tenant can reach inside its own volume, gone.
        content = self.docker.volumes["ghost-blog-content"]
        for path in [p for p in self.fs.files if p.startswith(content)]:
            del self.fs.files[path]

    def test_a_tenant_emptying_its_own_volume_does_not_free_its_uid(self):
        with self.assertRaises(ptv.ProvisionError) as caught:
            provision("news", 30001, self.docker, self.fs)
        self.assertIn("already claimed", str(caught.exception))

    def test_nor_does_it_free_the_slug(self):
        with self.assertRaises(ptv.ProvisionError):
            provision("blog", 30002, self.docker, self.fs)

    def test_the_register_still_reports_the_uid(self):
        claims = ptv.existing_claims(run=self.docker, claim_dir=CLAIMS, fs=self.fs)
        self.assertEqual(claims, {"blog": 30001})


class UnestablishableAllocationTests(unittest.TestCase):
    def test_a_volume_with_no_register_entry_is_a_refusal_not_a_free_uid(self):
        # The state a host provisioned before the register existed is in, and
        # the state a wiped register leaves. Reporting it as free is what would
        # hand two tenants one UID.
        docker = FakeDocker({"ghost-blog-content": "/v/blog"})
        fs = FakeFs()
        with self.assertRaises(ptv.ProvisionError) as caught:
            ptv.existing_claims(run=docker, claim_dir=CLAIMS, fs=fs)
        self.assertIn("no entry in", str(caught.exception))

    def test_an_unreadable_register_entry_is_a_refusal(self):
        docker = FakeDocker({"ghost-blog-content": "/v/blog"})
        fs = FakeFs(files={f"{CLAIMS}/blog": "corrupt\n"}, dirs={CLAIMS})
        with self.assertRaises(ptv.ProvisionError):
            ptv.existing_claims(run=docker, claim_dir=CLAIMS, fs=fs)

    def test_a_claim_whose_filename_and_content_disagree_is_a_refusal(self):
        docker = FakeDocker()
        fs = FakeFs(files={f"{CLAIMS}/blog": "slug=news\nuid=30001\n"}, dirs={CLAIMS})
        with self.assertRaises(ptv.ProvisionError) as caught:
            ptv.existing_claims(run=docker, claim_dir=CLAIMS, fs=fs)
        self.assertIn("disagreeing", str(caught.exception))


class FailureTests(unittest.TestCase):
    def test_a_docker_failure_is_an_error_not_a_silent_pass(self):
        docker = FakeDocker(fail_on="volume create")
        with self.assertRaises(ptv.ProvisionError):
            provision("blog", 30001, docker, FakeFs())


class MainTests(unittest.TestCase):
    def run_main(self, argv, *, euid=0, docker=None, fs=None):
        lines: list[str] = []
        code = ptv.main(
            argv,
            geteuid=lambda: euid,
            run=docker or FakeDocker(),
            fs=fs or FakeFs(),
            out=lines.append,
        )
        return code, lines

    def test_refuses_to_run_as_a_non_root_user(self):
        code, _ = self.run_main(["blog", "--uid", "30001"], euid=1000)
        self.assertEqual(code, 1)

    def test_provisions_and_reports(self):
        docker, fs = FakeDocker(), FakeFs()
        code, lines = self.run_main(["blog", "--uid", "30001"], docker=docker, fs=fs)
        self.assertEqual(code, 0)
        self.assertTrue(any("claimed uid 30001" in line for line in lines))

    def test_list_claims_needs_neither_a_slug_nor_a_uid(self):
        # The whole point of asking is not knowing which UIDs are taken.
        docker = FakeDocker({"ghost-blog-content": "/v/blog"})
        fs = FakeFs(files={f"{CLAIMS}/blog": "slug=blog\nuid=30001\n"}, dirs={CLAIMS})
        code, lines = self.run_main(["--list-claims"], docker=docker, fs=fs)
        self.assertEqual(code, 0)
        self.assertEqual(lines, ["blog=30001"])

    def test_list_claims_rejects_a_slug_or_uid_rather_than_ignoring_it(self):
        for argv in (["blog", "--list-claims"], ["--list-claims", "--uid", "30001"]):
            with self.subTest(argv=argv):
                code, _ = self.run_main(argv)
                self.assertEqual(code, 1)

    def test_a_missing_uid_is_an_error_not_a_default(self):
        code, _ = self.run_main(["blog"])
        self.assertEqual(code, 1)

    def test_a_refusal_becomes_a_non_zero_exit(self):
        docker, fs = FakeDocker(), FakeFs()
        self.run_main(["blog", "--uid", "30001"], docker=docker, fs=fs)
        code, _ = self.run_main(["news", "--uid", "30001"], docker=docker, fs=fs)
        self.assertEqual(code, 1)


class NoFollowTests(unittest.TestCase):
    def test_the_real_writer_refuses_to_follow_a_symlink(self):
        # The seed file is created inside a directory the tenant owns, so a
        # symlink planted at that path would otherwise be followed by a
        # root-run write.
        import os
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            target = os.path.join(tmp, "target")
            link = os.path.join(tmp, "link")
            os.symlink(target, link)
            with self.assertRaises(OSError):
                ptv._RealFs().write_text(link, "x", 0o600)
            self.assertFalse(os.path.exists(target))


class TestVolumeNamesAgreeWithTheComponentSource(unittest.TestCase):
    """The host creates these volumes and the rendered stack declares them by
    name. If the component's template and this script's constants drift, the
    stack refers to volumes that were never created."""

    def test_the_component_templates_render_the_names_this_script_creates(self) -> None:
        text = NAMING_TS.read_text(encoding="utf-8")
        found = {m.group(1): (m.group(2), m.group(3)) for m in TS_VOLUME_RE.finditer(text)}
        self.assertEqual(
            set(found),
            {"contentVolumeName", "adaptersVolumeName"},
            f"{NAMING_TS} does not hold both volume-name templates in the expected form; "
            "provision_tenant_volume.py cannot be compared with it",
        )
        rendered = {
            "content": (f"{found['contentVolumeName'][0]}blog{found['contentVolumeName'][1]}",
                        ptv.content_volume_name("blog")),
            "adapters": (f"{found['adaptersVolumeName'][0]}blog{found['adaptersVolumeName'][1]}",
                         ptv.adapters_volume_name("blog")),
        }
        for kind, (from_ts, from_python) in rendered.items():
            self.assertEqual(
                from_ts,
                from_python,
                f"{kind} volume name: {NAMING_TS} renders {from_ts!r} for slug 'blog' but "
                "provision_tenant_volume.py creates a different name",
            )


if __name__ == "__main__":
    unittest.main()

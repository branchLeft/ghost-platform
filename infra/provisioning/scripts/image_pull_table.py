"""Every use of the five derived images, and the scanner that checks the table.

The five derived images are db-recovery, drain-sidecar, mail-collector,
demo-edge and portal-apps. ROWS names each place in the three repositories
that uses one of them: the file, the route, and the kind of credential.
test_image_pull_table.py fails when a use has no row, and when a row for a
scanned repository names a use that no longer exists.

The rule for a use (a site):
- a line in a counted file that holds the prefix ghcr.io/branchleft/ followed
  by one of the five names, where the name is not followed by a letter, a
  digit, an underscore, a dot or a hyphen;
- a counted file is one whose name ends in a suffix in COUNTED_SUFFIXES
  (workflow, Ansible and compose YAML, JSON, Jinja templates, shell, Python,
  TypeScript, systemd units, text lists) or in .example;
- a line whose first non-blank characters are a comment marker is not a use.

The scanner does not tell a pull from a push or a pin, so each row records
its route instead.

Deliberately not counted:
- Markdown: documentation prose names images and pulls nothing.
- Test code: a path with a directory named test, tests, __tests__, molecule
  or test-support; a file named test_* or test-*; a name with .test. or .spec.
  in it. A test fixture names an image to exercise a check, not to run it.
- .image-scan-exemptions.json: scan exemptions keyed by image; nothing pulls.
- JavaScript: no file outside the test files on main names one of the five.
- Bare names with no ghcr.io prefix, such as the derived list in the mirror
  inventory. The scanner cannot see them: a known gap, not a pass.
"""

from __future__ import annotations

import argparse
import os
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

DERIVED_NAMES: tuple[str, ...] = (
    "db-recovery",
    "drain-sidecar",
    "mail-collector",
    "demo-edge",
    "portal-apps",
)

REPO_GHOST = "ghost-platform"
REPO_SHARED = "shared-infra"
REPO_WORKFLOWS = "github-workflows"
ALL_REPOS: tuple[str, ...] = (REPO_GHOST, REPO_SHARED, REPO_WORKFLOWS)

ROUTE_HOST_PULL = "pulled by a host"
ROUTE_HOST_PUSH = "pushed to a host by the control plane"
ROUTE_CI_PULL = "pulled by a CI job"
ROUTE_CI_BUILD = "built and pushed by its own CI job"
ROUTE_SCRIPT_PULL = "pulled by a script run by hand or by a job"
ROUTE_CARRIED = "carried to a host by the owner"
ROUTE_NOT_PULL = "named, not pulled (check, placeholder or record)"
ROUTES: frozenset[str] = frozenset(
    {
        ROUTE_HOST_PULL,
        ROUTE_HOST_PUSH,
        ROUTE_CI_PULL,
        ROUTE_CI_BUILD,
        ROUTE_SCRIPT_PULL,
        ROUTE_CARRIED,
        ROUTE_NOT_PULL,
    }
)

CRED_READ_KEY = "registry read key"
CRED_RUN_TOKEN = "the run's own token"
CRED_RUN_TOKEN_PUSH = "the run's own token (push)"
CRED_ANON = "none (anonymous pull)"
CRED_NONE_PUSH = "none on the host (the control plane pushes)"
CRED_OWNER = "the owner's own sign-in"
CRED_NOT_IN_FILE = "not stated in the file"
CRED_NONE_NO_PULL = "none (no pull)"
CREDENTIALS: frozenset[str] = frozenset(
    {
        CRED_READ_KEY,
        CRED_RUN_TOKEN,
        CRED_RUN_TOKEN_PUSH,
        CRED_ANON,
        CRED_NONE_PUSH,
        CRED_OWNER,
        CRED_NOT_IN_FILE,
        CRED_NONE_NO_PULL,
    }
)


@dataclass(frozen=True)
class Row:
    repo: str
    path: str
    name: str
    route: str
    credential: str
    consumer: str


ROWS: tuple[Row, ...] = (
    # ghost-platform: the build workflows push their image and pin its digest.
    Row(
        REPO_GHOST,
        ".github/workflows/demo-edge-image.yml",
        "demo-edge",
        ROUTE_CI_BUILD,
        CRED_RUN_TOKEN_PUSH,
        "build, push and attest; its registry-pull job pulls the pinned digest",
    ),
    Row(
        REPO_GHOST,
        ".github/workflows/drain-sidecar-image.yml",
        "drain-sidecar",
        ROUTE_CI_BUILD,
        CRED_RUN_TOKEN_PUSH,
        "build, push and attest",
    ),
    Row(
        REPO_GHOST,
        ".github/workflows/image-attestation-tokenless.yml",
        "portal-apps",
        ROUTE_CI_PULL,
        CRED_ANON,
        "attestation step resolves the pinned digest (no credential sent today)",
    ),
    Row(
        REPO_GHOST,
        ".github/workflows/mail-collector-image.yml",
        "mail-collector",
        ROUTE_CI_BUILD,
        CRED_RUN_TOKEN_PUSH,
        "build, push and attest",
    ),
    Row(
        REPO_GHOST,
        ".github/workflows/portal-apps-image.yml",
        "portal-apps",
        ROUTE_CI_BUILD,
        CRED_RUN_TOKEN_PUSH,
        "build, push and attest",
    ),
    Row(
        REPO_GHOST,
        ".github/workflows/recovery-image.yml",
        "db-recovery",
        ROUTE_CI_BUILD,
        CRED_RUN_TOKEN_PUSH,
        "build, verify, push and attest",
    ),
    Row(
        REPO_GHOST,
        ".github/workflows/portal-apps-journey.yml",
        "portal-apps",
        ROUTE_NOT_PULL,
        CRED_NONE_NO_PULL,
        "journey workflow: input description text",
    ),
    Row(
        REPO_GHOST,
        "control/provision/restore-drill.env.example",
        "db-recovery",
        ROUTE_HOST_PULL,
        CRED_READ_KEY,
        "restore drill unit (example environment)",
    ),
    Row(
        REPO_GHOST,
        "control/provision/restore-drill.env.example",
        "drain-sidecar",
        ROUTE_HOST_PULL,
        CRED_NOT_IN_FILE,
        "restore drill unit (example environment)",
    ),
    Row(
        REPO_GHOST,
        "infra/provisioning/scripts/prove-restore-drill.sh",
        "db-recovery",
        ROUTE_SCRIPT_PULL,
        CRED_NOT_IN_FILE,
        "restore drill proof",
    ),
    Row(
        REPO_GHOST,
        "infra/provisioning/scripts/prove-restore-drill.sh",
        "drain-sidecar",
        ROUTE_SCRIPT_PULL,
        CRED_NOT_IN_FILE,
        "restore drill proof",
    ),
    Row(
        REPO_GHOST,
        "services/broker/src/controlPlaneSidecarPush.ts",
        "drain-sidecar",
        ROUTE_HOST_PUSH,
        CRED_NONE_PUSH,
        "broker pushes the sidecar image to the demo host",
    ),
    # shared-infra: the hosts pull the images their roles and stacks run.
    Row(
        REPO_SHARED,
        "ansible/owner_vars/ops1.yml",
        "portal-apps",
        ROUTE_HOST_PULL,
        CRED_READ_KEY,
        "control-plane host: pinned application image",
    ),
    Row(
        REPO_SHARED,
        "ansible/roles/mail_collector/defaults/main.yml",
        "mail-collector",
        ROUTE_HOST_PULL,
        CRED_READ_KEY,
        "mail-collector unit: default pin (a placeholder, refused at run)",
    ),
    Row(
        REPO_SHARED,
        "ansible/roles/mail_collector/meta/argument_specs.yml",
        "mail-collector",
        ROUTE_NOT_PULL,
        CRED_NONE_NO_PULL,
        "role argument spec: default and description",
    ),
    Row(
        REPO_SHARED,
        "ansible/roles/mail_collector/tasks/main.yml",
        "mail-collector",
        ROUTE_NOT_PULL,
        CRED_NONE_NO_PULL,
        "role check: failure message",
    ),
    Row(
        REPO_SHARED,
        "ansible/roles/mail_collector/vars/main.yml",
        "mail-collector",
        ROUTE_NOT_PULL,
        CRED_NONE_NO_PULL,
        "role vars: placeholder pin",
    ),
    Row(
        REPO_SHARED,
        "ansible/images/carried_images.json",
        "demo-edge",
        ROUTE_CARRIED,
        CRED_OWNER,
        "carry list for the demo host (the owner's carry step)",
    ),
    Row(
        REPO_SHARED,
        "ansible/tools/host_look.py",
        "portal-apps",
        ROUTE_SCRIPT_PULL,
        CRED_NOT_IN_FILE,
        "host look: reads the pinned image on a host",
    ),
    Row(
        REPO_SHARED,
        ".github/workflows/ci-config-validate.yml",
        "portal-apps",
        ROUTE_NOT_PULL,
        CRED_NONE_NO_PULL,
        "CI config validation, with a zero digest as input",
    ),
    Row(
        REPO_SHARED,
        "hetzner/provision/branchleft_deploy.py",
        "portal-apps",
        ROUTE_NOT_PULL,
        CRED_NONE_NO_PULL,
        "deploy verifier: maps the image to its attested workflow",
    ),
    # github-workflows: the image scan report pulls the images it counts.
    Row(
        REPO_WORKFLOWS,
        ".github/actions/image-scan/report-images.txt",
        "portal-apps",
        ROUTE_CI_PULL,
        CRED_ANON,
        "image scan report job (report only)",
    ),
)

# Each of these is read at most this many bytes; larger files are not counted.
MAX_BYTES = 2_000_000
COUNTED_SUFFIXES: frozenset[str] = frozenset(
    {".yml", ".yaml", ".json", ".j2", ".sh", ".py", ".ts", ".service", ".txt"}
)
TEST_DIR_NAMES: frozenset[str] = frozenset(
    {"test", "tests", "__tests__", "molecule", "test-support"}
)
EXCLUDED_FILE_NAMES: frozenset[str] = frozenset({".image-scan-exemptions.json"})
SKIP_DIR_NAMES: frozenset[str] = frozenset({".git", "node_modules"})
COMMENT_STARTS: tuple[str, ...] = ("#", "//", "/*", "*", "<!--", "--")
PULL_RE = re.compile(
    r"ghcr\.io/branchleft/("
    + "|".join(re.escape(name) for name in DERIVED_NAMES)
    + r")(?![A-Za-z0-9_.-])"
)


def is_counted(rel: str) -> bool:
    """Whether a repository-relative path is a file the scanner reads."""
    parts = rel.split("/")
    name = parts[-1]
    if name in EXCLUDED_FILE_NAMES:
        return False
    if any(part in TEST_DIR_NAMES for part in parts[:-1]):
        return False
    if name.startswith(("test_", "test-")) or ".test." in name or ".spec." in name:
        return False
    if name.endswith(".example"):
        return True
    return Path(name).suffix in COUNTED_SUFFIXES


def is_comment(line: str) -> bool:
    return line.lstrip().startswith(COMMENT_STARTS)


@dataclass(frozen=True)
class Site:
    repo: str
    path: str
    line: int
    name: str


def scan_tree(root: Path, repo: str) -> list[Site]:
    """Every use of a derived image in the counted files under root."""
    sites: list[Site] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIR_NAMES)
        for filename in sorted(filenames):
            full = Path(dirpath) / filename
            rel = full.relative_to(root).as_posix()
            if full.is_symlink() or not is_counted(rel):
                continue
            if full.stat().st_size > MAX_BYTES:
                continue
            text = full.read_text(encoding="utf-8", errors="replace")
            for number, line in enumerate(text.splitlines(), start=1):
                if is_comment(line):
                    continue
                for match in PULL_RE.finditer(line):
                    sites.append(Site(repo, rel, number, match.group(1)))
    return sites


@dataclass(frozen=True)
class Report:
    scanned: tuple[str, ...]
    not_scanned: tuple[str, ...]
    sites: tuple[Site, ...]
    unnamed: tuple[Site, ...]
    stale: tuple[Row, ...]

    @property
    def ok(self) -> bool:
        return not self.unnamed and not self.stale

    def lines(self) -> list[str]:
        out = [f"scanned: {', '.join(self.scanned)}; {len(self.sites)} use(s) found"]
        for repo in self.not_scanned:
            out.append(f"not scanned: {repo} (no tree given)")
        for site in self.unnamed:
            out.append(
                f"UNNAMED {site.repo}:{site.path}:{site.line} uses {site.name}: "
                "add a row to ROWS in image_pull_table.py"
            )
        for row in self.stale:
            out.append(
                f"STALE {row.repo}:{row.path} names {row.name} but no such use "
                "is on the tree: remove the row"
            )
        out.append("ok" if self.ok else "FAILED")
        return out


def check(trees: Mapping[str, Path], rows: Sequence[Row] = ROWS) -> Report:
    """Scan the given repository trees and compare the uses with the rows."""
    sites: list[Site] = []
    for repo, root in trees.items():
        sites.extend(scan_tree(root, repo))
    scanned = tuple(repo for repo in ALL_REPOS if repo in trees)
    not_scanned = tuple(repo for repo in ALL_REPOS if repo not in trees)
    named = {(r.repo, r.path, r.name) for r in rows}
    used = {(s.repo, s.path, s.name) for s in sites}
    unnamed = tuple(s for s in sites if (s.repo, s.path, s.name) not in named)
    stale = tuple(
        r for r in rows if r.repo in scanned and (r.repo, r.path, r.name) not in used
    )
    return Report(scanned, not_scanned, tuple(sites), unnamed, stale)


def default_ghost_root() -> Path:
    """The ghost-platform tree this file sits in: infra/provisioning/scripts/."""
    return Path(__file__).resolve().parents[3]


def tree_for(arg: Path | None, env_name: str) -> Path | None:
    if arg is not None:
        return arg
    raw = os.environ.get(env_name, "")
    return Path(raw) if raw else None


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--ghost-platform", type=Path, default=default_ghost_root())
    parser.add_argument("--shared-infra", type=Path, default=None)
    parser.add_argument("--github-workflows", type=Path, default=None)
    args = parser.parse_args(argv)
    trees: dict[str, Path] = {REPO_GHOST: args.ghost_platform}
    shared = tree_for(args.shared_infra, "SHARED_INFRA_TREE")
    if shared is not None:
        trees[REPO_SHARED] = shared
    workflows = tree_for(args.github_workflows, "GITHUB_WORKFLOWS_TREE")
    if workflows is not None:
        trees[REPO_WORKFLOWS] = workflows
    report = check(trees)
    for line in report.lines():
        print(line)
    return 0 if report.ok else 1


if __name__ == "__main__":
    raise SystemExit(main())

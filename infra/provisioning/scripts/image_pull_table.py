"""Table of uses of the five derived images, and the scanner that checks it.

Each row says where a file uses one of the five derived images, by which
route, and with what kind of credential. A row can also be declared: it names
a file that builds the image name from a variable. The rules, the files not
counted and the known limits are in image_pull_table.md beside this file.

check() returns a Report. test_image_pull_table.py fails on a use with no row,
and on a row that no longer matches the tree.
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
SHARED_TREE_ENV = "SHARED_INFRA_TREE"
WORKFLOWS_TREE_ENV = "GITHUB_WORKFLOWS_TREE"

ROUTE_HOST_PUSH = "pushed to a host by the control plane"
ROUTE_CI_PULL = "pulled by a CI job"
ROUTE_CI_READ = "read by a CI job (registry digest lookup or attestation check)"
ROUTE_CI_BUILD = "built and pushed by its own CI job"
ROUTE_SCRIPT_RUN = "run by a script (docker run)"
ROUTE_PASSED_ON = "passed on as an image name, not run by this file"
ROUTE_NOT_PULL = "named, not pulled (check, placeholder, example, pin or record)"
ROUTES: frozenset[str] = frozenset(
    {
        ROUTE_HOST_PUSH,
        ROUTE_CI_PULL,
        ROUTE_CI_READ,
        ROUTE_CI_BUILD,
        ROUTE_SCRIPT_RUN,
        ROUTE_PASSED_ON,
        ROUTE_NOT_PULL,
    }
)

CRED_RUN_TOKEN = "the run's own token"
CRED_RUN_TOKEN_PUSH = "the run's own token (push)"
CRED_ANON = "none (anonymous token request)"
CRED_NONE_PUSH = "none on the host (the control plane pushes)"
CRED_NOT_IN_FILE = "not stated in the file"
CRED_NONE_NO_PULL = "none (no pull)"
CREDENTIALS: frozenset[str] = frozenset(
    {
        CRED_RUN_TOKEN,
        CRED_RUN_TOKEN_PUSH,
        CRED_ANON,
        CRED_NONE_PUSH,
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
    declared: bool = False
    how: str = ""


ROWS: tuple[Row, ...] = (
    # ghost-platform: build workflows push the image and pin its digest.
    Row(
        REPO_GHOST,
        ".github/workflows/demo-edge-image.yml",
        "demo-edge",
        ROUTE_CI_BUILD,
        CRED_RUN_TOKEN,
        "build, push and attest; the registry-pull job logs in with the run's "
        "token and pulls the pinned digest",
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
        ROUTE_CI_READ,
        CRED_ANON,
        "digest lookup before the attestation check",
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
        "build and run its tests locally, push and attest",
    ),
    Row(
        REPO_GHOST,
        ".github/workflows/recovery-image.yml",
        "db-recovery",
        ROUTE_CI_BUILD,
        CRED_RUN_TOKEN_PUSH,
        "build and verify, push and attest",
    ),
    Row(
        REPO_GHOST,
        ".github/workflows/portal-apps-journey.yml",
        "portal-apps",
        ROUTE_CI_PULL,
        CRED_RUN_TOKEN,
        "attestation check, then login with the run's token, docker pull and "
        "docker run; the digest lookups before it are anonymous",
        declared=True,
        how="a path is set to branchleft/portal-apps, and the name is built "
        'as "ghcr.io/$path"',
    ),
    Row(
        REPO_GHOST,
        ".github/workflows/release-record.yml",
        "portal-apps",
        ROUTE_CI_READ,
        CRED_RUN_TOKEN,
        "attestation check by digest, with the run's token in GH_TOKEN",
        declared=True,
        how="a loop reads each name from an input list; a case arm maps it to "
        'its workflow; the reference is "ghcr.io/branchleft/$name"',
    ),
    Row(
        REPO_GHOST,
        ".github/workflows/release-record.yml",
        "demo-edge",
        ROUTE_CI_READ,
        CRED_RUN_TOKEN,
        "attestation check by digest, with the run's token in GH_TOKEN",
        declared=True,
        how="the same loop and case arm as the portal-apps row",
    ),
    Row(
        REPO_GHOST,
        "control/provision/restore-drill.env.example",
        "db-recovery",
        ROUTE_NOT_PULL,
        CRED_NONE_NO_PULL,
        "example environment for the restore drill",
    ),
    Row(
        REPO_GHOST,
        "control/provision/restore-drill.env.example",
        "drain-sidecar",
        ROUTE_NOT_PULL,
        CRED_NONE_NO_PULL,
        "example environment for the restore drill",
    ),
    Row(
        REPO_GHOST,
        "infra/provisioning/scripts/prove-restore-drill.sh",
        "db-recovery",
        ROUTE_SCRIPT_RUN,
        CRED_NOT_IN_FILE,
        "restore proof: runs the image and passes it to the drill",
    ),
    Row(
        REPO_GHOST,
        "infra/provisioning/scripts/prove-restore-drill.sh",
        "drain-sidecar",
        ROUTE_PASSED_ON,
        CRED_NONE_NO_PULL,
        "restore proof: passes the image to the drill",
    ),
    Row(
        REPO_GHOST,
        "services/broker/src/controlPlaneSidecarPush.ts",
        "drain-sidecar",
        ROUTE_HOST_PUSH,
        CRED_NONE_PUSH,
        "the image reference the control plane pushes to the demo host",
    ),
    # shared-infra: pins, checks and lists that name the images.
    Row(
        REPO_SHARED,
        "ansible/owner_vars/ops1.yml",
        "portal-apps",
        ROUTE_NOT_PULL,
        CRED_NONE_NO_PULL,
        "pinned digest for the control-plane stack; this file pulls nothing",
    ),
    Row(
        REPO_SHARED,
        "ansible/roles/mail_collector/defaults/main.yml",
        "mail-collector",
        ROUTE_NOT_PULL,
        CRED_NONE_NO_PULL,
        "role default: a zero-digest placeholder",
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
        "role vars: placeholder pin and its pattern",
    ),
    Row(
        REPO_SHARED,
        "ansible/images/carried_images.json",
        "demo-edge",
        ROUTE_NOT_PULL,
        CRED_NONE_NO_PULL,
        "carry list: names the image",
    ),
    Row(
        REPO_SHARED,
        "ansible/tools/host_look.py",
        "portal-apps",
        ROUTE_NOT_PULL,
        CRED_NONE_NO_PULL,
        "list of image repositories the host look recognises",
    ),
    Row(
        REPO_SHARED,
        ".github/workflows/ci-config-validate.yml",
        "portal-apps",
        ROUTE_NOT_PULL,
        CRED_NONE_NO_PULL,
        "sets a zero-digest name in a job's environment; the file reads it nowhere",
    ),
    Row(
        REPO_SHARED,
        "hetzner/provision/branchleft_deploy.py",
        "portal-apps",
        ROUTE_NOT_PULL,
        CRED_NONE_NO_PULL,
        "deploy verifier: maps the image to its attested workflow",
    ),
    # github-workflows: the image scan report counts the images it lists.
    Row(
        REPO_WORKFLOWS,
        ".github/actions/image-scan/report-images.txt",
        "portal-apps",
        ROUTE_NOT_PULL,
        CRED_NONE_NO_PULL,
        "list the image-scan report job counts; the job pulls it anonymously",
    ),
)

MAX_BYTES = 2_000_000
COUNTED_SUFFIXES: frozenset[str] = frozenset(
    {".yml", ".yaml", ".json", ".j2", ".sh", ".py", ".ts", ".service", ".txt"}
)
TEST_DIR_NAMES: frozenset[str] = frozenset(
    {"test", "tests", "__tests__", "molecule", "test-support"}
)
EXCLUDED_FILE_NAMES: frozenset[str] = frozenset({".image-scan-exemptions.json"})
SKIP_DIR_NAMES: frozenset[str] = frozenset({".git", "node_modules"})
COMMENT_STARTS: tuple[str, ...] = ("#", "//", "/*", "*")
PULL_RE = re.compile(
    r"ghcr\.io/branchleft/("
    + "|".join(re.escape(name) for name in DERIVED_NAMES)
    + r")(?![A-Za-z0-9_.-])",
    re.IGNORECASE,
)


def is_excluded(rel: str) -> bool:
    """Test code and listed exemption files are never counted."""
    parts = rel.split("/")
    name = parts[-1]
    if name in EXCLUDED_FILE_NAMES:
        return True
    if any(part in TEST_DIR_NAMES for part in parts[:-1]):
        return True
    return name.startswith(("test_", "test-")) or ".test." in name or ".spec." in name


def is_counted_name(name: str) -> bool:
    """Whether a file name is one of the counted kinds, by its name alone."""
    if name.endswith(".example"):
        return True
    if name == "Dockerfile" or name.startswith("Dockerfile."):
        return True
    if name == ".env" or name.startswith(".env."):
        return True
    return Path(name).suffix in COUNTED_SUFFIXES


def is_comment(line: str) -> bool:
    return line.lstrip().startswith(COMMENT_STARTS)


def holds_bare_name(path: Path, name: str) -> bool:
    """Whether a file exists and holds the bare image name as a whole word."""
    if not path.is_file():
        return False
    text = path.read_text(encoding="utf-8", errors="replace")
    word = re.compile(
        rf"(?<![A-Za-z0-9_-]){re.escape(name)}(?![A-Za-z0-9_-])", re.IGNORECASE
    )
    return word.search(text) is not None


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
            if full.is_symlink() or is_excluded(rel):
                continue
            by_name = is_counted_name(filename)
            if not by_name and Path(filename).suffix != "":
                continue
            if full.stat().st_size > MAX_BYTES:
                continue
            text = full.read_text(encoding="utf-8", errors="replace")
            if not by_name and not text.startswith("#!"):
                continue
            for number, line in enumerate(text.splitlines(), start=1):
                if is_comment(line):
                    continue
                for match in PULL_RE.finditer(line):
                    sites.append(Site(repo, rel, number, match.group(1).lower()))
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
                f"STALE {row.repo}:{row.path} names {row.name} but the file no "
                "longer holds it: remove or fix the row"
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
        r for r in rows if r.repo in trees and _is_stale(r, trees[r.repo], used)
    )
    return Report(scanned, not_scanned, tuple(sites), unnamed, stale)


def _is_stale(row: Row, root: Path, used: set[tuple[str, str, str]]) -> bool:
    if row.declared:
        return not holds_bare_name(root / row.path, row.name)
    return (row.repo, row.path, row.name) not in used


def default_ghost_root() -> Path:
    """The ghost-platform tree this file sits in: infra/provisioning/scripts/."""
    return Path(__file__).resolve().parents[3]


def trees_from_environment(
    environ: Mapping[str, str], ghost_root: Path
) -> dict[str, Path]:
    """ghost-platform always; the other two when their variable is set."""
    trees: dict[str, Path] = {REPO_GHOST: ghost_root}
    for repo, env_name in (
        (REPO_SHARED, SHARED_TREE_ENV),
        (REPO_WORKFLOWS, WORKFLOWS_TREE_ENV),
    ):
        raw = environ.get(env_name, "")
        if raw:
            trees[repo] = Path(raw)
    return trees


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Check the derived image pull table.")
    parser.add_argument("--ghost-platform", type=Path, default=default_ghost_root())
    parser.add_argument("--shared-infra", type=Path, default=None)
    parser.add_argument("--github-workflows", type=Path, default=None)
    args = parser.parse_args(argv)
    trees = trees_from_environment(os.environ, args.ghost_platform)
    if args.shared_infra is not None:
        trees[REPO_SHARED] = args.shared_infra
    if args.github_workflows is not None:
        trees[REPO_WORKFLOWS] = args.github_workflows
    report = check(trees)
    for line in report.lines():
        print(line)
    return 0 if report.ok else 1


if __name__ == "__main__":
    raise SystemExit(main())

"""Table of uses of the five derived images, and the scanner that checks it.

Each row says where a file uses one of the five derived images, and what pull
that use causes: its route (which host, job or person pulls or reads the image)
and the kind of credential that pull sends. A row can also be declared: it
names a file that builds the image name from a variable. Pulls the scanner
cannot see from any file are kept by hand in UNCHECKED_PULLS. The rules, the
files not counted and the known limits are in image_pull_table.md beside this
file.

check() returns a Report. test_image_pull_table.py fails on a use with no row,
on a row that no longer matches the tree, on a row that names no pull site or
no credential, and (with complete=True) on an image with no pull recorded.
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

ROUTE_CI_PULL = "pulled by CI"
ROUTE_CI_READ = "read by digest by CI (no layers pulled)"
ROUTE_HOST_PULL = "pulled by a host"
ROUTE_HOST_READ = "read by digest by a host (no layers pulled)"
ROUTE_CONTROL_PULL = "pulled by the control plane, then pushed to a host"
ROUTE_PERSON_PULL = "pulled by a person at a workstation"
ROUTE_NOT_PULL = "named only (nothing pulls because of this line)"
ROUTES: frozenset[str] = frozenset(
    {
        ROUTE_CI_PULL,
        ROUTE_CI_READ,
        ROUTE_HOST_PULL,
        ROUTE_HOST_READ,
        ROUTE_CONTROL_PULL,
        ROUTE_PERSON_PULL,
        ROUTE_NOT_PULL,
    }
)
PULL_ROUTES: frozenset[str] = frozenset(
    {ROUTE_CI_PULL, ROUTE_HOST_PULL, ROUTE_CONTROL_PULL, ROUTE_PERSON_PULL}
)

CRED_RUN_TOKEN = "the run's own token"
CRED_REGISTRY_KEY = "the registry read key on the host"
CRED_PERSON = "a person's own registry sign-in"
CRED_ANON = "none (anonymous)"
CRED_NOT_ESTABLISHED = "not established"
CRED_NOT_APPLICABLE = "not applicable (named only)"
CREDENTIALS: frozenset[str] = frozenset(
    {
        CRED_RUN_TOKEN,
        CRED_REGISTRY_KEY,
        CRED_PERSON,
        CRED_ANON,
        CRED_NOT_ESTABLISHED,
        CRED_NOT_APPLICABLE,
    }
)


@dataclass(frozen=True)
class PullSite:
    """The repository and file where the pull or read command itself runs."""

    repo: str
    path: str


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
    step: str = ""
    pull_site: PullSite | None = None


@dataclass(frozen=True)
class UncheckedPull:
    """A pull no file in a scanned tree names: kept by hand, not tied to a file."""

    image: str
    who: str
    route: str
    credential: str
    note: str


_ACTION_PULL = PullSite(REPO_WORKFLOWS, ".github/actions/image-scan/action.yml")
_RESOLVE_READ = PullSite(REPO_GHOST, "scripts/resolve-published-image.sh")
_RELEASE_FETCH = PullSite(
    REPO_GHOST, "services/release-record/attestation/offline_bundle.py"
)
_RESTORE_PULL = PullSite(REPO_GHOST, "infra/provisioning/scripts/restore_drill.py")
_BROKER_PULL = PullSite(REPO_GHOST, "services/broker/src/controlPlaneImagePush.ts")
_CONTROL_DB_PULL = PullSite(
    REPO_SHARED, "ansible/roles/control_plane_db/tasks/_image.yml"
)
_VERIFY_READ = PullSite(REPO_GHOST, "scripts/verify-image-attestation.sh")

ROWS: tuple[Row, ...] = (
    # ghost-platform: each build workflow pushes its image, then its scan job
    # pulls it with the run's token through the shared scan action.
    Row(
        REPO_GHOST,
        ".github/workflows/demo-edge-image.yml",
        "demo-edge",
        ROUTE_CI_PULL,
        CRED_RUN_TOKEN,
        "pushes, then its registry-pull job logs in with the run's token and pulls "
        "the pushed digest; the scan job pulls it too",
        pull_site=PullSite(REPO_GHOST, ".github/workflows/demo-edge-image.yml"),
    ),
    Row(
        REPO_GHOST,
        ".github/workflows/drain-sidecar-image.yml",
        "drain-sidecar",
        ROUTE_CI_PULL,
        CRED_RUN_TOKEN,
        "pushes, then the scan job pulls the pushed digest with the run's token",
        pull_site=_ACTION_PULL,
    ),
    Row(
        REPO_GHOST,
        ".github/workflows/image-attestation-tokenless.yml",
        "portal-apps",
        ROUTE_CI_READ,
        CRED_RUN_TOKEN,
        "digest lookup from the newest publish run, before the attestation check; "
        "the token request carries the run's token (GH_TOKEN) as basic auth; this "
        "job has no packages: read, so a private image's read is granted by the pull-table change that introduced it",
        pull_site=_RESOLVE_READ,
    ),
    Row(
        REPO_GHOST,
        ".github/workflows/mail-collector-image.yml",
        "mail-collector",
        ROUTE_CI_PULL,
        CRED_RUN_TOKEN,
        "pushes, then the scan job pulls the pushed digest with the run's token",
        pull_site=_ACTION_PULL,
    ),
    Row(
        REPO_GHOST,
        ".github/workflows/portal-apps-image.yml",
        "portal-apps",
        ROUTE_CI_PULL,
        CRED_RUN_TOKEN,
        "builds and tests locally, pushes, then the scan job pulls the pushed "
        "digest with the run's token",
        pull_site=_ACTION_PULL,
    ),
    Row(
        REPO_GHOST,
        ".github/workflows/recovery-image.yml",
        "db-recovery",
        ROUTE_CI_PULL,
        CRED_RUN_TOKEN,
        "builds and verifies, pushes, then the scan job pulls the pushed digest "
        "with the run's token",
        pull_site=_ACTION_PULL,
    ),
    Row(
        REPO_GHOST,
        ".github/workflows/portal-apps-journey.yml",
        "portal-apps",
        ROUTE_CI_PULL,
        CRED_RUN_TOKEN,
        "login with the run's token (the login is about line 145, before any read), "
        "then docker pull of the verified digest",
        declared=True,
        how="a path is set to branchleft/portal-apps, and the name is built "
        'as "ghcr.io/$path"',
        step="login, then docker pull",
        pull_site=PullSite(REPO_GHOST, ".github/workflows/portal-apps-journey.yml"),
    ),
    Row(
        REPO_GHOST,
        ".github/workflows/portal-apps-journey.yml",
        "portal-apps",
        ROUTE_CI_READ,
        CRED_RUN_TOKEN,
        "reads with the run's token: the token request (curl, about line 179) and "
        "manifest read, resolve-published-image.sh (token request about line 40, "
        "when GH_TOKEN is set, about line 186), and verify-image-attestation.sh "
        "--bundle-from-oci (about lines 231 and 241); the login is about line 145",
        declared=True,
        how="a path is set to branchleft/portal-apps, and the name is built "
        'as "ghcr.io/$path"',
        step="reads after the login with the run's token",
        pull_site=PullSite(REPO_GHOST, ".github/workflows/portal-apps-journey.yml"),
    ),
    Row(
        REPO_GHOST,
        ".github/workflows/portal-apps-journey.yml",
        "portal-apps",
        ROUTE_NOT_PULL,
        CRED_NOT_APPLICABLE,
        "text of a workflow_dispatch input description; no step reads it",
    ),
    Row(
        REPO_GHOST,
        ".github/workflows/release-record.yml",
        "portal-apps",
        ROUTE_CI_READ,
        CRED_RUN_TOKEN,
        "attestation objects read by digest after a login with the run's token",
        declared=True,
        how="a loop reads each name from an input list; a case arm maps it to "
        'its workflow; the reference is "ghcr.io/branchleft/$name"',
        step="fetch and verify after the login",
        pull_site=_RELEASE_FETCH,
    ),
    Row(
        REPO_GHOST,
        ".github/workflows/release-record.yml",
        "demo-edge",
        ROUTE_CI_READ,
        CRED_RUN_TOKEN,
        "attestation objects read by digest after a login with the run's token",
        declared=True,
        how="the same loop and case arm as the portal-apps row",
        step="fetch and verify after the login",
        pull_site=_RELEASE_FETCH,
    ),
    Row(
        REPO_GHOST,
        ".github/workflows/release-record.yml",
        "portal-apps",
        ROUTE_CI_READ,
        CRED_RUN_TOKEN,
        "the attestation check on each name=digest pair runs after the login, "
        "with the attestation script, which reads the image with the run's token "
        "from the docker login config (about line 157); the login is about line 136",
        declared=True,
        how="a loop reads each name from an input list; a case arm maps it to "
        'its workflow; the reference is "ghcr.io/branchleft/$name@$digest"',
        step="attestation check after the login",
        pull_site=_VERIFY_READ,
    ),
    Row(
        REPO_GHOST,
        ".github/workflows/release-record.yml",
        "demo-edge",
        ROUTE_CI_READ,
        CRED_RUN_TOKEN,
        "the attestation check on each name=digest pair runs after the login, "
        "with the attestation script, which reads the image with the run's token "
        "from the docker login config (about line 267); the login is about line 246",
        declared=True,
        how="the same loop and case arm as the portal-apps attestation row",
        step="attestation check after the login",
        pull_site=_VERIFY_READ,
    ),
    Row(
        REPO_GHOST,
        "control/provision/restore-drill.env.example",
        "db-recovery",
        ROUTE_HOST_PULL,
        CRED_REGISTRY_KEY,
        "the restore drill pulls the image its environment file names, with the "
        "registry key's directory set by its unit drop-in; the digests here are "
        "placeholders",
        pull_site=_RESTORE_PULL,
    ),
    Row(
        REPO_GHOST,
        "control/provision/restore-drill.env.example",
        "drain-sidecar",
        ROUTE_HOST_PULL,
        CRED_REGISTRY_KEY,
        "the restore drill pulls the image its environment file names, with the "
        "registry key's directory set by its unit drop-in; the digest here is a "
        "placeholder",
        pull_site=_RESTORE_PULL,
    ),
    Row(
        REPO_GHOST,
        "infra/provisioning/scripts/prove-restore-drill.sh",
        "db-recovery",
        ROUTE_PERSON_PULL,
        CRED_NOT_ESTABLISHED,
        "the local proof runs the drill, which pulls this digest; the script does "
        "not set the credential and the caller is not in the trees",
        pull_site=_RESTORE_PULL,
    ),
    Row(
        REPO_GHOST,
        "infra/provisioning/scripts/prove-restore-drill.sh",
        "drain-sidecar",
        ROUTE_PERSON_PULL,
        CRED_NOT_ESTABLISHED,
        "the local proof passes this digest to the drill, which pulls it; the "
        "credential is not set in the script",
        pull_site=_RESTORE_PULL,
    ),
    Row(
        REPO_GHOST,
        "services/broker/src/controlPlaneSidecarPush.ts",
        "drain-sidecar",
        ROUTE_CONTROL_PULL,
        CRED_NOT_ESTABLISHED,
        "the control plane pulls this digest before it pushes it to the demo host; "
        "the pull runs with the process environment, which is not in the trees",
        pull_site=_BROKER_PULL,
    ),
    Row(
        REPO_GHOST,
        "services/broker/src/controlPlaneDemoEdgePush.ts",
        "demo-edge",
        ROUTE_CONTROL_PULL,
        CRED_NOT_ESTABLISHED,
        "the control plane pulls this digest before it pushes it to the demo host; "
        "the pull runs with the process environment, which is not in the trees",
        pull_site=_BROKER_PULL,
    ),
    # shared-infra: pins, checks and lists that name the images.
    Row(
        REPO_SHARED,
        "ansible/owner_vars/ops1.yml",
        "portal-apps",
        ROUTE_HOST_PULL,
        CRED_REGISTRY_KEY,
        "the pinned digest the control-plane database role pulls on its host with the "
        "host's registry configuration. The running stack's compose unit also pulls a "
        "pin with the registry key: shared-infra hetzner/provision/branchleft-compose@.service "
        "sets DOCKER_CONFIG (line 52) and its ExecStartPre pull (line 57) runs with it. "
        "The unit reads its pin from the image env file (line 43); whether that file "
        "holds this pin is not verified here. Both sites are named here because the "
        "row key allows one pull site",
        pull_site=_CONTROL_DB_PULL,
    ),
    Row(
        REPO_SHARED,
        "ansible/roles/mail_collector/defaults/main.yml",
        "mail-collector",
        ROUTE_NOT_PULL,
        CRED_NOT_APPLICABLE,
        "role default: a zero-digest placeholder the role refuses; the pulled pin is the owner's",
    ),
    Row(
        REPO_SHARED,
        "ansible/roles/mail_collector/meta/argument_specs.yml",
        "mail-collector",
        ROUTE_NOT_PULL,
        CRED_NOT_APPLICABLE,
        "role argument spec: default and description of the placeholder",
    ),
    Row(
        REPO_SHARED,
        "ansible/roles/mail_collector/tasks/main.yml",
        "mail-collector",
        ROUTE_NOT_PULL,
        CRED_NOT_APPLICABLE,
        "role check: failure message",
    ),
    Row(
        REPO_SHARED,
        "ansible/roles/mail_collector/vars/main.yml",
        "mail-collector",
        ROUTE_NOT_PULL,
        CRED_NOT_APPLICABLE,
        "role vars: placeholder pin and its pattern",
    ),
    Row(
        REPO_SHARED,
        "ansible/roles/mail_collector/files/mail-collector.service",
        "mail-collector",
        ROUTE_HOST_PULL,
        CRED_REGISTRY_KEY,
        "the unit's docker run pulls the image unit.env names (set from the role's "
        "pin) with DOCKER_CONFIG at the registry key's directory",
        declared=True,
        how="the run line takes ${MAIL_COLLECTOR_IMAGE} from unit.env; the bare "
        "name appears as the container name and in the stop line",
        step="docker run line",
        pull_site=PullSite(
            REPO_SHARED, "ansible/roles/mail_collector/files/mail-collector.service"
        ),
    ),
    Row(
        REPO_SHARED,
        "ansible/images/carried_images.json",
        "demo-edge",
        ROUTE_CONTROL_PULL,
        CRED_REGISTRY_KEY,
        "the control host's listed-image timer pulls each listed image, with the registry key's "
        "directory in its unit; the timer is off until the owner sets its command",
        pull_site=_BROKER_PULL,
    ),
    Row(
        REPO_SHARED,
        "ansible/tools/host_look.py",
        "portal-apps",
        ROUTE_NOT_PULL,
        CRED_NOT_APPLICABLE,
        "list of image repositories the host look recognises",
    ),
    Row(
        REPO_SHARED,
        ".github/workflows/ci-config-validate.yml",
        "portal-apps",
        ROUTE_NOT_PULL,
        CRED_NOT_APPLICABLE,
        "sets a zero-digest name in a job's environment; compose config reads it "
        "without pulling",
    ),
    Row(
        REPO_SHARED,
        "hetzner/provision/branchleft_deploy.py",
        "portal-apps",
        ROUTE_HOST_READ,
        CRED_REGISTRY_KEY,
        "the host's verifier reads the attestation for the digest with the verifier's "
        "environment, whose DOCKER_CONFIG is the registry key's directory",
        pull_site=_VERIFY_READ,
    ),
    # github-workflows: the image-scan report pulls each image it lists.
    Row(
        REPO_WORKFLOWS,
        ".github/actions/image-scan/report-images.txt",
        "portal-apps",
        ROUTE_CI_PULL,
        CRED_ANON,
        "the report job lists this image and its scan pulls it with no credential",
        pull_site=_ACTION_PULL,
    ),
)

UNCHECKED_PULLS: tuple[UncheckedPull, ...] = (
    UncheckedPull(
        "demo-edge",
        "a reader at a workstation, who pulls the package by digest",
        ROUTE_PERSON_PULL,
        CRED_PERSON,
        "written in services/demo-edge/README.md, which the scanner does not read; "
        "kept by hand",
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


def table_problems(
    rows: Sequence[Row], unchecked: Sequence[UncheckedPull], complete: bool
) -> tuple[str, ...]:
    """Rules about the rows themselves, whatever the trees hold."""
    problems: list[str] = []
    declared_keys = [(r.repo, r.path, r.name, r.step) for r in rows if r.declared]
    for key in sorted(set(declared_keys)):
        if declared_keys.count(key) > 1:
            problems.append(
                f"{key[0]}:{key[1]} ({key[2]}): two declared rows share the step "
                f"'{key[3]}'; give each its own step"
            )
    for row in rows:
        where = f"{row.repo}:{row.path} ({row.name})"
        if row.declared and not row.step:
            problems.append(f"{where}: a declared row needs a step")
        if row.route == ROUTE_NOT_PULL:
            if row.credential != CRED_NOT_APPLICABLE:
                problems.append(
                    f"{where}: named only, so its credential must be 'not applicable'"
                )
            if row.pull_site is not None:
                problems.append(f"{where}: named only, so it names no pull site")
            continue
        if row.pull_site is None:
            problems.append(f"{where}: route '{row.route}' needs a pull_site")
        if row.credential == CRED_NOT_APPLICABLE:
            problems.append(
                f"{where}: route '{row.route}' needs the credential its pull sends"
            )
    for pull in unchecked:
        where = f"unchecked pull of {pull.image}"
        if pull.image not in DERIVED_NAMES:
            problems.append(f"{where}: not one of the five derived images")
        if pull.route not in PULL_ROUTES:
            problems.append(f"{where}: route must be a pull route")
        if pull.credential not in CREDENTIALS or pull.credential == CRED_NOT_APPLICABLE:
            problems.append(
                f"{where}: credential must name the credential its pull sends"
            )
    if complete:
        covered = {r.name for r in rows if r.route in PULL_ROUTES}
        covered |= {p.image for p in unchecked if p.route in PULL_ROUTES}
        for name in DERIVED_NAMES:
            if name not in covered:
                problems.append(
                    f"{name}: no row or unchecked entry records a pull of it"
                )
    return tuple(problems)


@dataclass(frozen=True)
class Report:
    scanned: tuple[str, ...]
    not_scanned: tuple[str, ...]
    sites: tuple[Site, ...]
    unnamed: tuple[Site, ...]
    stale: tuple[Row, ...]
    missing_sites: tuple[Row, ...]
    table_errors: tuple[str, ...]
    unchecked_count: int

    @property
    def ok(self) -> bool:
        return not (
            self.unnamed or self.stale or self.missing_sites or self.table_errors
        )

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
        for row in self.missing_sites:
            pull = row.pull_site
            where = f"{pull.repo}:{pull.path}" if pull is not None else "none"
            out.append(
                f"MISSING PULL SITE {where} for {row.repo}:{row.path} ({row.name})"
            )
        for problem in self.table_errors:
            out.append(f"TABLE {problem}")
        out.append(f"unchecked pulls kept by hand: {self.unchecked_count}")
        out.append("ok" if self.ok else "FAILED")
        return out


def check(
    trees: Mapping[str, Path],
    rows: Sequence[Row] = ROWS,
    unchecked: Sequence[UncheckedPull] = UNCHECKED_PULLS,
    complete: bool = False,
) -> Report:
    """Scan the given repository trees and compare the uses with the rows.

    A use is answered only by a literal row; a declared row names a file that
    builds the name from a variable, and does not answer a literal use. With
    complete=True every derived image must have a recorded pull.
    """
    sites: list[Site] = []
    for repo, root in trees.items():
        sites.extend(scan_tree(root, repo))
    scanned = tuple(repo for repo in ALL_REPOS if repo in trees)
    not_scanned = tuple(repo for repo in ALL_REPOS if repo not in trees)
    literal = {(r.repo, r.path, r.name) for r in rows if not r.declared}
    used = {(s.repo, s.path, s.name) for s in sites}
    unnamed = tuple(s for s in sites if (s.repo, s.path, s.name) not in literal)
    stale = tuple(
        r for r in rows if r.repo in trees and _is_stale(r, trees[r.repo], used)
    )
    missing = tuple(
        r
        for r in rows
        if r.pull_site is not None
        and r.pull_site.repo in trees
        and not (trees[r.pull_site.repo] / r.pull_site.path).is_file()
    )
    return Report(
        scanned,
        not_scanned,
        tuple(sites),
        unnamed,
        stale,
        missing,
        table_problems(rows, unchecked, complete),
        len(unchecked),
    )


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
    report = check(trees, complete=True)
    for line in report.lines():
        print(line)
    return 0 if report.ok else 1


if __name__ == "__main__":
    raise SystemExit(main())

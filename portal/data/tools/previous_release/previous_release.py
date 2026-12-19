"""Proves a portal database migration does not break the portal release that is live.

The check (standards clause DB-7, "CI proves the previous release still works"):

1. Finds the previous release: the portal image that is live today. The live
   image is named by its digest (the control plane's pin). The image is pushed
   tagged with the git commit it was built from, so the previous release is the
   commit whose tag sits on that digest in the registry.
2. Takes that commit's portal/data tree and gives it the schema of the pull
   request's head: the head's migrations folder replaces the old one. The
   previous tree's own fixture then applies the head's migrations to a fresh
   database, and the previous tree's database tests run against that schema.
3. Fails, naming each test, when a previous-release test fails. A red means the
   migration breaks the release that is live.

Only the standard library is used. The database is supplied by the caller
through PORTAL_TEST_DATABASE_URL, as the repository's own tests already expect.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.request
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

DIGEST_PATTERN = re.compile(r"\A[a-z0-9][^\s@]*@sha256:[0-9a-f]{64}\Z")
DIGEST_NAME_PATTERN = re.compile(r"\Asha256:[0-9a-f]{64}\Z")
COMMIT_TAG_PATTERN = re.compile(r"\A[0-9a-f]{40}\Z")

# Exit codes: 0 green, 1 a previous-release test is red, 2 the check could not run.
EXIT_GREEN = 0
EXIT_RED = 1
EXIT_ERROR = 2


class CheckError(Exception):
    """The check could not reach a verdict. Not a red: nothing was proven either way."""


def digest_of(pinned_reference: str) -> str:
    """The `sha256:...` part of a digest-qualified image reference."""
    if DIGEST_PATTERN.match(pinned_reference) is None:
        raise CheckError("the pinned image is not NAME@sha256:<64 hex> (got a reference of another shape)")
    return pinned_reference.split("@", 1)[1]


def resolve_previous_sha(pinned_digest: str, versions: Sequence[Mapping[str, Any]]) -> str:
    """The one commit the live digest was built from.

    `versions` is the registry's list of package versions as the GitHub API
    returns it: each has `name` (the digest) and `metadata.container.tags`. The
    rule: exactly one tag on the digest must be a full git commit SHA. No such
    tag, or more than one, is refused rather than guessed.
    """
    if DIGEST_NAME_PATTERN.match(pinned_digest) is None:
        raise CheckError("the pinned digest is not sha256:<64 lower-case hex>")
    matches = [v for v in versions if v.get("name") == pinned_digest]
    if len(matches) != 1:
        raise CheckError(f"the registry lists {len(matches)} versions for the pinned digest, expected 1")
    container = (matches[0].get("metadata") or {}).get("container") or {}
    tags = [tag for tag in container.get("tags") or [] if isinstance(tag, str)]
    shas = [tag for tag in tags if COMMIT_TAG_PATTERN.match(tag) is not None]
    if len(shas) != 1:
        raise CheckError(
            f"the pinned digest carries {len(shas)} commit-SHA tags, expected 1; "
            "the previous release cannot be named honestly"
        )
    return shas[0]


OWNER_VARS_URL = "https://raw.githubusercontent.com/branchLeft/shared-infra/main/ansible/owner_vars/ops1.yml"
LIVE_PIN_LINE = re.compile(r"^control_plane_app_image:[ \t]*['\"]?([^'\"\s#]+)['\"]?[ \t]*(?:#.*)?$", re.MULTILINE)


def live_pin_from_owner_vars(text: str) -> str:
    """The live image reference from the owner's vars file: exactly one `control_plane_app_image:` line."""
    found = LIVE_PIN_LINE.findall(text)
    if len(found) != 1:
        raise CheckError(f"the owner's vars name control_plane_app_image {len(found)} times, expected exactly 1")
    return str(found[0])


def fetch_live_pin(url: str) -> str:
    """Reads the live pin at run time from shared-infra main (public, unauthenticated). Fails closed."""
    try:
        with urllib.request.urlopen(url, timeout=30) as response:  # noqa: S310 - fixed https URL
            text = response.read().decode("utf-8")
    except (OSError, ValueError) as error:
        raise CheckError(f"could not read the owner's vars at {url}: {error}") from error
    return live_pin_from_owner_vars(text)


def extract_previous_tree(repo: Path, sha: str, destination: Path) -> Path:
    """Unpacks `portal/data` as it was at `sha` into `destination`; returns that directory."""
    archive = destination / "previous.tar"
    result = subprocess.run(
        ["git", "-C", str(repo), "archive", "--format=tar", "-o", str(archive), sha, "portal/data"],
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        raise CheckError(f"git archive of {sha} failed: {result.stderr.strip()}")
    unpacked = subprocess.run(
        ["tar", "-x", "-f", str(archive), "-C", str(destination)],
        capture_output=True,
        text=True,
        check=False,
    )
    if unpacked.returncode != 0:
        raise CheckError(f"unpacking {sha} failed: {unpacked.stderr.strip()}")
    archive.unlink()
    tree = destination / "portal" / "data"
    if not (tree / "drizzle" / "meta" / "_journal.json").is_file():
        raise CheckError(f"commit {sha} has no portal/data migrations folder")
    return tree


def give_head_schema(previous_tree: Path, head_drizzle: Path) -> None:
    """Replaces the previous tree's migrations with the head's, so its fixture migrates to the head schema."""
    if not (head_drizzle / "meta" / "_journal.json").is_file():
        raise CheckError(f"the head migrations folder {head_drizzle} has no journal")
    target = previous_tree / "drizzle"
    shutil.rmtree(target)
    shutil.copytree(head_drizzle, target)


def failed_tests(report: Mapping[str, Any]) -> list[str]:
    """Names of every failed test in a vitest JSON report, as `file > full name`."""
    names: list[str] = []
    for file_result in report.get("testResults", []):
        file_name = str(file_result.get("name", "?"))
        for assertion in file_result.get("assertionResults", []):
            if assertion.get("status") == "failed":
                names.append(f"{file_name} > {assertion.get('fullName', '?')}")
        if file_result.get("status") == "failed" and not any(
            a.get("status") == "failed" for a in file_result.get("assertionResults", [])
        ):
            # A suite that failed before its tests ran (a fixture or migration error) has no assertion to name.
            names.append(f"{file_name} > (suite failed before its tests ran)")
    return names


def install_previous_tree(previous_tree: Path) -> None:
    """Installs the previous tree's own locked dependencies; a failed install is an error, not a skip."""
    result = subprocess.run(
        ["pnpm", "install", "--frozen-lockfile"],
        cwd=previous_tree,
        check=False,
    )
    if result.returncode != 0:
        raise CheckError(f"pnpm install in the previous tree failed (exit {result.returncode})")


def build_previous_tree(previous_tree: Path) -> None:
    """Builds the previous tree; its tests run the compiled provisioning command, which must exist."""
    result = subprocess.run(["pnpm", "run", "build"], cwd=previous_tree, check=False)
    if result.returncode != 0:
        raise CheckError(f"pnpm run build in the previous tree failed (exit {result.returncode})")


def run_previous_tests(previous_tree: Path, database_url: str, report_file: Path) -> int:
    """Runs the previous tree's database tests against the database; returns vitest's exit code."""
    env = dict(os.environ)
    env["PORTAL_TEST_DATABASE_URL"] = database_url
    result = subprocess.run(
        ["pnpm", "exec", "vitest", "run", "--reporter=json", f"--outputFile={report_file}"],
        cwd=previous_tree,
        env=env,
        check=False,
    )
    return result.returncode


def verdict(vitest_exit: int, report_file: Path) -> tuple[int, list[str]]:
    """Maps a finished run to exit code and the failed tests named. No report is an error, never a green."""
    if not report_file.is_file():
        raise CheckError("vitest wrote no JSON report; nothing was proven")
    report = json.loads(report_file.read_text(encoding="utf-8"))
    failures = failed_tests(report)
    if vitest_exit == 0 and not failures:
        return EXIT_GREEN, []
    if failures:
        return EXIT_RED, failures
    raise CheckError(f"vitest exited {vitest_exit} with no failed test named")


def run_check(
    repo: Path,
    head_drizzle: Path,
    pinned_digest: str,
    versions: Sequence[Mapping[str, Any]],
    database_url: str,
    work_dir: Path,
) -> tuple[int, str, list[str]]:
    """The whole check; returns (exit code, the previous release's commit, failed test names)."""
    sha = resolve_previous_sha(pinned_digest, versions)
    previous_tree = extract_previous_tree(repo, sha, work_dir)
    give_head_schema(previous_tree, head_drizzle)
    install_previous_tree(previous_tree)
    build_previous_tree(previous_tree)
    report_file = work_dir / "vitest-report.json"
    vitest_exit = run_previous_tests(previous_tree, database_url, report_file)
    code, failures = verdict(vitest_exit, report_file)
    return code, sha, failures


def load_versions(path: Path | None, owner: str, package: str) -> list[dict[str, Any]]:
    """The registry's versions, from a file the caller saved or from the GitHub API."""
    if path is not None:
        loaded = json.loads(path.read_text(encoding="utf-8"))
    else:
        result = subprocess.run(
            [
                "gh",
                "api",
                "--paginate",
                f"/orgs/{owner}/packages/container/{package}/versions?per_page=100",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode != 0:
            raise CheckError(f"the registry read failed: {result.stderr.strip()}")
        loaded = json.loads(result.stdout)
    if not isinstance(loaded, list):
        raise CheckError("the registry's version list is not a JSON array")
    return loaded


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument(
        "--owner-vars-url",
        default=OWNER_VARS_URL,
        help="where the live pin is read from at run time (shared-infra ops1 owner vars)",
    )
    parser.add_argument("--owner-vars-file", type=Path, default=None, help="a saved copy of the owner vars (tests)")
    parser.add_argument("--repo", type=Path, default=Path("."), help="a checkout of ghost-platform")
    parser.add_argument("--head-drizzle", type=Path, required=True, help="the pull request's migrations folder")
    parser.add_argument("--versions-file", type=Path, default=None, help="saved registry versions (JSON); else gh api")
    parser.add_argument("--owner", default="branchLeft")
    parser.add_argument("--package", default="portal-apps")
    parser.add_argument("--work-dir", type=Path, default=None, help="scratch directory (default: a new temp dir)")
    args = parser.parse_args(argv)

    database_url = os.environ.get("PORTAL_TEST_DATABASE_URL", "")
    if not database_url:
        print("ERROR: PORTAL_TEST_DATABASE_URL is not set; the check does not skip", file=sys.stderr)
        return EXIT_ERROR

    try:
        if args.owner_vars_file is not None:
            pinned_image = live_pin_from_owner_vars(args.owner_vars_file.read_text(encoding="utf-8"))
        else:
            pinned_image = fetch_live_pin(args.owner_vars_url)
        pinned_digest = digest_of(pinned_image)
        versions = load_versions(args.versions_file, args.owner, args.package)
        work_dir = args.work_dir or Path(tempfile.mkdtemp(prefix="previous-release-"))
        work_dir.mkdir(parents=True, exist_ok=True)
        code, sha, failures = run_check(
            args.repo, args.head_drizzle, pinned_digest, versions, database_url, work_dir
        )
    except CheckError as error:
        print(f"ERROR: {error}", file=sys.stderr)
        return EXIT_ERROR

    if code == EXIT_GREEN:
        print(f"GREEN: the previous release ({sha}) passes its database tests on the head schema")
        return EXIT_GREEN
    print(f"RED: the migration breaks the portal release that is live (commit {sha}).")
    for name in failures:
        print(f"  failed: {name}")
    return EXIT_RED


if __name__ == "__main__":
    sys.exit(main())

"""Prints the git commit of the portal release that is live today.

Standards clause DB-7: the previous-release check runs that release's database
tests against this branch's migrations. This script only names the release; the
workflow checks that commit out and runs the tests. It does not judge migrations.

1. The live image is the control plane's pin in the owner's vars (public, read at
   run time from shared-infra main). It is a digest-qualified reference.
2. The portal image is pushed tagged with the git commit it was built from, so the
   previous release is the one full commit SHA tag on that digest in the registry.

Exit 0 and the SHA on stdout; exit 2 with a reason on stderr when the release
cannot be named. Nothing is guessed. Standard library only.
"""

import argparse
import json
import re
import subprocess
import sys
import urllib.request
from collections.abc import Mapping, Sequence
from typing import Any

OWNER_VARS_URL = "https://raw.githubusercontent.com/branchLeft/shared-infra/main/ansible/owner_vars/ops1.yml"
LIVE_PIN_LINE = re.compile(r"^control_plane_app_image:[ \t]*['\"]?([^'\"\s#]+)['\"]?[ \t]*(?:#.*)?$", re.MULTILINE)
DIGEST_REFERENCE = re.compile(r"\A[A-Za-z0-9._/-]+@sha256:[0-9a-f]{64}\Z")
DIGEST_NAME = re.compile(r"\Asha256:[0-9a-f]{64}\Z")
COMMIT_TAG = re.compile(r"\A[0-9a-f]{40}\Z")

EXIT_ERROR = 2


class ResolveError(Exception):
    """The previous release cannot be named. Nothing was proven either way."""


def live_pin_from_owner_vars(text: str) -> str:
    """The live image reference: exactly one `control_plane_app_image:` line."""
    found = LIVE_PIN_LINE.findall(text)
    if len(found) != 1:
        raise ResolveError(f"the owner's vars name control_plane_app_image {len(found)} times, expected 1")
    return str(found[0])


def digest_of(pinned_reference: str) -> str:
    """The `sha256:...` part of a digest-qualified image reference."""
    if DIGEST_REFERENCE.match(pinned_reference) is None:
        raise ResolveError("the pinned image is not NAME@sha256:<64 hex>")
    return pinned_reference.split("@", 1)[1]


def resolve_previous_sha(pinned_digest: str, versions: Sequence[Mapping[str, Any]]) -> str:
    """The one full commit SHA tag on the live digest. Zero or several is refused."""
    if DIGEST_NAME.match(pinned_digest) is None:
        raise ResolveError("the pinned digest is not sha256:<64 lower-case hex>")
    matches = [v for v in versions if v.get("name") == pinned_digest]
    if len(matches) != 1:
        raise ResolveError(f"the registry lists {len(matches)} versions for the pinned digest, expected 1")
    container = matches[0].get("metadata", {}).get("container", {})
    tags = [tag for tag in container.get("tags") or [] if isinstance(tag, str)]
    shas = [tag for tag in tags if COMMIT_TAG.match(tag) is not None]
    if len(shas) != 1:
        raise ResolveError(f"the pinned digest carries {len(shas)} commit-SHA tags, expected 1")
    return shas[0]


def fetch_text(url: str) -> str:
    """A fixed https URL, read unauthenticated. Fails closed."""
    try:
        with urllib.request.urlopen(url, timeout=30) as response:  # noqa: S310 - fixed https URL
            return str(response.read().decode("utf-8"))
    except (OSError, ValueError) as error:
        raise ResolveError(f"could not read {url}: {error}") from error


def load_versions(owner: str, package: str) -> list[dict[str, Any]]:
    """The container package's versions from the registry, through `gh api`."""
    result = subprocess.run(
        ["gh", "api", "--paginate", f"/orgs/{owner}/packages/container/{package}/versions?per_page=100"],
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        raise ResolveError(f"the registry read failed: {result.stderr.strip()}")
    loaded = json.loads(result.stdout)
    if not isinstance(loaded, list):
        raise ResolveError("the registry's version list is not a JSON array")
    return [dict(v) for v in loaded if isinstance(v, dict)]


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--owner-vars-url", default=OWNER_VARS_URL)
    parser.add_argument("--owner", default="branchLeft")
    parser.add_argument("--package", default="portal-apps")
    args = parser.parse_args(argv)
    try:
        pinned = live_pin_from_owner_vars(fetch_text(args.owner_vars_url))
        sha = resolve_previous_sha(digest_of(pinned), load_versions(args.owner, args.package))
    except ResolveError as error:
        print(f"ERROR: {error}", file=sys.stderr)
        return EXIT_ERROR
    print(sha)
    return 0


if __name__ == "__main__":
    sys.exit(main())

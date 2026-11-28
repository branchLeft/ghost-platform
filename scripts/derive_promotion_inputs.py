#!/usr/bin/env python3
"""Derive the inputs of one promote-candidate dispatch from a commit pushed to main.

Usage:
    derive_promotion_inputs.py --sha <40 hex> --image ghcr.io/<owner>/<name> \
        --repo <owner>/<name> --output PATH

Run by promote-candidate-trigger.yml after the tenant image push for that commit
went green. A release is a change of the pinned Ghost release in the Dockerfile
and nothing else, judged against the last release that was promoted, not against
the commit's parent: a push run that was cancelled or a dispatch that failed
leaves the pin unpromoted, and the next push still sees it. Only when no
candidate has ever been published does it fall back to the parent's pin. When the
pin equals the last promoted one, `promote=false` is written and nothing is
dispatched. Otherwise it writes `promote=true`, the image digest the registry
holds for the commit's tag, `version` and `from-version` (plain tags such as
v6.78.0; the from-version is the last promoted version). Exit 1 and nothing
written when a pin, a candidate or the digest cannot be read or is malformed.
Fixed code only: no model. The network reads are the repository's public release
listing and predicate asset, and the registry's anonymous manifest head.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Callable, Mapping, Optional, Sequence, Tuple

SHA = re.compile(r"\A[0-9a-f]{40}\Z")
DIGEST = re.compile(r"\Asha256:[0-9a-f]{64}\Z")
IMAGE = re.compile(r"\Aghcr\.io/[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*\Z")
REPO = re.compile(r"\A[A-Za-z0-9._-]+/[A-Za-z0-9._-]+\Z")
RELEASE_TAG = re.compile(r"\Av\d+\.\d+\.\d+\Z")
CANDIDATE_TAG = re.compile(r"\Apromotion-[0-9a-f]{64}\Z")
CANDIDATE_ASSET = "promotion-predicate.json"
FROM_LINE = re.compile(r"^FROM ghost:(\d+\.\d+\.\d+)-alpine@sha256:[0-9a-f]{64}$")
MANIFEST_TYPES = ", ".join(
    [
        "application/vnd.oci.image.index.v1+json",
        "application/vnd.oci.image.manifest.v1+json",
        "application/vnd.docker.distribution.manifest.v2+json",
        "application/vnd.docker.distribution.manifest.list.v2+json",
    ]
)

# method, url, headers -> status, response headers (lower-case names), body
Http = Callable[[str, str, Mapping[str, str]], Tuple[int, Mapping[str, str], bytes]]
# A revision and a path -> the file's text at that revision. Raises on a miss.
ReadFile = Callable[[str, str], str]


class DeriveError(Exception):
    """An input could not be read. The message names what, never a secret."""


def ghost_pin(dockerfile: str) -> str:
    """The plain release tag (v6.78.0) of the one `FROM ghost:` line."""
    lines = [line for line in dockerfile.splitlines() if line.startswith("FROM ghost:")]
    if len(lines) != 1:
        raise DeriveError("the Dockerfile must hold exactly one FROM ghost: line")
    match = FROM_LINE.match(lines[0])
    if match is None:
        raise DeriveError("the FROM ghost: line is not a pinned X.Y.Z-alpine@sha256 reference")
    return f"v{match.group(1)}"


def derive(head_dockerfile: str, parent_dockerfile: str) -> Optional[Tuple[str, str]]:
    """(from_version, version) when the commit changes the pinned Ghost release, else None."""
    version = ghost_pin(head_dockerfile)
    from_version = ghost_pin(parent_dockerfile)
    return None if version == from_version else (from_version, version)


def last_promoted_version(repo: str, http: Http) -> Optional[str]:
    """The version of the newest published candidate release, or None when there is none.

    Read from the candidate's predicate asset, as the ring controller reads it.
    A listing, a candidate or an asset that cannot be read raises: an unreadable
    baseline must never look like "nothing promoted".
    """
    if REPO.match(repo) is None:
        raise DeriveError("the repository is not owner/name")
    status, _, body = http("GET", f"https://api.github.com/repos/{repo}/releases?per_page=100", {})
    if status != 200:
        raise DeriveError("the release listing could not be read")
    try:
        listing = json.loads(body)
    except ValueError:
        raise DeriveError("the release listing is not JSON") from None
    if not isinstance(listing, list):
        raise DeriveError("the release listing is not a list")
    newest: Optional[Tuple[str, str]] = None  # (published_at, tag); ISO times sort as text
    for entry in listing:
        if not isinstance(entry, dict) or not isinstance(entry.get("tag_name"), str):
            raise DeriveError("a release in the listing has no tag")
        tag = entry["tag_name"]
        if CANDIDATE_TAG.match(tag) is None or entry.get("draft") is not False or entry.get("prerelease") is not False:
            continue
        published = entry.get("published_at")
        if not isinstance(published, str) or not published:
            raise DeriveError("a candidate release has no publish time")
        if newest is None or published > newest[0]:
            newest = (published, tag)
    if newest is None:
        return None
    status, _, body = http("GET", f"https://github.com/{repo}/releases/download/{newest[1]}/{CANDIDATE_ASSET}", {})
    if status != 200:
        raise DeriveError("the newest candidate's predicate could not be read")
    try:
        predicate = json.loads(body)
    except ValueError:
        raise DeriveError("the newest candidate's predicate is not JSON") from None
    version = predicate.get("version") if isinstance(predicate, dict) else None
    if not isinstance(version, str) or RELEASE_TAG.match(version) is None:
        raise DeriveError("the newest candidate's version is not a plain release tag")
    return version


def urllib_http(method: str, url: str, headers: Mapping[str, str]) -> Tuple[int, Mapping[str, str], bytes]:
    request = urllib.request.Request(url, method=method, headers=dict(headers))
    try:
        with urllib.request.urlopen(request, timeout=30) as response:  # noqa: S310 - https only, checked by caller
            return response.status, {k.lower(): v for k, v in response.headers.items()}, response.read(1 << 20)
    except urllib.error.HTTPError as error:
        return error.code, {}, b""


def registry_digest(image: str, tag: str, http: Http = urllib_http) -> str:
    """The digest the registry holds for one tag of a public image, read anonymously."""
    if IMAGE.match(image) is None:
        raise DeriveError("the image is not ghcr.io/<owner>/<name>")
    path = image[len("ghcr.io/") :]
    status, _, body = http("GET", f"https://ghcr.io/token?scope=repository:{path}:pull", {})
    token = re.search(rb'"token"\s*:\s*"([^"]+)"', body) if status == 200 else None
    if token is None:
        raise DeriveError("the registry gave no pull token")
    status, headers, _ = http(
        "HEAD",
        f"https://ghcr.io/v2/{path}/manifests/{tag}",
        {"Authorization": f"Bearer {token.group(1).decode('ascii')}", "Accept": MANIFEST_TYPES},
    )
    digest = headers.get("docker-content-digest", "")
    if status != 200 or DIGEST.match(digest) is None:
        raise DeriveError("the registry holds no well-formed digest for the commit's tag")
    return digest


def git_show(revision: str, path: str) -> str:
    result = subprocess.run(
        ["git", "show", f"{revision}:{path}"], check=False, capture_output=True, text=True
    )
    if result.returncode != 0:
        raise DeriveError(f"{path} could not be read at {revision}")
    return result.stdout


def outputs(sha: str, image: str, repo: str, read_file: ReadFile, http: Http) -> Mapping[str, str]:
    """The lines to write for one commit. Raises DeriveError for anything unreadable."""
    if SHA.match(sha) is None:
        raise DeriveError("the commit is not 40 lowercase hex digits")
    head = read_file(sha, "Dockerfile")
    promoted = last_promoted_version(repo, http)
    if promoted is None:
        # Nothing has ever been promoted: the parent's pin is the only baseline there is.
        pins = derive(head, read_file(f"{sha}^", "Dockerfile"))
    else:
        version = ghost_pin(head)
        pins = None if version == promoted else (promoted, version)
    if pins is None:
        return {"promote": "false"}
    from_version, version = pins
    return {
        "promote": "true",
        "image-digest": registry_digest(image, sha, http),
        "version": version,
        "from-version": from_version,
    }


def main(
    argv: Optional[Sequence[str]] = None,
    read_file: ReadFile = git_show,
    http: Http = urllib_http,
) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--image", required=True)
    parser.add_argument("--repo", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args(argv)
    try:
        result = outputs(args.sha, args.image, args.repo, read_file, http)
    except DeriveError as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    with Path(args.output).open("a", encoding="utf-8") as handle:
        for key, value in result.items():
            handle.write(f"{key}={value}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())

"""Registry and GitHub REST clients. Stdlib only; the transport is injectable."""

import base64
import json
import re
import urllib.error
import urllib.parse
import urllib.request

REGISTRY_HOST = "https://registry-1.docker.io"
TOKEN_URL = (
    "https://auth.docker.io/token?service=registry.docker.io"
    "&scope=repository:library/ghost:pull"
)
MANIFEST_ACCEPT = ", ".join(
    [
        "application/vnd.oci.image.index.v1+json",
        "application/vnd.docker.distribution.manifest.list.v2+json",
    ]
)
NEXT_LINK = re.compile(r'<([^>]+)>;\s*rel="next"')
TIMEOUT_SECONDS = 30
BRANCH_EXISTS_MESSAGE = "Reference already exists"


def _request(url, method="GET", headers=None, body=None):
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(url, data=data, method=method, headers=headers or {})
    if data is not None:
        request.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
            return response.status, dict(response.headers), response.read()
    except urllib.error.HTTPError as error:
        return error.code, dict(error.headers), error.read()


# A Ghost tag the watcher will put in a URL: a plain stable release, nothing else.
PLAIN_STABLE_TAG = re.compile(r"[0-9]{1,3}\.[0-9]{1,4}\.[0-9]{1,4}-alpine")


def manifest_url(tag):
    """The registry URL for a tag, with the tag encoded whole. A tag that is not a
    plain stable release is refused before any request is made."""
    if not isinstance(tag, str) or PLAIN_STABLE_TAG.fullmatch(tag) is None:
        raise ValueError(f"not a plain stable Ghost tag: {tag!r}")
    return f"{REGISTRY_HOST}/v2/library/ghost/manifests/{urllib.parse.quote(tag, safe='')}"


class DockerHubRegistry:
    """Anonymous pull access to the public library/ghost repository."""

    def __init__(self, request=_request):
        self._request = request
        self._token = None

    def _bearer(self):
        if self._token is None:
            status, _headers, body = self._request(TOKEN_URL)
            if status != 200:
                raise RuntimeError(f"registry token request failed: HTTP {status}")
            self._token = json.loads(body)["token"]
        return {"Authorization": f"Bearer {self._token}"}

    def list_tags(self):
        tags = []
        url = f"{REGISTRY_HOST}/v2/library/ghost/tags/list?n=1000"
        while url:
            status, headers, body = self._request(url, headers=self._bearer())
            if status != 200:
                raise RuntimeError(f"tag list failed: HTTP {status}")
            tags.extend(json.loads(body).get("tags") or [])
            url = _next_page_url(headers)
        return tags

    def resolve_digest(self, tag):
        url = manifest_url(tag)
        headers = dict(self._bearer(), Accept=MANIFEST_ACCEPT)
        status, response_headers, _body = self._request(url, method="HEAD", headers=headers)
        if status != 200:
            raise RuntimeError(f"manifest lookup for {tag} failed: HTTP {status}")
        digest = _header(response_headers, "docker-content-digest")
        if digest is None:
            raise RuntimeError(f"manifest for {tag} carried no Docker-Content-Digest")
        return digest


    def platforms(self, tag):
        """The os/arch pairs an image index lists for a tag. Empty when the tag
        is not an index (a single manifest, or an index with no manifests)."""
        url = manifest_url(tag)
        headers = dict(self._bearer(), Accept=MANIFEST_ACCEPT)
        status, _response_headers, body = self._request(url, headers=headers)
        if status != 200:
            raise RuntimeError(f"manifest read for {tag} failed: HTTP {status}")
        entries = json.loads(body).get("manifests") or []
        return {
            f"{entry['platform']['os']}/{entry['platform']['architecture']}"
            for entry in entries
            if "platform" in entry
        }


def _header(headers, name):
    for key, value in headers.items():
        if key.lower() == name:
            return value
    return None


def _next_page_url(headers):
    link = _header(headers, "link")
    if not link:
        return None
    match = NEXT_LINK.search(link)
    if match is None:
        return None
    joined = urllib.parse.urljoin(REGISTRY_HOST, match.group(1))
    # The bearer token is only ever sent to the registry, so another host is refused.
    joined_parts = urllib.parse.urlsplit(joined)
    registry_parts = urllib.parse.urlsplit(REGISTRY_HOST)
    if joined_parts.scheme != registry_parts.scheme or joined_parts.netloc != registry_parts.netloc:
        raise RuntimeError(f"tag list page link points at a different host: {joined_parts.netloc}")
    return joined


class GitHubApi:
    """The REST calls the watcher needs, authenticated with one token."""

    API = "https://api.github.com"

    def __init__(self, repo, token, request=_request):
        self._repo = repo
        self._request = request
        self._headers = {
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        }

    def _url(self, path):
        return f"{self.API}/repos/{self._repo}/{path}"

    def _call(self, method, path, body=None, ok=(200, 201)):
        status, _headers, raw = self._request(
            self._url(path), method=method, headers=self._headers, body=body
        )
        if status not in ok:
            raise RuntimeError(f"GitHub {method} {path.split('?')[0]} failed: HTTP {status}")
        return json.loads(raw) if raw else {}

    @property
    def owner(self):
        return self._repo.split("/")[0]

    def list_pulls(self, branch, state):
        """Pull requests whose head is this branch; state is open, closed or all."""
        return self._call("GET", f"pulls?state={state}&head={self.owner}:{branch}")

    def create_branch(self, branch, sha):
        """True when created, False only for a genuine 'already exists'. Anything else raises."""
        status, _headers, raw = self._request(
            self._url("git/refs"),
            method="POST",
            headers=self._headers,
            body={"ref": f"refs/heads/{branch}", "sha": sha},
        )
        if status == 201:
            return True
        if status == 422 and BRANCH_EXISTS_MESSAGE.encode() in raw:
            return False
        raise RuntimeError(f"GitHub create branch failed: HTTP {status}")

    def compare(self, base, head):
        """behind_by counts base commits missing from head; files lists what head changes."""
        return self._call("GET", f"compare/{base}...{head}")

    def read_file(self, path, ref):
        """Raw text at a ref, via the raw media type, so no decoding happens here."""
        status, _headers, raw = self._request(
            self._url(f"contents/{path}?ref={ref}"),
            headers=dict(self._headers, Accept="application/vnd.github.raw+json"),
        )
        if status != 200:
            raise RuntimeError(f"GitHub read {path} at {ref} failed: HTTP {status}")
        return raw.decode("utf-8")

    def file_blob_sha(self, path, ref):
        return self._call("GET", f"contents/{path}?ref={ref}")["sha"]

    def commit_file(self, path, branch, blob_sha, text, message):
        """A contents-API commit, made on the branch the caller names."""
        return self._call(
            "PUT",
            f"contents/{path}",
            body={
                "message": message,
                "content": base64.b64encode(text.encode()).decode(),
                "branch": branch,
                "sha": blob_sha,
            },
        )

    def delete_branch(self, branch):
        """Delete a branch ref. Callers pass only release-watcher branches (see cli.py)."""
        self._call("DELETE", f"git/refs/heads/{branch}", ok=(204,))

    def close_pull(self, number):
        """Close a pull request without merging it."""
        return self._call("PATCH", f"pulls/{number}", body={"state": "closed"})

    def open_pull(self, branch, base, title, body):
        return self._call(
            "POST",
            "pulls",
            body={"title": title, "head": branch, "base": base, "body": body},
        )

    def update_pull(self, number, title, body):
        return self._call("PATCH", f"pulls/{number}", body={"title": title, "body": body})

    def pull_files(self, number):
        """The files a pull request changes, with their patches (at most 100)."""
        return self._call("GET", f"pulls/{number}/files?per_page=100")

    def required_status_contexts(self, branch):
        """Every context a ruleset on this branch requires, from all rulesets."""
        contexts = []
        for rule in self._call("GET", f"rules/branches/{branch}?per_page=100"):
            if rule.get("type") != "required_status_checks":
                continue
            for entry in rule.get("parameters", {}).get("required_status_checks", []):
                contexts.append(entry["context"])
        return contexts

    def _listed(self, path, key):
        """Every item of a counted list (`total_count` beside the list), all pages."""
        items = []
        page = 1
        while True:
            body = self._call("GET", f"{path}per_page=100&page={page}")
            batch = body.get(key, [])
            items.extend(batch)
            if not batch or len(items) >= body.get("total_count", 0):
                return items
            page += 1

    def check_runs(self, sha):
        """The latest check run per name on a commit, all pages."""
        return self._listed(f"commits/{sha}/check-runs?filter=latest&", "check_runs")

    def check_suites(self, sha):
        """Every check suite on a commit, all pages: one per workflow run, and
        one per other App that reports on the commit."""
        return self._listed(f"commits/{sha}/check-suites?", "check_suites")

    def merge_pull(self, number, sha):
        """Squash-merge at exactly this head sha: GitHub refuses if the head has moved.

        The method is fixed here on purpose: no caller can pick another.
        """
        return self._call("PUT", f"pulls/{number}/merge", body={"merge_method": "squash", "sha": sha})

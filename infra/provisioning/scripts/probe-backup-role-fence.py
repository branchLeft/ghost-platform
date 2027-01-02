#!/usr/bin/env python3
"""Prove the role-aware backup fence against the live bucket. See probe-backup-role-fence.md."""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import time
import urllib.parse
import uuid
import xml.etree.ElementTree as ET

_HERE = pathlib.Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("verify_bucket_fence", _HERE / "verify-bucket-fence.py")
assert _spec is not None and _spec.loader is not None
_verifier = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_verifier)
classify = _verifier.classify

from bucketpolicy import key_principal, validate_bucket_name  # noqa: E402
from backup_worker_policy import BackupWorkerPolicyError, assert_explicit_allow_put_only  # noqa: E402

PASS = "PASS"
FAIL = "FAIL"
INCONCLUSIVE = "INCONCLUSIVE"

ROLES = ("operator", "writer", "reader")
CREDENTIAL_ENV = {
    role: (f"PROBE_{role.upper()}_ACCESS_KEY_ID", f"PROBE_{role.upper()}_SECRET_ACCESS_KEY")
    for role in ROLES
}

# Measured on this endpoint: applying a policy has taken up to 60s to answer.
# Twice that, as `verify-bucket-fence.py`'s DWELL_SECONDS reasons.
DEFAULT_DWELL_SECONDS = 120.0
DEFAULT_RECHECK_SECONDS = 30.0
PROBE_PREFIX = "fence-probe/role-fence"

# The child gets this and nothing else from the environment. The shell that
# runs this probe exports live credentials for other systems.
CHILD_ENV = {"PATH": "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin", "LC_ALL": "C"}

_ACCESS_KEY = re.compile(r"\A[A-Za-z0-9]{16,64}\Z")
_SECRET_KEY = re.compile(r"\A[A-Za-z0-9/+=]{16,128}\Z")

_sleep = time.sleep


class ProbeError(Exception):
    """The probe could not be set up, so no verdict is available."""


class Response:
    def __init__(self, status: int | None, body: bytes, headers: dict[str, str], failure: str = ""):
        self.status = status
        self.body = body
        self.headers = headers
        self.failure = failure

    def outcome(self) -> tuple[str, str]:
        return classify(self.status, self.body, self.failure)


def read_credentials(environ) -> dict[str, tuple[str, str]]:
    credentials = {}
    missing = []
    for role, (key_var, secret_var) in CREDENTIAL_ENV.items():
        access_key = environ.get(key_var, "")
        secret_key = environ.get(secret_var, "")
        if not access_key or not secret_key:
            missing.extend(v for v, value in ((key_var, access_key), (secret_var, secret_key)) if not value)
            continue
        if not _ACCESS_KEY.match(access_key):
            raise ProbeError(f"{key_var} is not an access key id (16-64 alphanumerics)")
        if not _SECRET_KEY.match(secret_key):
            raise ProbeError(f"{secret_var} does not look like a secret key")
        credentials[role] = (access_key, secret_key)
    if missing:
        raise ProbeError("not set: " + ", ".join(missing))
    ids = [credentials[role][0] for role in ROLES]
    if len(set(ids)) != len(ids):
        raise ProbeError(
            "two roles were given the same access key. Each role's checks are only evidence "
            "about that role if the key is that role's alone."
        )
    return credentials


def endpoint_host(endpoint: str) -> str:
    if "//" not in endpoint:
        return endpoint.strip("/")
    parts = urllib.parse.urlsplit(endpoint)
    if parts.scheme != "https" or not parts.netloc:
        raise ProbeError(f"--endpoint must be an https URL; {endpoint!r} would send a signature in the clear")
    return parts.netloc


def curl_config(access_key: str, secret_key: str) -> bytes:
    """A curl config carrying the credential, fed on stdin."""
    value = f"{access_key}:{secret_key}".replace("\\", "\\\\").replace('"', '\\"')
    return f'user = "{value}"\n'.encode()


class Curl:
    """One signed request per call, through the real curl binary."""

    def __init__(self, *, host: str, region: str, bucket: str, credentials, run=subprocess.run):
        self.host = host
        self.region = region
        self.bucket = bucket
        self.credentials = credentials
        self.run = run

    def url(self, key: str | None, query: dict[str, str] | None) -> str:
        path = f"/{self.bucket}"
        if key is not None:
            path += "/" + urllib.parse.quote(key, safe="/-_.~")
        url = f"https://{self.host}{path}"
        if query:
            url += "?" + urllib.parse.urlencode(sorted(query.items()), quote_via=urllib.parse.quote)
        return url

    def argv(self, method: str, url: str, body_path: str, header_path: str,
             payload_path: str | None, headers: dict[str, str] | None = None) -> list[str]:
        argv = [
            "curl", "--silent", "--show-error", "--config", "-",
            "--aws-sigv4", f"aws:amz:{self.region}:s3",
            "--output", body_path, "--dump-header", header_path,
            "--write-out", "%{http_code}",
            "--max-time", "60",
        ]
        argv += ["--request", method]
        for name, value in sorted((headers or {}).items()):
            argv += ["--header", f"{name}: {value}"]
        if payload_path is not None:
            # From a file, so a policy naming the bucket's keys never sits in argv.
            argv += ["--data-binary", f"@{payload_path}"]
        argv.append(url)
        return argv

    def request(self, role: str, method: str, key: str | None = None,
                query: dict[str, str] | None = None, payload: bytes | None = None,
                headers: dict[str, str] | None = None) -> Response:
        access_key, secret_key = self.credentials[role]
        with tempfile.TemporaryDirectory(prefix="role-fence-probe-") as scratch:
            body_path = os.path.join(scratch, "body")
            header_path = os.path.join(scratch, "headers")
            payload_path = None
            if payload is not None:
                payload_path = os.path.join(scratch, "payload")
                with open(payload_path, "wb") as handle:
                    handle.write(payload)
            argv = self.argv(method, self.url(key, query), body_path, header_path,
                             payload_path, headers)
            try:
                done = self.run(
                    argv, input=curl_config(access_key, secret_key),
                    capture_output=True, env=dict(CHILD_ENV), timeout=90, check=False,
                )
            except (OSError, subprocess.SubprocessError) as error:
                return Response(None, b"", {}, f"{type(error).__name__}: {error}")
            stdout = done.stdout.decode(errors="replace").strip()
            if done.returncode != 0 or not stdout.isdigit():
                return Response(None, b"", {}, done.stderr.decode(errors="replace").strip()
                                or f"curl exited {done.returncode}")
            body = _read(body_path)
            headers = parse_headers(_read(header_path))
        status = int(stdout)
        return Response(status, body, headers)


def _read(path: str) -> bytes:
    try:
        with open(path, "rb") as handle:
            return handle.read()
    except FileNotFoundError:
        return b""


def parse_headers(raw: bytes) -> dict[str, str]:
    """The LAST response's headers, lower-cased. A `100 Continue` precedes a PUT's."""
    headers: dict[str, str] = {}
    for line in raw.decode("latin-1").splitlines():
        if line.startswith("HTTP/"):
            headers = {}
        elif ":" in line:
            name, value = line.split(":", 1)
            headers[name.strip().lower()] = value.strip()
    return headers


def _xml_text(body: bytes, tag: str) -> list[str]:
    text = body[: 1024 * 1024].decode("utf-8", errors="replace")
    if "<!DOCTYPE" in text:
        return []
    try:
        root = ET.fromstring(text)
    except ET.ParseError:
        return []
    return [(e.text or "").strip() for e in root.iter() if e.tag.rsplit("}", 1)[-1] == tag]


def parse_versions(body: bytes) -> list[tuple[str, str]]:
    """(key, version id) for every version and delete marker in a listing."""
    text = body[: 4 * 1024 * 1024].decode("utf-8", errors="replace")
    if "<!DOCTYPE" in text:
        return []
    try:
        root = ET.fromstring(text)
    except ET.ParseError:
        return []
    found = []
    for element in root:
        if element.tag.rsplit("}", 1)[-1] not in ("Version", "DeleteMarker"):
            continue
        fields = {child.tag.rsplit("}", 1)[-1]: (child.text or "") for child in element}
        if fields.get("Key") and fields.get("VersionId"):
            found.append((fields["Key"], fields["VersionId"]))
    return found


class Check:
    """One request and its expected verdict.

    `shape` names an operator check sending the same request; a denial counts
    only if that check succeeded in the same pass.
    """

    def __init__(self, role: str, name: str, expect: str, method: str, key=None, query=None,
                 payload=None, control: bool = False, headers=None, shape: str | None = None):
        self.role = role
        self.name = name
        self.expect = expect
        self.method = method
        self.key = key
        self.query = query
        self.payload = payload
        self.control = control
        self.headers = headers
        self.shape = shape


VERSIONING_ENABLED = (
    b'<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
    b"<Status>Enabled</Status></VersioningConfiguration>"
)
PRIVATE_ACL = {"x-amz-acl": "private"}

OPERATOR_POLICY_PUT = "operator re-PUTs the identical bucket policy"
OPERATOR_VERSIONING_PUT = "operator sets versioning to Enabled"
OPERATOR_ACL_PUT = "operator sets a private ACL on the writer's object"


def build_checks(run_prefix: str, seed_key: str, seed_version: str, upload_key: str,
                 upload_id: str, policy: bytes) -> list[Check]:
    """Each role's controls first, then its denials. Removals run last in a pass.

    Every configuration write is one that changes nothing if it is wrongly
    allowed: the policy already stored, versioning already on, a private ACL
    on a probe object.
    """
    listing = {"list-type": "2", "prefix": run_prefix, "max-keys": "5"}
    versions = {"versions": "", "prefix": run_prefix, "max-keys": "5"}
    by_version = {"versionId": seed_version}
    upload = {"uploadId": upload_id}
    body = b"role-fence-probe"
    writer_object = f"{run_prefix}writer-object"
    return [
        Check("operator", "operator reads the seed", "allow", "GET", seed_key, control=True),
        Check("writer", "writer PUTs a new object", "allow", "PUT",
              writer_object, payload=body, control=True),
        Check("operator", OPERATOR_POLICY_PUT, "allow", "PUT", None, {"policy": ""}, policy),
        Check("operator", OPERATOR_VERSIONING_PUT, "allow", "PUT", None, {"versioning": ""},
              VERSIONING_ENABLED),
        Check("operator", OPERATOR_ACL_PUT, "allow", "PUT", writer_object, {"acl": ""},
              b"", headers=PRIVATE_ACL),
        Check("writer", "writer re-PUTs the identical bucket policy", "deny", "PUT", None,
              {"policy": ""}, policy, shape=OPERATOR_POLICY_PUT),
        Check("writer", "writer sets versioning to Enabled", "deny", "PUT", None,
              {"versioning": ""}, VERSIONING_ENABLED, shape=OPERATOR_VERSIONING_PUT),
        Check("writer", "writer sets an ACL on its own object", "deny", "PUT", writer_object,
              {"acl": ""}, b"", headers=PRIVATE_ACL, shape=OPERATOR_ACL_PUT),
        Check("reader", "reader re-PUTs the identical bucket policy", "deny", "PUT", None,
              {"policy": ""}, policy, shape=OPERATOR_POLICY_PUT),
        Check("reader", "reader sets versioning to Enabled", "deny", "PUT", None,
              {"versioning": ""}, VERSIONING_ENABLED, shape=OPERATOR_VERSIONING_PUT),
        Check("writer", "writer GETs an object", "deny", "GET", seed_key),
        Check("writer", "writer GETs an object version", "deny", "GET", seed_key, by_version),
        Check("writer", "writer lists the bucket", "deny", "GET", None, listing),
        Check("writer", "writer lists object versions", "deny", "GET", None, versions),
        Check("writer", "writer lists multipart uploads", "deny", "GET", None, {"uploads": ""}),
        Check("writer", "writer lists an upload's parts", "deny", "GET", upload_key, upload),
        Check("writer", "writer reads the bucket policy", "deny", "GET", None, {"policy": ""}),
        Check("reader", "reader GETs an object", "allow", "GET", seed_key, control=True),
        Check("reader", "reader lists the bucket", "allow", "GET", None, listing, control=True),
        Check("reader", "reader lists object versions", "allow", "GET", None, versions),
        Check("reader", "reader GETs an object version", "allow", "GET", seed_key, by_version),
        Check("reader", "reader PUTs an object", "deny", "PUT",
              f"{run_prefix}reader-object", payload=body),
        Check("reader", "reader reads the bucket policy", "deny", "GET", None, {"policy": ""}),
        Check("writer", "writer aborts a multipart upload", "deny", "DELETE", upload_key, upload),
        Check("reader", "reader aborts a multipart upload", "deny", "DELETE", upload_key, upload),
        Check("writer", "writer DELETEs an object", "deny", "DELETE", seed_key),
        Check("writer", "writer DELETEs an object version", "deny", "DELETE", seed_key, by_version),
        Check("reader", "reader DELETEs an object", "deny", "DELETE", seed_key),
        Check("reader", "reader DELETEs an object version", "deny", "DELETE", seed_key, by_version),
    ]


def run_pass(curl: Curl, checks: list[Check]) -> dict[str, tuple[str, str]]:
    """Every check once. Returns name -> (verdict, reason)."""
    outcomes = {c.name: curl.request(c.role, c.method, c.key, c.query, c.payload,
                                     c.headers).outcome()
                for c in checks}
    controls_ok = {role: True for role in ROLES}
    for c in checks:
        if c.control and outcomes[c.name][0] != "allowed":
            controls_ok[c.role] = False
    results = {}
    for c in checks:
        outcome, reason = outcomes[c.name]
        if not controls_ok["operator"] and c.role != "operator":
            results[c.name] = (INCONCLUSIVE, "the operator could not read its own seed, so "
                               "nothing in this pass is evidence about the fence")
        elif outcome == "error":
            results[c.name] = (INCONCLUSIVE, reason)
        elif c.expect == "allow":
            results[c.name] = (PASS, "") if outcome == "allowed" else (
                FAIL, f"this role must be able to do this, and was denied ({reason})")
        elif not controls_ok[c.role]:
            results[c.name] = (INCONCLUSIVE, f"the {c.role} key's control did not succeed in "
                               "this pass, so a denial is not evidence about the fence")
        elif c.shape and outcomes[c.shape][0] != "allowed":
            results[c.name] = (INCONCLUSIVE, "the same request did not succeed for the "
                               "operator, so its denial here may be the request, not the fence")
        else:
            results[c.name] = (PASS, "") if outcome == "denied" else (
                FAIL, "the fence did not deny this")
    return results


def combine(first: dict, second: dict) -> dict[str, tuple[str, str]]:
    """Both passes must agree. A disagreement is the cache, not a verdict."""
    combined = {}
    for name, (verdict, reason) in first.items():
        again, again_reason = second[name]
        if FAIL in (verdict, again):
            combined[name] = (FAIL, reason or again_reason)
        elif verdict == again:
            combined[name] = (verdict, reason)
        else:
            combined[name] = (INCONCLUSIVE, f"the two passes disagree ({verdict} then {again}); "
                              "the policy cache may not have settled -- re-run with a longer --dwell")
    return combined


def seed(curl: Curl, run_prefix: str) -> tuple[str, str, str, str, bytes]:
    seed_key = f"{run_prefix}seed"
    response = curl.request("operator", "PUT", seed_key, payload=b"role-fence-probe seed")
    outcome, reason = response.outcome()
    if outcome != "allowed":
        raise ProbeError(
            f"the operator could not write the seed object ({outcome}: {reason}). Without it "
            f"no denial below is evidence: check the operator key and the bucket name."
        )
    seed_version = response.headers.get("x-amz-version-id", "")
    if not seed_version or seed_version == "null":
        raise ProbeError("the seed write returned no version id: versioning is not enabled on "
                         "this bucket, and the version probes would test nothing")
    upload_key = f"{run_prefix}upload"
    response = curl.request("writer", "POST", upload_key, {"uploads": ""})
    outcome, reason = response.outcome()
    upload_ids = _xml_text(response.body, "UploadId") if outcome == "allowed" else []
    if not upload_ids or not upload_ids[0]:
        raise ProbeError(
            f"the writer could not start a multipart upload ({outcome}: {reason}). That is "
            f"its put permission; if it fails, the writer's control fails too."
        )
    response = curl.request("operator", "GET", None, {"policy": ""})
    outcome, reason = response.outcome()
    if outcome != "allowed" or not response.body.strip():
        raise ProbeError(
            f"the operator could not read the bucket policy ({outcome}: {reason}). The "
            f"configuration probes re-PUT it byte for byte, so they need it first."
        )
    return seed_key, seed_version, upload_key, upload_ids[0], response.body


def cleanup(curl: Curl, run_prefix: str, upload_key: str | None, upload_id: str | None) -> list[str]:
    """Remove every version under this run's prefix as the operator. Returns leftovers."""
    problems = []
    if upload_key and upload_id:
        outcome, reason = curl.request("operator", "DELETE", upload_key, {"uploadId": upload_id}).outcome()
        if outcome != "allowed":
            problems.append(f"multipart upload {upload_id} under {upload_key}: {outcome} {reason}")
    response = curl.request("operator", "GET", None, {"versions": "", "prefix": run_prefix})
    outcome, reason = response.outcome()
    if outcome != "allowed":
        return problems + [f"could not list {run_prefix} to clean it up: {outcome} {reason}"]
    for key, version in parse_versions(response.body):
        if not key.startswith(run_prefix):
            problems.append(f"the listing returned {key!r}, outside {run_prefix}; not touched")
            continue
        outcome, reason = curl.request("operator", "DELETE", key, {"versionId": version}).outcome()
        if outcome != "allowed":
            problems.append(f"{key} version {version}: {outcome} {reason}")
    return problems


def check_stored_policy(policy_body: bytes, *, bucket: str, project_id: str,
                        writer_key: str) -> tuple[str, str]:
    """Run the backup-worker guard on the policy the bucket stores for the writer's key.

    The probe's outcome checks show what the fence enforces; this shows what the
    stored document says the writer's key is allowed to do. The reason never
    carries the principal identifier.
    """
    principal = key_principal(project_id, writer_key)
    try:
        document = json.loads(policy_body)
    except ValueError:
        return FAIL, "the stored bucket policy is not a JSON document"
    if not isinstance(document, dict):
        return FAIL, "the stored bucket policy is not a JSON object"
    try:
        assert_explicit_allow_put_only(document, bucket=bucket, worker_principal=principal)
    except BackupWorkerPolicyError as error:
        return FAIL, str(error).replace(principal, "the writer's principal")
    return PASS, ""


def wait(seconds: float, why: str) -> None:
    if seconds <= 0:
        return
    print(f"waiting {seconds:g}s: {why}", file=sys.stderr)
    _sleep(seconds)


def probe(curl: Curl, *, dwell: float, recheck: float, run_id: str,
          project_id: str) -> tuple[int, list[str]]:
    run_prefix = f"{PROBE_PREFIX}/{run_id}/"
    wait(dwell, "the policy read path serves the previous decision for a while after a change")
    lines = []
    upload_key = upload_id = None
    stored: tuple[str, str] | None = None
    try:
        seed_key, seed_version, upload_key, upload_id, policy = seed(curl, run_prefix)
        stored = check_stored_policy(policy, bucket=curl.bucket, project_id=project_id,
                                     writer_key=curl.credentials["writer"][0])
        checks = build_checks(run_prefix, seed_key, seed_version, upload_key, upload_id, policy)
        first = run_pass(curl, checks)
        wait(recheck, "second pass, so a result the cache produced cannot stand alone")
        second = run_pass(curl, checks)
        results = combine(first, second)
    except ProbeError as error:
        results = None
        lines.append(f"{INCONCLUSIVE}  setup: {error}")
    finally:
        leftovers = cleanup(curl, run_prefix, upload_key, upload_id)
    if stored is not None:
        verdict, reason = stored
        lines.append(f"{verdict:<12}  writer    expect put-only  the stored bucket policy holds "
                     "the writer's key to an explicit put-only Allow"
                     + (f"  -- {reason}" if reason else ""))
    if results is not None:
        for check in checks:
            verdict, reason = results[check.name]
            lines.append(f"{verdict:<12}  {check.role:<8}  expect {check.expect:<5}  {check.name}"
                         + (f"  -- {reason}" if reason else ""))
    for problem in leftovers:
        lines.append(f"LEFTOVER      {problem}")
    if stored is not None and stored[0] == FAIL:
        return 1, lines
    if results is None:
        return 2, lines
    verdicts = {v for v, _ in results.values()}
    if FAIL in verdicts:
        return 1, lines
    # Probe objects left in the bucket are a run that did not finish cleanly,
    # whatever the verdicts say: never a PASS.
    if INCONCLUSIVE in verdicts or leftovers:
        return 2, lines
    return 0, lines


def main(argv: list[str] | None = None, environ=None, run=subprocess.run) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--bucket", required=True)
    parser.add_argument("--project-id", required=True,
                        help="the project the writer's key belongs to, as the fence was rendered")
    parser.add_argument("--endpoint", default="https://hel1.your-objectstorage.com")
    parser.add_argument("--region", default="hel1")
    parser.add_argument("--dwell", type=float, default=DEFAULT_DWELL_SECONDS,
                        help="seconds to wait before the first pass (default %(default)s)")
    parser.add_argument("--recheck", type=float, default=DEFAULT_RECHECK_SECONDS,
                        help="seconds between the two passes (default %(default)s)")
    args = parser.parse_args(argv)
    environ = os.environ if environ is None else environ
    try:
        validate_bucket_name(args.bucket)
        if args.dwell < 20:
            raise ProbeError("--dwell below 20s is inside the policy cache window; the first "
                             "pass would read the previous policy")
        credentials = read_credentials(environ)
        key_principal(args.project_id, credentials["writer"][0])
        curl = Curl(host=endpoint_host(args.endpoint), region=args.region, bucket=args.bucket,
                    credentials=credentials, run=run)
    except (ProbeError, ValueError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 2
    code, lines = probe(curl, dwell=args.dwell, recheck=args.recheck, run_id=uuid.uuid4().hex,
                        project_id=args.project_id)
    for line in lines:
        print(line)
    print({0: "RESULT: PASS -- every allow and every deny held, in both passes",
           1: "RESULT: FAIL -- the fence does not do what the role table says",
           2: "RESULT: INCONCLUSIVE -- not evidence either way; see the lines above"}[code])
    return code


if __name__ == "__main__":
    raise SystemExit(main())

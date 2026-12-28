#!/usr/bin/python3 -I
"""Live probes of how the object storage backend treats the storage gateway's requests.

Run by hand against a throwaway bucket in each of two locations (the one under
test and a control). Every value comes from an environment variable whose NAME
is passed as an argument; no value is ever printed, logged or written.
See probe-gateway-storage.md.
"""

from __future__ import annotations

import argparse
import base64
import concurrent.futures
import dataclasses
import datetime
import errno
import hashlib
import html
import http.client
import importlib.util
import itertools
import json
import os
import pathlib
import re
import secrets
import signal
import socket
import ssl
import struct
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib
from collections.abc import Callable, Mapping, Sequence
from typing import TextIO

_HERE = pathlib.Path(__file__).resolve().parent


def _load(name: str, filename: str):  # type: ignore[no-untyped-def]
    spec = importlib.util.spec_from_file_location(name, _HERE / filename)
    if spec is None or spec.loader is None:
        raise ImportError(f"{filename} could not be loaded")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_shared = _load("gateway_probe_shared_objectstorage", "shared_objectstorage.py")
_policy = _load("gateway_probe_bucketpolicy", "bucketpolicy.py")

PASS = "PASS"
FAIL = "FAIL"
INCONCLUSIVE = "INCONCLUSIVE"

PROBE_NAMES = (
    "head-missing",
    "upload-no-crc32",
    "allow-fence",
    "ipv6",
    "limit-counting",
    "write-and-abandon",
)

REDACTED = "[redacted]"
BUCKET_MARKER = "branchleft-gw-probe-"
EXIT_OK = 0
EXIT_FAILED = 1
EXIT_CONFIG = 2
EXIT_NOT_THROWAWAY = 3
EXIT_RUN_AGAIN = 4
MEASURED = tuple(name for name in PROBE_NAMES if name != "limit-counting")
# Codes a supplier sends when the answer was a fault, not a refusal of the request.
TRANSIENT_CODES = frozenset(
    {"InternalError", "ServiceUnavailable", "SlowDown", "RequestTimeout"}
)
IPV6_SCOPE = "from this machine (the run host, not the gateway host): "
LIST_PAGE_LIMIT = 1000
PREFLIGHT_PAGE_KEYS = 100
FENCE_BUCKET_ACTIONS = ("s3:ListBucket", "s3:ListBucketVersions")
FENCE_OBJECT_ACTIONS = ("s3:GetObject", "s3:PutObject", "s3:DeleteObject")
DEFAULT_DWELL_SECONDS = 300.0
POLL_SECONDS = 15.0
DEFAULT_ACK_SECONDS = 15.0
ABANDON_WINDOW_SECONDS = 30.0
ABANDON_POLL_SECONDS = 2.0
ACK_ATTEMPTS = 8
PART_BYTES = 5 * 1024 * 1024
MAX_BODY_BYTES = 32 * 1024 * 1024

_NAME = re.compile(r"\A[A-Z][A-Z0-9_]{0,63}\Z")
_LOCATION = re.compile(r"\A[a-z][a-z0-9-]{1,15}\Z")
_SECRET_KEY = re.compile(r"\A[A-Za-z0-9/+=]{16,128}\Z")
_CODE = re.compile(r"<Code>([A-Za-z0-9]{1,64})</Code>")
_KEY = re.compile(r"<Key>([^<]*)</Key>")
_TRUNCATED = re.compile(r"<IsTruncated>\s*true\s*</IsTruncated>", re.IGNORECASE)
_UPLOAD_ID = re.compile(r"<UploadId>([^<]{1,1024})</UploadId>")
_NEXT_TOKEN = re.compile(r"<NextContinuationToken>([^<]{1,1024})</NextContinuationToken>")
_LOCAL_NETWORK_ERRNO = frozenset(
    code
    for code in (
        getattr(errno, "ENETUNREACH", None),
        getattr(errno, "EHOSTUNREACH", None),
        getattr(errno, "EADDRNOTAVAIL", None),
        getattr(errno, "EAFNOSUPPORT", None),
        getattr(errno, "ENETDOWN", None),
    )
    if code is not None
)


class ConfigError(Exception):
    """The run cannot start. The message names options and variables, never values."""


class RunStopped(BaseException):
    """Raised inside a probe when the run is interrupted; not an Exception, so no probe swallows it."""


@dataclasses.dataclass(frozen=True)
class Credentials:
    key_id: str = dataclasses.field(repr=False)
    secret: str = dataclasses.field(repr=False)


@dataclasses.dataclass(frozen=True)
class Site:
    location: str
    endpoint: str = dataclasses.field(repr=False)
    bucket: str = dataclasses.field(repr=False)
    owner: Credentials
    fence: Credentials

    def sensitive(self) -> list[str]:
        return [
            self.endpoint,
            self.bucket,
            self.owner.key_id,
            self.owner.secret,
            self.fence.key_id,
            self.fence.secret,
        ]


@dataclasses.dataclass(frozen=True)
class Outcome:
    verdict: str
    reason: str
    answer: str = ""
    # What the two locations are compared on, where the answer also holds times.
    settled: str = ""

    @property
    def alike(self) -> str:
        return self.settled or self.answer


@dataclasses.dataclass(frozen=True)
class Comparison:
    probe: str
    verdict: str
    reason: str


@dataclasses.dataclass(frozen=True)
class Reply:
    status: int | None
    code: str = ""
    body: bytes = dataclasses.field(default=b"", repr=False)
    failure: str = ""

    @property
    def ok(self) -> bool:
        return self.status is not None and 200 <= self.status < 300

    def describe(self) -> str:
        if self.status is None:
            return f"no response ({self.failure or 'unknown'})"
        return f"{self.status} {self.code}".strip()

    def short(self) -> str:
        return str(self.status) if self.status is not None else self.failure or "none"


def inconclusive(reason: str, answer: str = "") -> Outcome:
    return Outcome(INCONCLUSIVE, reason, answer)


def refusal(reply: Reply) -> bool:
    """A definite answer that the request was refused. A timeout, a dropped connection,
    a 5xx or a throttle is not a refusal: it says nothing about the property probed."""
    return (
        reply.status is not None
        and 400 <= reply.status < 500
        and reply.status not in (408, 429)
    )


def _step_failure(step: str, reply: Reply) -> Outcome:
    if refusal(reply):
        return Outcome(FAIL, f"{step} was refused: {reply.describe()}", reply.short())
    return inconclusive(f"{step} was not answered: {reply.describe()}", reply.short())


class Redactor:
    """Replaces every sensitive value in text that is about to be shown."""

    def __init__(self, values: Sequence[str]) -> None:
        self._values = sorted({v for v in values if v}, key=len, reverse=True)

    def __call__(self, text: str) -> str:
        for value in self._values:
            text = text.replace(value, REDACTED)
        return text


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
        return None


_OPENER = urllib.request.build_opener(_NoRedirect())


class Wire:
    """Sends requests; the one place that touches the network (tests replace `rewrite`)."""

    def __init__(
        self,
        timeout: float = 60.0,
        rewrite: Callable[[str], str] | None = None,
    ) -> None:
        self.timeout = timeout
        self._rewrite = rewrite

    def target(self, url: str) -> str:
        return self._rewrite(url) if self._rewrite is not None else url

    def send(
        self,
        method: str,
        url: str,
        headers: Mapping[str, str],
        payload: bytes,
        timeout: float | None = None,
    ) -> Reply:
        data = payload if payload or method in ("PUT", "POST") else None
        request = urllib.request.Request(self.target(url), data=data, method=method)
        for name, value in headers.items():
            request.add_header(name, value)
        limit = self.timeout if timeout is None else timeout
        try:
            with _OPENER.open(request, timeout=limit) as response:
                return _reply(response.status, response.read(MAX_BODY_BYTES))
        except urllib.error.HTTPError as exc:
            return _reply(exc.code, exc.read(MAX_BODY_BYTES))
        except TimeoutError:
            return Reply(None, failure="timeout")
        except urllib.error.URLError as exc:
            if isinstance(exc.reason, (socket.timeout, TimeoutError)):
                return Reply(None, failure="timeout")
            return Reply(None, failure="unreachable")
        except (OSError, http.client.HTTPException):
            return Reply(None, failure="unreachable")

    def abandon(
        self, method: str, url: str, headers: Mapping[str, str], payload: bytes
    ) -> str | None:
        """Sends a whole request and closes the connection without reading the answer.

        Returns None when the request was sent, otherwise a short failure word."""
        parts = urllib.parse.urlsplit(self.target(url))
        host = parts.hostname or ""
        port = parts.port or (443 if parts.scheme == "https" else 80)
        path = parts.path + (f"?{parts.query}" if parts.query else "")
        lines = [f"{method} {path} HTTP/1.1"]
        sent = {name.lower(): value for name, value in headers.items()}
        sent["content-length"] = str(len(payload))
        sent["connection"] = "close"
        sent.setdefault("host", host)
        lines.extend(f"{name}: {value}" for name, value in sent.items())
        raw = ("\r\n".join(lines) + "\r\n\r\n").encode("latin-1") + payload
        try:
            sock = socket.create_connection((host, port), timeout=self.timeout)
            try:
                if parts.scheme == "https":
                    sock = ssl.create_default_context().wrap_socket(
                        sock, server_hostname=host
                    )
                sock.sendall(raw)
            finally:
                sock.close()
        except (OSError, ssl.SSLError):
            return "unreachable"
        return None


def _reply(status: int, body: bytes) -> Reply:
    match = _CODE.search(body.decode("utf-8", errors="replace"))
    return Reply(status, match.group(1) if match else "", body)


class Network:
    """Name lookups and IPv6 connections; replaced wholesale in tests."""

    def aaaa(self, host: str) -> list[str] | None:
        """The IPv6 addresses of host: [] when it publishes none, None when the lookup failed."""
        try:
            found = socket.getaddrinfo(host, 443, socket.AF_INET6, socket.SOCK_STREAM)
        except socket.gaierror as exc:
            return [] if exc.errno == getattr(socket, "EAI_NODATA", None) else None
        return sorted({str(item[4][0]) for item in found})

    def head_v6(
        self,
        host: str,
        address: str,
        path: str,
        headers: Mapping[str, str],
        timeout: float,
    ) -> Reply:
        try:
            raw = socket.create_connection((address, 443), timeout=timeout)
        except OSError as exc:
            if exc.errno in _LOCAL_NETWORK_ERRNO:
                return Reply(None, failure="no-route")
            if isinstance(exc, (socket.timeout, TimeoutError)):
                return Reply(None, failure="timeout")
            return Reply(None, failure="unreachable")
        try:
            wrapped = ssl.create_default_context().wrap_socket(
                raw, server_hostname=host
            )
            connection = http.client.HTTPSConnection(host, timeout=timeout)
            connection.sock = wrapped
            connection.request("HEAD", path, headers=dict(headers))
            response = connection.getresponse()
            response.read()
            status = response.status
            connection.close()
        except (OSError, ssl.SSLError, http.client.HTTPException):
            return Reply(None, failure="unreachable")
        return Reply(status)


class S3Client:
    """One identity (or none) talking to one location's bucket through the shared signer."""

    def __init__(
        self,
        site: Site,
        wire: Wire,
        credentials: Credentials | None,
        now: Callable[[], datetime.datetime],
    ) -> None:
        self.site = site
        self.wire = wire
        self.credentials = credentials
        self.now = now

    def prepare(
        self,
        method: str,
        key: str | None,
        query: dict[str, str] | None,
        payload: bytes,
        extra: dict[str, str] | None,
    ) -> tuple[str, dict[str, str]]:
        url = _shared.request_url(
            endpoint=self.site.endpoint, bucket=self.site.bucket, key=key, query=query
        )
        if self.credentials is None:
            return url, dict(extra or {})
        headers = _shared.build_headers(
            bucket=self.site.bucket,
            key=key,
            payload=payload,
            host=self.site.endpoint,
            region=self.site.location,
            access_key=self.credentials.key_id,
            secret_key=self.credentials.secret,
            now=self.now(),
            query=query,
            content_type="application/octet-stream" if payload else None,
            extra_headers=extra,
            method=method,
        )
        return url, headers

    def service_request(self) -> Reply:
        """GET on the service root (the bucket listing), which names the caller's project."""
        if self.credentials is None:
            raise ValueError("the service listing needs a key")
        host = self.site.endpoint
        headers = _shared.build_headers(
            bucket="",
            key=None,
            payload=b"",
            host=host,
            region=self.site.location,
            access_key=self.credentials.key_id,
            secret_key=self.credentials.secret,
            now=self.now(),
            method="GET",
        )
        return self.wire.send("GET", f"https://{host}/", headers, b"")

    def request(
        self,
        method: str,
        key: str | None = None,
        query: dict[str, str] | None = None,
        payload: bytes = b"",
        extra: dict[str, str] | None = None,
        timeout: float | None = None,
    ) -> Reply:
        url, headers = self.prepare(method, key, query, payload, extra)
        return self.wire.send(method, url, headers, payload, timeout)


@dataclasses.dataclass
class Context:
    site: Site
    wire: Wire
    network: Network
    owner: S3Client
    fence: S3Client
    anonymous: S3Client
    prefix: str
    clock: Callable[[], float]
    sleep: Callable[[float], None]
    dwell_seconds: float = DEFAULT_DWELL_SECONDS
    ack_seconds: float = DEFAULT_ACK_SECONDS
    abandon_window_seconds: float = ABANDON_WINDOW_SECONDS
    cleanup: list[tuple[str, Callable[[], bool]]] = dataclasses.field(
        default_factory=list
    )
    # Only a bucket this run's own create was answered for (or may have been) is removed.
    bucket_created: bool = False
    bucket_maybe: bool = False

    def key(self, *parts: str) -> str:
        return "/".join((self.prefix,) + parts)

    def forget_later(self, label: str, action: Callable[[], bool]) -> None:
        self.cleanup.append((label, action))

    def remove_later(self, client: S3Client, key: str) -> None:
        def action() -> bool:
            reply = client.request("DELETE", key)
            return reply.ok or reply.status == 404

        self.forget_later(key, action)


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _blob(label: str, size: int) -> bytes:
    seed = hashlib.sha256(label.encode()).digest()
    return (seed * (size // len(seed) + 1))[:size]


def crc32_headers(data: bytes) -> dict[str, str]:
    digest = base64.b64encode(struct.pack(">I", zlib.crc32(data) & 0xFFFFFFFF)).decode()
    return {"x-amz-checksum-crc32": digest, "x-amz-sdk-checksum-algorithm": "CRC32"}


def probe_head_missing(ctx: Context) -> Outcome:
    present, missing = (
        ctx.key("head", "present"),
        ctx.key("head", "missing", "never-written"),
    )
    written = ctx.owner.request("PUT", present, payload=_blob("head", 512))
    if not written.ok:
        return inconclusive(f"control write refused: {written.describe()}")
    ctx.remove_later(ctx.owner, present)
    listing = ctx.owner.request("GET", query={"list-type": "2", "prefix": ctx.prefix})
    if not listing.ok or present.encode() not in listing.body:
        return inconclusive(f"the key cannot list the bucket: {listing.describe()}")
    found = ctx.owner.request("HEAD", present)
    if found.status != 200:
        return inconclusive(f"control HEAD of a present object: {found.describe()}")
    absent = ctx.owner.request("HEAD", missing)
    answer = f"HEAD present=200; HEAD missing={absent.short()}"
    if absent.status == 404:
        return Outcome(
            PASS, "HEAD on a missing object is 404 with ListBucket held", answer
        )
    if absent.status == 403:
        return Outcome(
            FAIL, "HEAD on a missing object is 403 although ListBucket is held", answer
        )
    return inconclusive(f"HEAD on a missing object: {absent.describe()}", answer)


def _multipart(ctx: Context, key: str) -> tuple[Outcome | None, str]:
    """Returns (the outcome if a step did not succeed, the step reached)."""
    created = ctx.owner.request("POST", key, query={"uploads": ""})
    if not created.ok:
        return _step_failure("multipart create", created), "create"
    upload = _UPLOAD_ID.search(created.body.decode("utf-8", errors="replace"))
    if upload is None:
        return Outcome(FAIL, "multipart create answered with no upload id"), "create"
    upload_id = upload.group(1)
    state = {"open": True}

    def abort() -> bool:
        if not state["open"]:
            return True
        reply = ctx.owner.request("DELETE", key, query={"uploadId": upload_id})
        return reply.ok or reply.status == 404

    ctx.forget_later(f"{key} (multipart)", abort)
    parts = [_blob("part-1", PART_BYTES), _blob("part-2", 1024)]
    etags: list[str] = []
    for number, data in enumerate(parts, start=1):
        sent = ctx.owner.request(
            "PUT",
            key,
            query={"partNumber": str(number), "uploadId": upload_id},
            payload=data,
        )
        if not sent.ok:
            return _step_failure(f"multipart part {number}", sent), f"part {number}"
        etags.append(hashlib.md5(data).hexdigest())
    document = (
        "<CompleteMultipartUpload>"
        + "".join(
            f'<Part><PartNumber>{i}</PartNumber><ETag>"{tag}"</ETag></Part>'
            for i, tag in enumerate(etags, start=1)
        )
        + "</CompleteMultipartUpload>"
    ).encode()
    done = ctx.owner.request(
        "POST", key, query={"uploadId": upload_id}, payload=document
    )
    text = done.body.decode("utf-8", errors="replace")
    if not done.ok:
        return _step_failure("multipart complete", done), "complete"
    if "<Error" in text:
        named = _CODE.search(text)
        if named is not None and named.group(1) in TRANSIENT_CODES:
            return inconclusive(
                f"multipart complete answered with a fault: {named.group(1)}"
            ), "complete"
        code = named.group(1) if named is not None else "Error"
        return Outcome(FAIL, f"multipart complete answered with {code}"), "complete"
    state["open"] = False
    ctx.remove_later(ctx.owner, key)
    back = ctx.owner.request("GET", key)
    if not back.ok:
        return _step_failure("multipart read back", back), "read back"
    if _sha(back.body) != _sha(parts[0] + parts[1]):
        return Outcome(FAIL, "the multipart object read back differs"), "read back"
    return None, "complete"


def probe_upload_no_crc32(ctx: Context) -> Outcome:
    data = _blob("single", 4096)
    with_header = ctx.key("upload", "with-crc32")
    without = ctx.key("upload", "without-crc32")
    control = ctx.owner.request(
        "PUT", with_header, payload=data, extra=crc32_headers(data)
    )
    if control.ok:
        ctx.remove_later(ctx.owner, with_header)
    plain = ctx.owner.request("PUT", without, payload=data)
    if plain.ok:
        ctx.remove_later(ctx.owner, without)
    if not control.ok and not plain.ok:
        return inconclusive(
            f"no PUT was accepted either way: {control.describe()}, {plain.describe()}"
        )
    answer = f"PUT crc32={control.short()}; PUT plain={plain.short()}"
    if not plain.ok:
        if refusal(plain):
            return Outcome(
                FAIL,
                f"a PUT without the CRC32 header was refused: {plain.describe()}",
                answer,
            )
        return inconclusive(
            f"the plain PUT was not answered: {plain.describe()}", answer
        )
    back = ctx.owner.request("GET", without)
    if not back.ok:
        return inconclusive(
            f"the plain PUT could not be read back: {back.describe()}", answer
        )
    if _sha(back.body) != _sha(data):
        return Outcome(
            FAIL, "the plain PUT was stored with different bytes", answer
        )
    problem, reached = _multipart(ctx, ctx.key("upload", "multipart"))
    answer += f"; multipart reached={reached}"
    if problem is not None:
        return dataclasses.replace(problem, answer=answer)
    return Outcome(
        PASS, "a single PUT and a multipart upload both succeed without CRC32", answer
    )


def fence_policy(bucket: str, principal: str) -> str:
    # Shaped as the media buckets' policy is (shared-infra hetzner/mediaBuckets.ts):
    # bucket actions on the bucket's own ARN, object actions on `<bucket>/*`, never both.
    document = {
        "Version": "2012-10-17",
        "Statement": [
            {
                "Sid": "FenceKeyBucketActions",
                "Effect": "Allow",
                "Principal": {"AWS": [principal]},
                "Action": list(FENCE_BUCKET_ACTIONS),
                "Resource": f"arn:aws:s3:::{bucket}",
            },
            {
                "Sid": "FenceKeyObjectActions",
                "Effect": "Allow",
                "Principal": {"AWS": [principal]},
                "Action": list(FENCE_OBJECT_ACTIONS),
                "Resource": f"arn:aws:s3:::{bucket}/*",
            },
        ],
    }
    _policy.assert_enforceable(document)
    return json.dumps(document, separators=(",", ":"), sort_keys=True)


def fence_project_id(ctx: Context) -> str | None:
    answer = ctx.fence.service_request()
    if not answer.ok:
        return None
    owner = _shared.parse_owner_id(answer.body)
    if owner is None:
        return None
    digits = owner[1:] if owner[:1] in ("p", "P") else owner
    return digits if digits.isdigit() else None


def read_policy(ctx: Context) -> Reply:
    """GET of the bucket policy by the bucket's own key: 404 means there is none."""
    return ctx.owner.request("GET", None, query={"policy": ""})


def _canonical(value: object) -> object:
    """A policy in a form that ignores key order and one-versus-many wording."""
    if isinstance(value, dict):
        return {key: _canonical(item) for key, item in value.items()}
    items = value if isinstance(value, list) else [value]
    return sorted(
        (_canonical(item) if isinstance(item, dict) else item for item in items),
        key=lambda item: json.dumps(item, sort_keys=True),
    )


def remove_own_policy(ctx: Context, written: str) -> bool:
    """Deletes the bucket policy only if it is still the one this run wrote."""
    current = read_policy(ctx)
    if current.status == 404:
        return True
    if not current.ok:
        return False
    try:
        same = _canonical(json.loads(current.body)) == _canonical(json.loads(written))
    except ValueError:
        return False
    if not same:
        return False
    reply = ctx.owner.request("DELETE", None, query={"policy": ""})
    return reply.ok or reply.status == 404


def _runs(codes: Sequence[str]) -> list[str]:
    runs: list[str] = []
    for code, group in itertools.groupby(codes):
        count = sum(1 for _ in group)
        runs.append(f"{code} x{count}" if count > 1 else code)
    return runs


@dataclasses.dataclass
class _Ask:
    """One request the fence key is sent again until the Allow admits it or the wait ends."""

    name: str
    send: Callable[[], Reply]
    after: _Ask | None = None  # not asked until this one is admitted
    codes: list[str] = dataclasses.field(default_factory=list)
    last: Reply = dataclasses.field(
        default_factory=lambda: Reply(None, failure="not asked")
    )
    admitted_at: int | None = None  # seconds after the first PUT's admission
    asked_at: int = 0
    refused_each: bool = True

    @property
    def admitted(self) -> bool:
        return self.admitted_at is not None

    def ask(self, at: int) -> None:
        reply = self.send()
        self.asked_at = at
        self.last = reply
        self.codes.append(reply.describe())
        self.refused_each = self.refused_each and refusal(reply)
        if reply.ok and self.admitted_at is None:
            self.admitted_at = at

    def summary(self) -> str:
        """The codes in order, equal runs counted, then the admission or the wait that ran out."""
        if not self.codes:
            return "not asked"
        if self.admitted:
            when = "at once" if self.admitted_at == 0 else f"after {self.admitted_at}s"
            return ", ".join(_runs(self.codes[:-1]) + [f"{self.codes[-1]} {when}"])
        return ", ".join(_runs(self.codes) + [f"never in {self.asked_at}s"])

    def settled(self) -> str:
        """The last answer without a count or a time, which differ between two sound locations."""
        if not self.codes:
            return "not asked"
        return self.codes[-1] if self.admitted else f"{self.codes[-1]} never admitted"


def _ask_in_rounds(ctx: Context, asks: Sequence[_Ask], started: float) -> None:
    """Runs rounds. Each round asks every action not yet admitted, once, in order; then one
    POLL_SECONDS wait. Rounds stop when all are admitted or the one wait the actions share
    (dwell_seconds from started) has ended. An action that needs another waits for it."""
    pending = list(asks)
    while True:
        at = int(ctx.clock() - started)
        for ask in pending:
            if ask.after is None or ask.after.admitted:
                ask.ask(at)
        pending = [ask for ask in pending if not ask.admitted]
        if not pending or ctx.clock() - started >= ctx.dwell_seconds:
            return
        ctx.sleep(POLL_SECONDS)


def probe_allow_fence(ctx: Context) -> Outcome:
    control = ctx.key("fence", "control")
    seeded = ctx.owner.request("PUT", control, payload=_blob("fence", 256))
    if not seeded.ok:
        return inconclusive(
            f"control write by the bucket's own key refused: {seeded.describe()}"
        )
    ctx.remove_later(ctx.owner, control)
    baseline_key = ctx.key("fence", "baseline")
    before = ctx.fence.request("PUT", baseline_key, payload=_blob("baseline", 64))
    if before.ok:
        ctx.remove_later(ctx.owner, baseline_key)
        return inconclusive(
            "the fence key was admitted before any policy existed, so an Allow cannot be shown "
            "to be what admits it",
            "fence key admitted without a policy",
        )
    if before.status != 403:
        return inconclusive(f"fence key before any policy: {before.describe()}")
    project = fence_project_id(ctx)
    if project is None:
        return inconclusive(
            "the fence key's project could not be read from the service listing"
        )
    try:
        principal = _policy.key_principal(project, ctx.site.fence.key_id)
        document = fence_policy(ctx.site.bucket, principal)
    except _policy.PolicyInputError as exc:
        return inconclusive(f"the policy could not be built: {exc}")
    existing = read_policy(ctx)
    if existing.status != 404:
        return inconclusive(
            "a bucket policy is present or unreadable just before the write, so none was "
            f"written: {existing.describe()}"
        )
    applied = ctx.owner.request(
        "PUT", None, query={"policy": ""}, payload=document.encode(), extra=None
    )
    if not applied.ok:
        return inconclusive(f"the policy was not accepted: {applied.describe()}")
    admitted_key = ctx.key("fence", "by-fence-key")
    delete_key = ctx.key("fence", "delete-object")
    # Registered before the policy's removal, so it runs after it (the list runs in reverse):
    # the bucket's own key removes each object once the policy is gone. Where the probe's own
    # DELETE already removed one, its removal finds nothing (404) and counts as done.
    ctx.remove_later(ctx.owner, admitted_key)
    ctx.remove_later(ctx.owner, delete_key)
    ctx.forget_later("bucket policy", lambda: remove_own_policy(ctx, document))
    payload = _blob("fence-key", 128)
    started = ctx.clock()
    attempt = ctx.fence.request("PUT", admitted_key, payload=payload)
    while not attempt.ok and ctx.clock() - started < ctx.dwell_seconds:
        ctx.sleep(POLL_SECONDS)
        attempt = ctx.fence.request("PUT", admitted_key, payload=payload)
    waited = int(ctx.clock() - started)
    if not attempt.ok:
        answer = f"fence key PUT after {ctx.dwell_seconds:.0f}s: {attempt.short()}"
        if attempt.status == 403:
            return Outcome(
                FAIL, f"the Allow never admitted the named key ({waited}s)", answer
            )
        return inconclusive(f"the named key's PUT: {attempt.describe()}", answer)
    admitted_clock = ctx.clock()
    get = _Ask("GET", lambda: ctx.fence.request("GET", admitted_key))
    listed = _Ask(
        "LIST",
        lambda: ctx.fence.request("GET", query={"list-type": "2", "prefix": ctx.prefix}),
    )
    versions = _Ask(
        "LIST versions",
        lambda: ctx.fence.request("GET", query={"versions": "", "prefix": ctx.prefix}),
    )
    second = _Ask(
        "second PUT",
        lambda: ctx.fence.request("PUT", delete_key, payload=_blob("fence-delete", 64)),
    )
    deleted = _Ask(
        "DELETE", lambda: ctx.fence.request("DELETE", delete_key), after=second
    )
    asks = (get, listed, versions, second, deleted)
    _ask_in_rounds(ctx, asks, admitted_clock)
    # The first object is never deleted by the fence key, so these checks run on it at any time.
    checks = (
        ("unsigned GET", ctx.anonymous.request("GET", admitted_key)),
        ("unsigned LIST", ctx.anonymous.request("GET", query={"list-type": "2"})),
        ("bucket-project key GET", ctx.owner.request("GET", admitted_key)),
    )
    violations: list[str] = []
    failures: list[str] = []
    unknown: list[str] = []
    late: list[str] = []
    if get.admitted and _sha(get.last.body) != _sha(payload):
        violations.append("named key GET returned other bytes than were written")
    for label, reply in checks:
        if reply.ok:
            violations.append(f"{label} was admitted")
        elif not refusal(reply):
            unknown.append(f"{label} {reply.describe()}")
    for ask in asks:
        if ask.admitted:
            if ask.admitted_at:
                late.append(f"{ask.name} admitted after {ask.admitted_at}s")
        elif not ask.codes:
            unknown.append(f"{ask.name} was not asked: its object was never written")
        elif ask.refused_each:
            failures.append(
                f"the Allow never admitted {ask.name} in {ask.asked_at}s "
                f"(refused on all {len(ask.codes)} asks)"
            )
        else:
            unknown.append(
                f"{ask.name} not admitted in {ask.asked_at}s; "
                f"last answer {ask.last.describe()}"
            )
    answer = "; ".join(
        [f"fence PUT={attempt.short()}"]
        + [f"{ask.name}={ask.summary()}" for ask in asks]
        + [f"{label}={reply.short()}" for label, reply in checks]
    )
    settled = "; ".join(
        [f"fence PUT={attempt.short()}"]
        + [f"{ask.name}={ask.settled()}" for ask in asks]
        + [f"{label}={reply.short()}" for label, reply in checks]
    )
    if violations:
        return Outcome(
            FAIL,
            "the Allow fence is not exact: " + "; ".join(violations + failures),
            answer,
            settled,
        )
    if failures:
        return Outcome(FAIL, "; ".join(failures + unknown), answer, settled)
    if unknown:
        return Outcome(INCONCLUSIVE, "; ".join(unknown), answer, settled)
    late_text = "".join(f"; {item}" for item in late)
    return Outcome(
        PASS,
        "the Allow admits the named key and refuses the rest tried "
        f"(policy took ~{waited}s{late_text})",
        answer,
        settled,
    )


def _ipv6_outcome(ctx: Context) -> Outcome:
    base = ctx.owner.request("HEAD", None)
    if base.status != 200:
        return inconclusive(
            f"control HEAD of the bucket over the normal path: {base.describe()}"
        )
    addresses = ctx.network.aaaa(ctx.site.endpoint)
    if addresses is None:
        return inconclusive("the endpoint's IPv6 addresses could not be looked up")
    if not addresses:
        return Outcome(FAIL, "the endpoint publishes no IPv6 address", "no AAAA record")
    url, headers = ctx.owner.prepare("HEAD", None, None, b"", None)
    parts = urllib.parse.urlsplit(url)
    path = parts.path + (f"?{parts.query}" if parts.query else "")
    last = Reply(None, failure="unreachable")
    for address in addresses:
        last = ctx.network.head_v6(
            ctx.site.endpoint, address, path, headers, ctx.ack_seconds
        )
        if last.status is not None:
            break
    if last.status is not None and 200 <= last.status < 300:
        return Outcome(
            PASS, "a signed request reached the bucket over IPv6", "IPv6 HEAD 200"
        )
    if refusal(last):
        return Outcome(
            FAIL,
            f"over IPv6 the bucket refused the request: {last.describe()}",
            f"IPv6 HEAD {last.status}",
        )
    if last.status is not None:
        return inconclusive(
            f"over IPv6 the bucket answered {last.describe()}", f"IPv6 HEAD {last.status}"
        )
    if last.failure == "no-route":
        return inconclusive("this host has no IPv6 route, so the backend was not asked")
    return inconclusive(
        f"IPv6 connection failed ({last.failure}); host and backend not told apart"
    )


def probe_ipv6(ctx: Context) -> Outcome:
    outcome = _ipv6_outcome(ctx)
    return dataclasses.replace(outcome, reason=IPV6_SCOPE + outcome.reason)


def probe_limit_counting(ctx: Context) -> Outcome:
    del ctx
    return inconclusive(
        "not measured: telling a per-address limit from a per-/64 limit needs more than the "
        "limit's request rate from two source addresses in one /64 against two buckets"
    )


def _write_and_abandon_acks(ctx: Context) -> tuple[Outcome | None, str]:
    key = ctx.key("abandon", "ack", "object")
    ctx.remove_later(ctx.owner, key)
    stamps: list[str] = []
    payloads = [_blob(f"ack-{i}", 2048) for i in range(ACK_ATTEMPTS)]
    for data in payloads:
        reply = ctx.owner.request("PUT", key, payload=data, timeout=ctx.ack_seconds)
        stamps.append(reply.short())
    silent = [s for s in stamps if s in ("timeout", "unreachable")]
    refused = [
        s
        for s in stamps
        if s not in ("timeout", "unreachable") and not s.startswith("2")
    ]
    answer = f"acknowledged {ACK_ATTEMPTS - len(silent) - len(refused)}/{ACK_ATTEMPTS}"
    if refused:
        return inconclusive(
            f"writes were refused ({','.join(sorted(set(refused)))})", answer
        ), answer
    if silent:
        back = ctx.owner.request("GET", key)
        committed = "committed" if back.ok and back.body in payloads else "not seen"
        answer += f"; unanswered={len(silent)}; read back: {committed}"
        return (
            inconclusive(
                f"{len(silent)} of {ACK_ATTEMPTS} writes got no answer in "
                f"{ctx.ack_seconds:.0f}s (a timeout or a dropped connection); "
                f"read back shows the write {committed}",
                answer,
            ),
            answer,
        )
    return None, answer


def probe_write_and_abandon(ctx: Context) -> Outcome:
    early, answer = _write_and_abandon_acks(ctx)
    if early is not None:
        return early
    key = ctx.key("abandon", "dropped", "object")
    data = _blob("abandoned", 1024 * 1024)
    ctx.remove_later(ctx.owner, key)
    url, headers = ctx.owner.prepare("PUT", key, None, data, None)
    failure = ctx.wire.abandon("PUT", url, headers, data)
    if failure is not None:
        return inconclusive(f"the write could not be sent ({failure})", answer)
    started = ctx.clock()
    back = ctx.owner.request("GET", key)
    while back.status == 404 and ctx.clock() - started < ctx.abandon_window_seconds:
        ctx.sleep(ABANDON_POLL_SECONDS)
        back = ctx.owner.request("GET", key)
    if back.ok and _sha(back.body) == _sha(data):
        answer += "; abandoned write committed intact"
        return Outcome(
            PASS,
            "every write was answered and an abandoned write committed intact",
            answer,
        )
    if back.ok:
        answer += "; abandoned write committed damaged"
        return Outcome(
            FAIL, "an abandoned write left a partial or damaged object", answer
        )
    answer += f"; abandoned write not seen ({back.short()})"
    return inconclusive(
        f"the abandoned write was not visible within {ctx.abandon_window_seconds:.0f}s; "
        "a later commit cannot be ruled out",
        answer,
    )


PROBES: tuple[tuple[str, Callable[[Context], Outcome]], ...] = (
    ("head-missing", probe_head_missing),
    ("upload-no-crc32", probe_upload_no_crc32),
    ("allow-fence", probe_allow_fence),
    ("ipv6", probe_ipv6),
    ("limit-counting", probe_limit_counting),
    ("write-and-abandon", probe_write_and_abandon),
)


def run_probe(
    ctx: Context, fn: Callable[[Context], Outcome], redact: Redactor
) -> Outcome:
    try:
        return fn(ctx)
    except Exception as exc:  # noqa: BLE001 - a probe that raised has no verdict
        text = redact(f"{type(exc).__name__}: {exc}")[:160]
        return inconclusive(f"the probe stopped: {text}")


def run_cleanup(ctx: Context) -> tuple[int, list[str]]:
    removed, left = 0, []
    for label, action in reversed(ctx.cleanup):
        try:
            done = action()
        except Exception:  # noqa: BLE001 - a failed removal is reported, not raised
            done = False
        if done:
            removed += 1
        else:
            left.append(label)
    return removed, left


def preflight(ctx: Context) -> str | None:
    """Reads only. Returns why the bucket is not a clean throwaway, or None when it is."""
    policy = read_policy(ctx)
    if policy.ok:
        return "the bucket already has a bucket policy"
    if policy.status != 404:
        return f"the bucket policy could not be read ({policy.describe()})"
    listing = ctx.owner.request(
        "GET", query={"list-type": "2", "max-keys": str(PREFLIGHT_PAGE_KEYS)}
    )
    if not listing.ok:
        return f"the bucket could not be listed ({listing.describe()})"
    text = listing.body.decode("utf-8", errors="replace")
    inside = ctx.prefix + "/"
    foreign = [key for key in _KEY.findall(text) if not key.startswith(inside)]
    if foreign:
        return f"the bucket holds {len(foreign)} key(s) outside the probe prefix"
    if _TRUNCATED.search(text):
        return "the bucket holds more keys than one bounded page shows"
    return None


def run_site(
    ctx: Context, redact: Redactor
) -> tuple[dict[str, Outcome], tuple[int, list[str]]]:
    try:
        results = {name: run_probe(ctx, fn, redact) for name, fn in PROBES}
    except BaseException:
        run_cleanup(ctx)
        raise
    return results, run_cleanup(ctx)


def _interruptible_sleep(stop: threading.Event) -> Callable[[float], None]:
    def sleep(seconds: float) -> None:
        if stop.wait(seconds):
            raise RunStopped()

    return sleep


def bucket_name(run_id: str, role: str) -> str:
    """The name the run gives its own bucket. It carries the marker, so no other bucket fits."""
    return f"{BUCKET_MARKER}{run_id}-{role}"


def claim(ctx: Context) -> tuple[str, str]:
    """Makes the run's bucket if its name is free. Returns (state, why).

    The bucket is recorded as possibly made before the create is sent, so an interrupt
    or a lost answer during the create still leaves a name to check."""
    before = ctx.owner.request("HEAD", None)
    if before.status == 404:
        pass
    elif before.ok:
        return "taken", "a bucket with that name already exists"
    elif refusal(before):
        return "taken", (
            f"the name is not proven free (HEAD answered {before.describe()}: a bucket "
            "of that name may exist, or the key may not be allowed to check it)"
        )
    else:
        return "unanswered", f"the name could not be checked ({before.describe()})"
    ctx.bucket_maybe = True
    made = ctx.owner.request("PUT", None)
    if made.ok:
        ctx.bucket_created = True
        ctx.bucket_maybe = False
        return "made", ""
    if made.status == 409:
        ctx.bucket_maybe = False
        return "taken", "a bucket with that name already exists (created by someone else)"
    if refusal(made):
        ctx.bucket_maybe = False
        return "refused", f"the supplier refused to create the probe bucket ({made.describe()})"
    return "unanswered", f"the bucket creation was not answered ({made.describe()})"


def _failure(step: str, reply: Reply) -> tuple[str, str]:
    kind = "refused" if refusal(reply) else "unproven"
    return kind, f"{step} ({reply.describe()})"


def _all_keys(ctx: Context) -> tuple[list[str] | None, tuple[str, str]]:
    keys: list[str] = []
    token: str | None = None
    for _ in range(LIST_PAGE_LIMIT):
        query = {"list-type": "2", "max-keys": "1000"}
        if token is not None:
            query["continuation-token"] = token
        page = ctx.owner.request("GET", query=query)
        if not page.ok:
            return None, _failure("the bucket could not be listed", page)
        text = page.body.decode("utf-8", errors="replace")
        keys.extend(html.unescape(key) for key in _KEY.findall(text))
        if not _TRUNCATED.search(text):
            return keys, ("", "")
        found = _NEXT_TOKEN.search(text)
        if found is None:
            return None, ("unproven", "the listing could not be continued")
        token = html.unescape(found.group(1))
    return None, ("unproven", "the bucket holds more objects than the listing limit")


def _clear_made_bucket(ctx: Context) -> tuple[str, str]:
    """Empties and deletes a bucket whose create this run saw succeed, after a look that
    found the name free. Only objects under this run's prefix are removed: if anything
    else is there, nothing is deleted and the bucket is named."""
    policy = read_policy(ctx)
    if policy.ok:
        return "foreign", "a bucket policy this run did not write"
    if policy.status != 404:
        return _failure("the bucket policy could not be read", policy)
    keys, failed = _all_keys(ctx)
    if keys is None:
        return failed
    stranger = [key for key in keys if not key.startswith(ctx.prefix + "/")]
    if stranger:
        return "foreign", f"{len(stranger)} object(s) this run did not put there"
    for key in keys:
        reply = ctx.owner.request("DELETE", key)
        if not (reply.ok or reply.status == 404):
            return _failure("an object could not be deleted", reply)
    gone = ctx.owner.request("DELETE", None)
    if gone.ok or gone.status == 404:
        return "deleted", ""
    return _failure("the bucket was not deleted", gone)


def _look_at_maybe(ctx: Context) -> tuple[str, str]:
    """A bucket this run may have made but did not see made: looked at, never emptied."""
    look = ctx.owner.request("HEAD", None)
    if look.status == 404:
        return "absent", ""
    return "unproven", (
        f"HEAD answered {look.describe()}; it was not emptied or deleted"
    )


def teardown(contexts: Sequence[Context], settled: dict[str, tuple[str, str]]) -> None:
    """Settles each bucket this run may have made. Each result is written to settled as
    soon as it is known, so an interrupt partway leaves the rest unrecorded for naming."""
    for ctx in contexts:
        if not (ctx.bucket_created or ctx.bucket_maybe):
            settled[ctx.site.location] = ("untouched", "")
        elif ctx.bucket_created:
            settled[ctx.site.location] = _clear_made_bucket(ctx)
        else:
            settled[ctx.site.location] = _look_at_maybe(ctx)


def _describe(location: str, name: str, kind: str, text: str) -> tuple[str, str]:
    """One line for a bucket, and the leftover kind when that line names the bucket."""
    if kind == "deleted":
        return f"bucket {location}: created for this run and deleted", ""
    if kind == "absent":
        return f"bucket {location}: no bucket of that name is there now; none was left", ""
    if kind == "untouched":
        return f"bucket {location}: not made by this run; left untouched", ""
    if kind == "foreign":
        return (
            f"bucket {location}: NOT deleted; {name} holds {_line(text)}; check it in the console",
            "foreign",
        )
    if kind == "refused":
        return (
            f"bucket {location}: NOT deleted; delete {name} in the console ({_line(text)})",
            "refused",
        )
    return (
        f"bucket {location}: NOT confirmed absent; check {name} in the console and delete it "
        f"if it is there ({_line(text)})",
        "unproven",
    )


def settle_report(
    contexts: Sequence[Context], settled: Mapping[str, tuple[str, str]]
) -> tuple[list[str], list[tuple[str, str]]]:
    """The bucket lines, and (name, kind) for each bucket that is not proven gone.

    A bucket with no recorded result, which may exist, is named as unproven: an
    interrupt during the clean-up never reads as a clean one."""
    lines: list[str] = []
    leftovers: list[tuple[str, str]] = []
    for ctx in contexts:
        location, name = ctx.site.location, ctx.site.bucket
        if location in settled:
            kind, text = settled[location]
        elif ctx.bucket_created or ctx.bucket_maybe:
            kind, text = "unproven", "the clean-up was interrupted before it was checked"
        else:
            kind, text = "untouched", ""
        line, leftover = _describe(location, name, kind, text)
        lines.append(line)
        if leftover:
            leftovers.append((name, leftover))
    return lines, leftovers


def compare(probe: str, target: Outcome, control: Outcome) -> Comparison:
    if target.verdict == INCONCLUSIVE or control.verdict == INCONCLUSIVE:
        if target.verdict == control.verdict and target.reason == control.reason:
            return Comparison(
                probe, INCONCLUSIVE, f"same reason at both locations: {target.reason}"
            )
        return Comparison(
            probe,
            INCONCLUSIVE,
            f"target {target.verdict} ({target.reason}); control {control.verdict} ({control.reason})",
        )
    if target.alike == control.alike:
        return Comparison(
            probe,
            INCONCLUSIVE,
            f"both locations answered the same way ({target.alike}); the probe did not tell "
            "them apart, so each location's own line stands alone",
        )
    return Comparison(
        probe,
        target.verdict,
        f"{target.reason}; the control answered differently: {control.verdict} ({control.alike})",
    )


def _line(text: str) -> str:
    return " ".join(text.split())


def render(
    target: str,
    control: str,
    target_results: Mapping[str, Outcome],
    control_results: Mapping[str, Outcome],
    cleanups: Mapping[str, tuple[int, list[str]]],
) -> list[str]:
    lines: list[str] = []
    for location, results in ((target, target_results), (control, control_results)):
        for name in PROBE_NAMES:
            outcome = results[name]
            tail = f" [{outcome.answer}]" if outcome.answer else ""
            lines.append(
                _line(f"{location} {name} {outcome.verdict}: {outcome.reason}{tail}")
            )
    for name in PROBE_NAMES:
        verdict = compare(name, target_results[name], control_results[name])
        lines.append(_line(f"compare {name} {verdict.verdict}: {verdict.reason}"))
    for location, (removed, left) in cleanups.items():
        tail = "" if not left else " left behind: " + ", ".join(left)
        lines.append(
            _line(
                f"cleanup {location}: removed {removed}, not removed {len(left)}{tail}"
            )
        )
    return lines


def verdict(
    results: Mapping[str, Mapping[str, Outcome]] | None,
    leftovers: Sequence[tuple[str, str]],
    interrupted: bool,
    refused: tuple[int, str] | None,
) -> tuple[int, str]:
    """The last line of every run: exactly one of the three phrases, and its exit code."""
    failed_buckets = [name for name, kind in leftovers if kind in ("foreign", "refused")]
    if failed_buckets:
        return EXIT_FAILED, (
            "something failed: bucket left behind: " + ", ".join(failed_buckets)
            + "; check it in the console and delete it"
        )
    to_check = [name for name, kind in leftovers if kind == "unproven"]
    if to_check:
        return EXIT_RUN_AGAIN, (
            "run it again: check in the console, delete it if it is there, then run again: "
            + ", ".join(to_check)
        )
    if refused is not None:
        return refused
    if results is None or interrupted:
        return EXIT_RUN_AGAIN, "run it again: the run was interrupted; no bucket was left"
    failed = [
        f"{loc} {name} FAIL"
        for loc, found in results.items()
        for name in MEASURED
        if found[name].verdict == FAIL
    ]
    if failed:
        return EXIT_FAILED, "something failed: " + "; ".join(failed)
    unknown = [
        f"{loc} {name} INCONCLUSIVE"
        for loc, found in results.items()
        for name in MEASURED
        if found[name].verdict == INCONCLUSIVE
    ]
    if unknown:
        return EXIT_RUN_AGAIN, "run it again: " + "; ".join(unknown)
    return EXIT_OK, (
        "all proven: the five measured probes PASS at both locations; "
        "limit-counting is not measured by this program"
    )


@dataclasses.dataclass(frozen=True)
class SiteNames:
    endpoint: str
    location: str


def _env(environ: Mapping[str, str], option: str, name: str) -> str:
    if not _NAME.match(name):
        raise ConfigError(
            f"{option} must name an environment variable (capital letters, digits, underscore)"
        )
    value = environ.get(name, "")
    if not value:
        raise ConfigError(f"the variable named by {option} is not set")
    return value


def endpoint_host(raw: str) -> str:
    if "//" in raw:
        parts = urllib.parse.urlsplit(raw)
        if parts.scheme != "https" or not parts.netloc:
            raise ConfigError("an endpoint must be a bare host name or an https URL")
        raw = parts.netloc
    host = raw.strip("/")
    if not re.match(r"\A[A-Za-z0-9.-]{3,253}\Z", host):
        raise ConfigError("an endpoint must be a bare host name or an https URL")
    return host


def read_site(
    environ: Mapping[str, str],
    prefix: str,
    names: SiteNames,
    owner: tuple[str, str],
    fence: tuple[str, str],
    bucket: str,
) -> Site:
    location = _env(environ, f"--{prefix}-location-env", names.location)
    if not _LOCATION.match(location):
        raise ConfigError(
            f"the value of --{prefix}-location-env is not a location name"
        )
    try:
        _policy.validate_bucket_name(bucket)
    except _policy.PolicyInputError:
        raise ConfigError("the run could not name its bucket") from None
    credentials = []
    for label, (id_name, secret_name) in (("owner", owner), ("fence", fence)):
        key_id = _env(environ, f"--{label}-key-id-env", id_name)
        secret = _env(environ, f"--{label}-secret-env", secret_name)
        if not re.match(r"\A[A-Za-z0-9]{16,64}\Z", key_id):
            raise ConfigError(
                f"the value of --{label}-key-id-env is not an access key id"
            )
        if not _SECRET_KEY.match(secret):
            raise ConfigError(
                f"the value of --{label}-secret-env does not look like a secret key"
            )
        credentials.append(Credentials(key_id, secret))
    if credentials[0].key_id == credentials[1].key_id:
        raise ConfigError("the owner key and the fence key are the same key")
    return Site(
        location=location,
        endpoint=endpoint_host(
            _env(environ, f"--{prefix}-endpoint-env", names.endpoint)
        ),
        bucket=bucket,
        owner=credentials[0],
        fence=credentials[1],
    )


def build_context(
    site: Site,
    wire: Wire,
    network: Network,
    run_id: str,
    dwell: float,
    ack: float,
    clock: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] = time.sleep,
) -> Context:
    def now() -> datetime.datetime:
        # datetime.UTC needs 3.11; the shebang interpreter can be 3.9
        return datetime.datetime.now(datetime.timezone.utc)  # noqa: UP017

    return Context(
        site=site,
        wire=wire,
        network=network,
        owner=S3Client(site, wire, site.owner, now),
        fence=S3Client(site, wire, site.fence, now),
        anonymous=S3Client(site, wire, None, now),
        prefix=f"gw-probe-{run_id}",
        clock=clock,
        sleep=sleep,
        dwell_seconds=dwell,
        ack_seconds=ack,
    )


def parse_args(argv: Sequence[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Run the gateway's storage probes at a location and a control. "
        "Every option takes the NAME of an environment variable, never a value. "
        "The run makes its own two buckets and deletes them."
    )
    for side in ("target", "control"):
        for what in ("endpoint", "location"):
            parser.add_argument(f"--{side}-{what}-env", required=True, metavar="NAME")
    for who in ("owner", "fence"):
        parser.add_argument(f"--{who}-key-id-env", required=True, metavar="NAME")
        parser.add_argument(f"--{who}-secret-env", required=True, metavar="NAME")
    parser.add_argument("--dwell-seconds", type=float, default=DEFAULT_DWELL_SECONDS)
    parser.add_argument("--ack-seconds", type=float, default=DEFAULT_ACK_SECONDS)
    return parser.parse_args(list(argv))


def main(
    argv: Sequence[str] | None = None,
    environ: Mapping[str, str] | None = None,
    out: TextIO | None = None,
    err: TextIO | None = None,
    wire_for: Callable[[Site], Wire] | None = None,
    network: Network | None = None,
    clock: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] | None = None,
    run_id: str | None = None,
) -> int:
    out = out or sys.stdout
    err = err or sys.stderr
    args = parse_args(sys.argv[1:] if argv is None else argv)
    env = os.environ if environ is None else environ
    owner = (args.owner_key_id_env, args.owner_secret_env)
    fence = (args.fence_key_id_env, args.fence_secret_env)
    run_id = run_id or secrets.token_hex(4)
    stop = threading.Event()
    pause = sleep if sleep is not None else _interruptible_sleep(stop)
    try:
        sites = [
            read_site(
                env,
                side,
                SiteNames(
                    getattr(args, f"{side}_endpoint_env"),
                    getattr(args, f"{side}_location_env"),
                ),
                owner,
                fence,
                bucket_name(run_id, side),
            )
            for side in ("target", "control")
        ]
        if sites[0].endpoint == sites[1].endpoint:
            raise ConfigError("the target and the control name the same endpoint")
        if sites[0].location == sites[1].location:
            raise ConfigError("the target and the control name the same location")
    except ConfigError as exc:
        print(f"refused: {exc}", file=err)
        print("run it again: nothing was started; fix the value named above", file=out)
        return EXIT_CONFIG
    redact = Redactor([v for site in sites for v in site.sensitive()])
    contexts = [
        build_context(
            site,
            wire_for(site) if wire_for is not None else Wire(),
            network or Network(),
            run_id,
            args.dwell_seconds,
            args.ack_seconds,
            clock,
            pause,
        )
        for site in sites
    ]
    target, control = sites[0].location, sites[1].location
    print(f"run {run_id} target={target} control={control}", file=out)
    results: dict[str, dict[str, Outcome]] | None = None
    cleanups: dict[str, tuple[int, list[str]]] = {}
    refused: tuple[int, str] | None = None
    interrupted = False
    settled: dict[str, tuple[str, str]] = {}
    lines: list[str] = []
    try:
        for ctx in contexts:
            state, why = claim(ctx)
            if state == "made":
                continue
            print(f"refused: {ctx.site.location}: {why}; nothing else was made", file=err)
            if state == "refused":
                refused = (EXIT_FAILED, f"something failed: {why}")
            elif state == "unanswered":
                refused = (
                    EXIT_RUN_AGAIN,
                    f"run it again: {why}; check {ctx.site.bucket} in the console",
                )
            else:
                refused = (EXIT_NOT_THROWAWAY, f"run it again: {why}")
            break
        if refused is None:
            problems = [
                (ctx.site.location, reason)
                for ctx in contexts
                if (reason := preflight(ctx)) is not None
            ]
            for ctx in contexts:
                if any(loc == ctx.site.location for loc, _ in problems):
                    # Not proven ours: looked at at the end, never emptied.
                    ctx.bucket_created = False
                    ctx.bucket_maybe = True
            for location, reason in problems:
                print(
                    f"refused: {location}: {redact(reason)}; nothing was written",
                    file=err,
                )
            if problems:
                refused = (
                    EXIT_NOT_THROWAWAY,
                    "run it again: a new bucket was not clean; nothing was written",
                )
        if refused is None:
            for site in sites:
                print(f"started {site.location}", file=err)
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                try:
                    finished = list(
                        pool.map(lambda ctx: run_site(ctx, redact), contexts)
                    )
                except (KeyboardInterrupt, RunStopped):
                    stop.set()
                    raise
            results = {
                target: finished[0][0],
                control: finished[1][0],
            }
            cleanups = {target: finished[0][1], control: finished[1][1]}
    except (KeyboardInterrupt, RunStopped):
        stop.set()
        interrupted = True
    finally:
        stop.set()
        try:
            teardown(contexts, settled)
        except (KeyboardInterrupt, RunStopped):
            pass
    bucket_lines, leftovers = settle_report(contexts, settled)
    if results is not None:
        lines = render(target, control, results[target], results[control], cleanups)
    for line in lines:
        print(redact(line), file=out)
    for line in bucket_lines:
        print(line, file=out)
    code, last = verdict(results, leftovers, interrupted, refused)
    print(last, file=out)
    return code


if __name__ == "__main__":
    def _on_term(signum: int, frame: object) -> None:
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, _on_term)
    sys.exit(main())

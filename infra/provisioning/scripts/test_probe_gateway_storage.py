"""Tests for the gateway storage probes.

Every probe runs against an in-process fake S3 server whose behaviour is set
per location. The fake knows the keys only by id, so these tests prove what
the probe asks and how it reads the answers, never what the real backend does.
"""

from __future__ import annotations

import ast
import contextlib
import dataclasses
import datetime
import hashlib
import http.server
import importlib.util
import io
import json
import pathlib
import re
import sys
import threading
import time
import unittest
import urllib.parse
from unittest import mock

_HERE = pathlib.Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location(
    "probe_gateway_storage", _HERE / "probe-gateway-storage.py"
)
assert _spec is not None and _spec.loader is not None
probe = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = probe
_spec.loader.exec_module(probe)

OWNER_ID, OWNER_SECRET = "OWNERKEYID00000000A", "ownerSecretValue0123456789abcdef"
FENCE_ID, FENCE_SECRET = "FENCEKEYID00000000B", "fenceSecretValue0123456789abcdef"
NBG1_HOST, FSN1_HOST = "nbg1.storage.example.invalid", "fsn1.storage.example.invalid"
RUN_ID = "test0001"
NBG1_BUCKET = f"branchleft-gw-probe-{RUN_ID}-target"
FSN1_BUCKET = f"branchleft-gw-probe-{RUN_ID}-control"
OWNER_PROJECT, FENCE_PROJECT = "1111", "4242"
XML_ERROR = "<Error><Code>{}</Code></Error>"


@dataclasses.dataclass
class Behaviour:
    head_missing_status: int = 404
    reject_without_crc32: bool = False
    reject_multipart_at: str = ""
    fence_leaks_without_policy: bool = False
    policy_lag: int = 0
    policy_ignored: bool = False
    bucket_project_reads: bool = False
    anonymous_reads: bool = False
    ack_delay: float = 0.0
    truncate_matching: str = ""
    unknown_keys: bool = False
    policy_unreadable: bool = False
    create_refused: bool = False
    create_conflict: bool = False
    delete_refused: bool = False
    delete_unavailable: bool = False
    create_unanswered_after_creating: bool = False
    foreign_after_create: bool = False
    unavailable_at: str = ""
    complete_internal: bool = False
    # Per fence action ("GET", "LIST", "LIST versions", "DELETE"): refused this many asks
    # before the Allow admits it, or never admitted at all.
    fence_refusals: dict[str, int] = dataclasses.field(default_factory=dict)
    fence_never: frozenset[str] = frozenset()
    # The fence key's PUT of the object kept for the DELETE: refused this many times.
    fence_second_put_refusals: int = 0


FOREIGN_POLICY = {
    "Version": "2012-10-17",
    "Statement": [
        {
            "Sid": "ProductionFence",
            "Effect": "Allow",
            "Principal": {"AWS": ["arn:aws:iam:::user/p9999:PRODUCTIONKEY0000000"]},
            "Action": ["s3:GetObject"],
            "Resource": ["arn:aws:s3:::somewhere/*"],
        }
    ],
}


class FakeState:
    def __init__(self, bucket: str, behaviour: Behaviour) -> None:
        self.bucket = bucket
        self.exists = False
        self.behaviour = behaviour
        self.objects: dict[str, bytes] = {}
        self.writer: dict[str, str] = {}
        self.policy: dict | None = None
        self.fence_since_policy = 0
        self.fence_asks: dict[str, int] = {}
        self.uploads: dict[str, dict[int, bytes]] = {}
        self.seen_bytes: list[bytes] = []
        self.writes: list[str] = []
        self.lock = threading.Lock()


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server: FakeServer

    def log_message(self, *args: object) -> None:
        return

    def who(self) -> str | None:
        auth = self.headers.get("Authorization", "")
        found = re.search(r"Credential=([A-Za-z0-9]+)/", auth)
        if not found:
            return "anonymous"
        if self.server.state.behaviour.unknown_keys:
            return None
        return {OWNER_ID: "owner", FENCE_ID: "fence"}.get(found.group(1))

    def reply(self, status: int, body: bytes = b"") -> None:
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            try:
                self.wfile.write(body)
            except OSError:
                pass

    def error(self, status: int, code: str) -> None:
        self.reply(status, XML_ERROR.format(code).encode())

    def admitted(self, who: str, key: str | None, query: dict[str, list[str]]) -> bool:
        state = self.server.state
        if who == "owner":
            if key and state.writer.get(key) == "fence":
                return state.behaviour.bucket_project_reads or self.command in (
                    "DELETE",
                    "PUT",
                )
            return True
        if who == "fence":
            if state.policy is not None and not state.behaviour.policy_ignored:
                state.fence_since_policy += 1
                if key is not None:
                    action = self.command
                else:
                    action = "LIST versions" if "versions" in query else "LIST"
                state.fence_asks[action] = state.fence_asks.get(action, 0) + 1
                if action in state.behaviour.fence_never:
                    return False
                if self.command == "PUT" and key and "delete-object" in key:
                    asks = state.fence_asks.get("second PUT", 0) + 1
                    state.fence_asks["second PUT"] = asks
                    if asks <= state.behaviour.fence_second_put_refusals:
                        return False
                return (
                    state.fence_since_policy > state.behaviour.policy_lag
                    and state.fence_asks[action]
                    > state.behaviour.fence_refusals.get(action, 0)
                )
            return state.behaviour.fence_leaks_without_policy
        return state.behaviour.anonymous_reads

    def handle_any(self) -> None:
        state = self.server.state
        length = int(self.headers.get("Content-Length", "0") or 0)
        body = self.rfile.read(length) if length else b""
        with state.lock:
            state.seen_bytes.append(
                str(self.headers).encode() + self.path.encode() + body
            )
            if self.command in ("PUT", "POST", "DELETE"):
                state.writes.append(f"{self.command} {self.path}")
        parts = urllib.parse.urlsplit(self.path)
        query = urllib.parse.parse_qs(parts.query, keep_blank_values=True)
        segments = parts.path.lstrip("/").split("/", 1)
        bucket, key = segments[0], (segments[1] if len(segments) > 1 else None)
        who = self.who()
        if who is None:
            return self.error(403, "InvalidAccessKeyId")
        if parts.path == "/":
            if who == "anonymous":
                return self.error(403, "AccessDenied")
            project = OWNER_PROJECT if who == "owner" else FENCE_PROJECT
            return self.reply(
                200,
                f"<ListAllMyBucketsResult><Owner><ID>p{project}</ID></Owner></ListAllMyBucketsResult>".encode(),
            )
        if bucket == state.bucket and key is None and not query and self.command in (
            "PUT",
            "HEAD",
            "DELETE",
        ):
            return self.bucket_lifecycle(who)
        if bucket != state.bucket or not state.exists:
            return self.error(404, "NoSuchBucket")
        if "policy" in query:
            if who != "owner":
                return self.error(403, "AccessDenied")
            with state.lock:
                if self.command == "GET":
                    if state.behaviour.policy_unreadable:
                        return self.error(403, "AccessDenied")
                    if state.policy is None:
                        return self.error(404, "NoSuchBucketPolicy")
                    return self.reply(200, json.dumps(state.policy).encode())
                if self.command == "PUT":
                    state.policy = json.loads(body)
                    state.fence_since_policy = 0
                    return self.reply(204)
                state.policy = None
            return self.reply(204)
        if (
            body
            and self.headers.get("x-amz-content-sha256")
            != hashlib.sha256(body).hexdigest()
        ):
            return self.error(400, "XAmzContentSHA256Mismatch")
        if not self.admitted(who, key, query):
            return self.error(403, "AccessDenied")
        if key is None:
            return self.bucket_level(query)
        return self.object_level(who, key, query, body)

    def bucket_lifecycle(self, who: str) -> None:
        state, behaviour = self.server.state, self.server.state.behaviour
        with state.lock:
            if self.command == "HEAD":
                return self.reply(200 if state.exists else 404)
            if who != "owner":
                return self.error(403, "AccessDenied")
            if self.command == "PUT":
                if behaviour.create_refused:
                    return self.error(403, "AccessDenied")
                if state.exists or behaviour.create_conflict:
                    return self.error(409, "BucketAlreadyOwnedByYou")
                state.exists = True
                if behaviour.foreign_after_create or behaviour.create_unanswered_after_creating:
                    state.objects["precious/customer.jpg"] = b"keep"
                if behaviour.create_unanswered_after_creating:
                    return self.error(503, "ServiceUnavailable")
                return self.reply(200)
            if not state.exists:
                return self.error(404, "NoSuchBucket")
            if behaviour.delete_refused:
                return self.error(403, "AccessDenied")
            if behaviour.delete_unavailable:
                return self.error(503, "ServiceUnavailable")
            if state.objects or state.policy is not None:
                return self.error(409, "BucketNotEmpty")
            state.exists = False
            return self.reply(204)

    def bucket_level(self, query: dict[str, list[str]]) -> None:
        state = self.server.state
        if self.command == "HEAD":
            return self.reply(200)
        prefix = query.get("prefix", [""])[0]
        limit = int(query.get("max-keys", ["1000"])[0])
        every = sorted(k for k in state.objects if k.startswith(prefix))
        keys = every[:limit]
        document = "<ListBucketResult>" + "".join(
            f"<Contents><Key>{k}</Key></Contents>" for k in keys
        )
        truncated = "true" if len(every) > limit else "false"
        document += f"<IsTruncated>{truncated}</IsTruncated>"
        return self.reply(200, (document + "</ListBucketResult>").encode())

    def step(self, query: dict[str, list[str]]) -> str:
        if "uploads" in query and self.command == "POST":
            return "create"
        if "partNumber" in query:
            return "part"
        if "uploadId" in query and self.command == "POST":
            return "complete"
        if self.command == "PUT" and "x-amz-checksum-crc32" not in {
            name.lower() for name in self.headers
        }:
            return "plain"
        return ""

    def object_level(
        self, who: str, key: str, query: dict[str, list[str]], body: bytes
    ) -> None:
        state, behaviour = self.server.state, self.server.state.behaviour
        step = self.step(query)
        if behaviour.unavailable_at and step == behaviour.unavailable_at:
            return self.error(503, "ServiceUnavailable")
        if "uploads" in query and self.command == "POST":
            if behaviour.reject_multipart_at == "create":
                return self.error(400, "InvalidRequest")
            with state.lock:
                upload = f"upload-{len(state.uploads) + 1}"
                state.uploads[upload] = {}
            return self.reply(
                200,
                f"<InitiateMultipartUploadResult><UploadId>{upload}</UploadId></InitiateMultipartUploadResult>".encode(),
            )
        if "partNumber" in query:
            if behaviour.reject_multipart_at == "part":
                return self.error(400, "InvalidRequest")
            with state.lock:
                state.uploads[query["uploadId"][0]][int(query["partNumber"][0])] = body
            return self.reply(200)
        if "uploadId" in query and self.command == "POST":
            if behaviour.reject_multipart_at == "complete":
                return self.error(400, "InvalidPart")
            if behaviour.complete_internal:
                return self.reply(200, XML_ERROR.format("InternalError").encode())
            with state.lock:
                pieces = state.uploads.pop(query["uploadId"][0])
                state.objects[key] = b"".join(pieces[n] for n in sorted(pieces))
                state.writer[key] = who
            return self.reply(200, b"<CompleteMultipartUploadResult/>")
        if "uploadId" in query and self.command == "DELETE":
            state.uploads.pop(query["uploadId"][0], None)
            return self.reply(204)
        if self.command == "PUT":
            if behaviour.reject_without_crc32 and "x-amz-checksum-crc32" not in {
                name.lower() for name in self.headers
            }:
                return self.error(400, "InvalidRequest")
            stored = (
                body[: len(body) // 2]
                if behaviour.truncate_matching and behaviour.truncate_matching in key
                else body
            )
            with state.lock:
                state.objects[key] = stored
                state.writer[key] = who
            if behaviour.ack_delay and "/ack/" in key:
                time.sleep(behaviour.ack_delay)
            return self.reply(200)
        if self.command == "DELETE":
            with state.lock:
                state.objects.pop(key, None)
                state.writer.pop(key, None)
            return self.reply(204)
        if key not in state.objects:
            status = behaviour.head_missing_status if self.command == "HEAD" else 404
            return self.error(status, "NoSuchKey")
        return self.reply(200, state.objects[key])

    do_GET = do_PUT = do_POST = do_DELETE = do_HEAD = handle_any


class FakeServer(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, state: FakeState) -> None:
        super().__init__(("127.0.0.1", 0), Handler)
        self.state = state

    def handle_error(self, request: object, client_address: object) -> None:
        return


class FakeTime:
    def __init__(self) -> None:
        self.now = 0.0
        self.lock = threading.Lock()

    def clock(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        with self.lock:
            self.now += seconds
        time.sleep(0.01)


class StubNetwork(probe.Network):
    def __init__(self, addresses: list[str], reply: probe.Reply) -> None:
        self.addresses = addresses
        self.reply = reply

    def aaaa(self, host: str) -> list[str]:
        return list(self.addresses)

    def head_v6(self, host, address, path, headers, timeout):  # type: ignore[no-untyped-def]
        return self.reply


V6_OK = StubNetwork(["2001:db8::1"], probe.Reply(200))


class SilentAbandonWire(probe.Wire):
    def abandon(self, method, url, headers, payload):  # type: ignore[no-untyped-def]
        return None


class Fakes:
    """One fake server per location, started and stopped with the test."""

    def __init__(
        self, test: unittest.TestCase, nbg1: Behaviour, fsn1: Behaviour | None = None
    ) -> None:
        self.states = {
            "nbg1": FakeState(NBG1_BUCKET, nbg1),
            "fsn1": FakeState(
                FSN1_BUCKET, fsn1 if fsn1 is not None else dataclasses.replace(nbg1)
            ),
        }
        self.servers = {name: FakeServer(state) for name, state in self.states.items()}
        for server in self.servers.values():
            thread = threading.Thread(
                target=server.serve_forever, args=(0.01,), daemon=True
            )
            thread.start()
            test.addCleanup(self._stop, server)
        self.hosts = {"nbg1": NBG1_HOST, "fsn1": FSN1_HOST}
        self.time = FakeTime()

    @staticmethod
    def _stop(server: FakeServer) -> None:
        server.shutdown()
        server.server_close()

    def site(self, location: str) -> probe.Site:
        bucket = NBG1_BUCKET if location == "nbg1" else FSN1_BUCKET
        return probe.Site(
            location,
            self.hosts[location],
            bucket,
            probe.Credentials(OWNER_ID, OWNER_SECRET),
            probe.Credentials(FENCE_ID, FENCE_SECRET),
        )

    def wire(self, location: str, wire_class: type = probe.Wire) -> probe.Wire:
        port = self.servers[location].server_address[1]
        host = self.hosts[location]
        return wire_class(
            timeout=5.0,
            rewrite=lambda url: url.replace(
                f"https://{host}", f"http://127.0.0.1:{port}"
            ),
        )

    def context(
        self,
        location: str = "nbg1",
        network: probe.Network | None = None,
        wire_class: type = probe.Wire,
        dwell: float = 60.0,
        ack: float = 0.3,
    ) -> probe.Context:
        self.states[location].exists = True
        ctx = probe.build_context(
            self.site(location),
            self.wire(location, wire_class),
            network or V6_OK,
            "test0001",
            dwell,
            ack,
            self.time.clock,
            self.time.sleep,
        )
        ctx.abandon_window_seconds = 10.0
        return ctx


def fake_env() -> dict[str, str]:
    return {
        "T_ENDPOINT": NBG1_HOST,
        "T_LOCATION": "nbg1",
        "C_ENDPOINT": FSN1_HOST,
        "C_LOCATION": "fsn1",
        "O_ID": OWNER_ID,
        "O_SECRET": OWNER_SECRET,
        "F_ID": FENCE_ID,
        "F_SECRET": FENCE_SECRET,
    }


ARGV = [
    "--target-endpoint-env", "T_ENDPOINT",
    "--target-location-env", "T_LOCATION",
    "--control-endpoint-env", "C_ENDPOINT",
    "--control-location-env", "C_LOCATION",
    "--owner-key-id-env", "O_ID",
    "--owner-secret-env", "O_SECRET",
    "--fence-key-id-env", "F_ID",
    "--fence-secret-env", "F_SECRET",
    "--dwell-seconds", "60",
    "--ack-seconds", "0.3",
]  # fmt: skip


def run_main(
    test: unittest.TestCase, fakes: Fakes, env: dict[str, str] | None = None, argv=None
):  # type: ignore[no-untyped-def]
    out, err = io.StringIO(), io.StringIO()
    by_host = {fakes.hosts[loc]: loc for loc in fakes.hosts}
    code = probe.main(
        argv if argv is not None else ARGV,
        env if env is not None else fake_env(),
        out,
        err,
        lambda site: fakes.wire(by_host[site.endpoint]),
        V6_OK,
        fakes.time.clock,
        fakes.time.sleep,
        run_id=RUN_ID,
    )
    return code, out.getvalue(), err.getvalue()


def verdict_of(lines: list[str], prefix: str) -> str:
    matching = [line for line in lines if line.startswith(prefix + " ")]
    test_line = matching[0]
    return test_line[len(prefix) + 1 :].split(":", 1)[0].split()[-1]


class HeadMissingTests(unittest.TestCase):
    def test_404_with_listbucket_passes(self) -> None:
        outcome = probe.probe_head_missing(Fakes(self, Behaviour()).context())
        self.assertEqual(outcome.verdict, probe.PASS)
        self.assertEqual(outcome.answer, "HEAD present=200; HEAD missing=404")

    def test_403_fails(self) -> None:
        outcome = probe.probe_head_missing(
            Fakes(self, Behaviour(head_missing_status=403)).context()
        )
        self.assertEqual(outcome.verdict, probe.FAIL)

    def test_a_refused_control_write_is_inconclusive_not_a_pass(self) -> None:
        outcome = probe.probe_head_missing(
            Fakes(self, Behaviour(unknown_keys=True)).context()
        )
        self.assertEqual(outcome.verdict, probe.INCONCLUSIVE)
        self.assertIn("control write refused", outcome.reason)


class UploadTests(unittest.TestCase):
    def test_both_shapes_pass_without_crc32(self) -> None:
        fakes = Fakes(self, Behaviour())
        outcome = probe.probe_upload_no_crc32(fakes.context())
        self.assertEqual(outcome.verdict, probe.PASS, outcome.reason)

    def test_a_backend_that_demands_crc32_fails(self) -> None:
        outcome = probe.probe_upload_no_crc32(
            Fakes(self, Behaviour(reject_without_crc32=True)).context()
        )
        self.assertEqual(outcome.verdict, probe.FAIL)
        self.assertEqual(outcome.answer.split(";")[0], "PUT crc32=200")

    def test_multipart_refused_at_each_step_fails(self) -> None:
        for step in ("create", "part", "complete"):
            with self.subTest(step=step):
                outcome = probe.probe_upload_no_crc32(
                    Fakes(self, Behaviour(reject_multipart_at=step)).context()
                )
                self.assertEqual(outcome.verdict, probe.FAIL)
                self.assertIn(step, outcome.answer)

    def test_nothing_accepted_is_inconclusive(self) -> None:
        outcome = probe.probe_upload_no_crc32(
            Fakes(self, Behaviour(unknown_keys=True)).context()
        )
        self.assertEqual(outcome.verdict, probe.INCONCLUSIVE)


class AllowFenceTests(unittest.TestCase):
    def test_exact_fence_passes_and_names_only_the_fence_key(self) -> None:
        fakes = Fakes(self, Behaviour())
        ctx = fakes.context()
        original = fakes.states["nbg1"]
        outcome = probe.probe_allow_fence(ctx)
        self.assertEqual(outcome.verdict, probe.PASS, outcome.reason)
        self.assertIsNotNone(original.policy)
        self.assertNotIn(OWNER_ID, json.dumps(original.policy))

    def test_the_policy_document_is_exact(self) -> None:
        fakes = Fakes(self, Behaviour())
        self.assertEqual(
            probe.probe_allow_fence(fakes.context()).verdict, probe.PASS
        )
        principal = f"arn:aws:iam:::user/p{FENCE_PROJECT}:{FENCE_ID}"
        bucket_arn = f"arn:aws:s3:::{NBG1_BUCKET}"
        expected = {
            "Version": "2012-10-17",
            "Statement": [
                {
                    "Sid": "FenceKeyBucketActions",
                    "Effect": "Allow",
                    "Principal": {"AWS": [principal]},
                    "Action": ["s3:ListBucket", "s3:ListBucketVersions"],
                    "Resource": bucket_arn,
                },
                {
                    "Sid": "FenceKeyObjectActions",
                    "Effect": "Allow",
                    "Principal": {"AWS": [principal]},
                    "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
                    "Resource": f"{bucket_arn}/*",
                },
            ],
        }
        self.assertEqual(fakes.states["nbg1"].policy, expected)

    def test_every_action_admitted_at_once_is_said_so_and_names_no_value(self) -> None:
        fakes = Fakes(self, Behaviour())
        ctx = fakes.context()
        outcome = probe.probe_allow_fence(ctx)
        self.assertEqual(outcome.verdict, probe.PASS, outcome.reason)
        self.assertIn("GET=200 at once", outcome.answer)
        self.assertIn("LIST=200 at once", outcome.answer)
        self.assertIn("LIST versions=200 at once", outcome.answer)
        self.assertIn("DELETE=204 at once", outcome.answer)
        for value in (FENCE_ID, OWNER_ID, NBG1_BUCKET, ctx.prefix):
            self.assertNotIn(value, outcome.answer)
            self.assertNotIn(value, outcome.reason)

    def test_the_run_waits_one_shared_dwell_for_the_actions_not_one_each(self) -> None:
        fakes = Fakes(self, Behaviour(fence_never=frozenset({"LIST", "LIST versions"})))
        outcome = probe.probe_allow_fence(fakes.context(dwell=60))
        self.assertEqual(outcome.verdict, probe.FAIL)
        self.assertEqual(fakes.time.now, 60)

    def test_list_admitted_on_the_third_ask_passes_and_says_how_late(self) -> None:
        fakes = Fakes(self, Behaviour(fence_refusals={"LIST": 2}))
        outcome = probe.probe_allow_fence(fakes.context())
        self.assertEqual(outcome.verdict, probe.PASS, outcome.reason)
        self.assertIn("LIST admitted after 30s", outcome.reason)
        self.assertIn("LIST=403 AccessDenied x2, 200 after 30s", outcome.answer)

    def test_list_never_admitted_fails_and_names_the_action_and_the_wait(self) -> None:
        fakes = Fakes(self, Behaviour(fence_never=frozenset({"LIST"})))
        outcome = probe.probe_allow_fence(fakes.context(dwell=60))
        self.assertEqual(outcome.verdict, probe.FAIL)
        self.assertIn("never admitted LIST in 60s", outcome.reason)
        self.assertIn("LIST=403 AccessDenied x5, never in 60s", outcome.answer)

    def test_list_versions_refused_while_list_is_admitted_fails(self) -> None:
        fakes = Fakes(self, Behaviour(fence_never=frozenset({"LIST versions"})))
        outcome = probe.probe_allow_fence(fakes.context(dwell=30))
        self.assertEqual(outcome.verdict, probe.FAIL)
        self.assertIn("never admitted LIST versions", outcome.reason)
        self.assertIn("GET=200 at once", outcome.answer)
        self.assertIn("LIST=200 at once", outcome.answer)

    def test_delete_never_admitted_fails_and_the_object_is_still_removed(self) -> None:
        fakes = Fakes(self, Behaviour(fence_never=frozenset({"DELETE"})))
        ctx = fakes.context(dwell=30)
        outcome = probe.probe_allow_fence(ctx)
        self.assertEqual(outcome.verdict, probe.FAIL)
        self.assertIn("never admitted DELETE", outcome.reason)
        self.assertTrue(fakes.states["nbg1"].objects)
        removed, left = probe.run_cleanup(ctx)
        self.assertEqual(left, [])
        self.assertIsNone(fakes.states["nbg1"].policy)
        self.assertEqual(fakes.states["nbg1"].objects, {})

    def test_a_refused_second_put_is_never_called_a_refused_delete(self) -> None:
        fakes = Fakes(self, Behaviour(fence_second_put_refusals=99))
        ctx = fakes.context(dwell=30)
        outcome = probe.probe_allow_fence(ctx)
        self.assertEqual(outcome.verdict, probe.FAIL, outcome.reason)
        self.assertIn("never admitted second PUT", outcome.reason)
        self.assertNotIn("never admitted DELETE", outcome.reason)
        self.assertIn("DELETE was not asked", outcome.reason)
        self.assertIn("DELETE=not asked", outcome.answer)
        self.assertEqual(probe.run_cleanup(ctx)[1], [])
        self.assertEqual(fakes.states["nbg1"].objects, {})

    def test_a_second_put_admitted_late_is_then_deleted(self) -> None:
        fakes = Fakes(self, Behaviour(fence_second_put_refusals=2))
        outcome = probe.probe_allow_fence(fakes.context(dwell=60))
        self.assertEqual(outcome.verdict, probe.PASS, outcome.reason)
        self.assertIn("second PUT=403 AccessDenied x2, 200 after 30s", outcome.answer)
        self.assertIn("DELETE=204 after 30s", outcome.answer)

    def test_a_timeout_as_the_last_answer_is_inconclusive(self) -> None:
        class FenceListTimesOut(probe.Wire):
            def send(self, method, url, headers, payload, timeout=None):  # type: ignore[no-untyped-def]
                auth = {k.lower(): v for k, v in headers.items()}.get("authorization", "")
                if method == "GET" and FENCE_ID in auth and "list-type=2" in url:
                    return probe.Reply(None, failure="timeout")
                return super().send(method, url, headers, payload, timeout)

        fakes = Fakes(self, Behaviour())
        outcome = probe.probe_allow_fence(
            fakes.context(wire_class=FenceListTimesOut, dwell=30)
        )
        self.assertEqual(outcome.verdict, probe.INCONCLUSIVE, outcome.reason)
        self.assertIn("LIST not admitted", outcome.reason)
        self.assertIn("no response (timeout)", outcome.reason)

    def test_an_interrupt_while_waiting_leaves_no_policy_and_no_object(self) -> None:
        fakes = Fakes(self, Behaviour(fence_never=frozenset({"LIST"})))
        ctx = fakes.context(dwell=300)
        sleeps = 0

        def interrupt_on_second_wait(seconds: float) -> None:
            nonlocal sleeps
            sleeps += 1
            if sleeps == 2:
                raise probe.RunStopped()
            fakes.time.sleep(seconds)

        ctx.sleep = interrupt_on_second_wait
        with self.assertRaises(probe.RunStopped):
            probe.probe_allow_fence(ctx)
        self.assertIsNotNone(fakes.states["nbg1"].policy)
        self.assertTrue(fakes.states["nbg1"].objects)
        removed, left = probe.run_cleanup(ctx)
        self.assertEqual(left, [])
        self.assertIsNone(fakes.states["nbg1"].policy)
        self.assertEqual(fakes.states["nbg1"].objects, {})

    def test_policy_lag_is_waited_out(self) -> None:
        outcome = probe.probe_allow_fence(
            Fakes(self, Behaviour(policy_lag=3)).context()
        )
        self.assertEqual(outcome.verdict, probe.PASS, outcome.reason)

    def test_an_allow_that_never_admits_fails(self) -> None:
        outcome = probe.probe_allow_fence(
            Fakes(self, Behaviour(policy_ignored=True)).context(dwell=30)
        )
        self.assertEqual(outcome.verdict, probe.FAIL)

    def test_a_key_admitted_before_any_policy_is_inconclusive(self) -> None:
        outcome = probe.probe_allow_fence(
            Fakes(self, Behaviour(fence_leaks_without_policy=True)).context()
        )
        self.assertEqual(outcome.verdict, probe.INCONCLUSIVE)
        self.assertIn("admitted before any policy", outcome.reason)

    def test_a_leak_to_the_bucket_project_key_fails(self) -> None:
        outcome = probe.probe_allow_fence(
            Fakes(self, Behaviour(bucket_project_reads=True)).context()
        )
        self.assertEqual(outcome.verdict, probe.FAIL)
        self.assertIn("bucket-project key GET was admitted", outcome.reason)

    def test_an_unsigned_read_fails(self) -> None:
        outcome = probe.probe_allow_fence(
            Fakes(self, Behaviour(anonymous_reads=True)).context()
        )
        self.assertEqual(outcome.verdict, probe.FAIL)

    def test_the_lists_never_admitted_while_delete_is_admitted_on_round_three(self) -> None:
        fakes = Fakes(
            self,
            Behaviour(
                fence_never=frozenset({"LIST", "LIST versions"}),
                fence_refusals={"DELETE": 2},
            ),
        )
        outcome = probe.probe_allow_fence(fakes.context(dwell=60))
        self.assertEqual(outcome.verdict, probe.FAIL, outcome.reason)
        self.assertIn("never admitted LIST in 60s", outcome.reason)
        self.assertIn("never admitted LIST versions in 60s", outcome.reason)
        self.assertNotIn("DELETE", outcome.reason)
        self.assertIn("DELETE=403 AccessDenied x2, 204 after 30s", outcome.answer)
        self.assertIn("LIST=403 AccessDenied x5, never in 60s", outcome.answer)
        self.assertIn("LIST versions=403 AccessDenied x5, never in 60s", outcome.answer)

    def test_a_get_never_admitted_does_not_reduce_the_asks_of_the_others(self) -> None:
        fakes = Fakes(self, Behaviour(fence_never=frozenset({"GET", "LIST"})))
        outcome = probe.probe_allow_fence(fakes.context(dwell=60))
        self.assertEqual(outcome.verdict, probe.FAIL, outcome.reason)
        self.assertIn("GET=403 AccessDenied x5, never in 60s", outcome.answer)
        self.assertIn("LIST=403 AccessDenied x5, never in 60s", outcome.answer)
        self.assertIn("DELETE=204 at once", outcome.answer)

    def test_actions_are_asked_in_rounds_not_one_after_another(self) -> None:
        # LIST never admitted; LIST versions admitted on its third round. Asked in turn,
        # LIST versions would wait out LIST's whole wait and be admitted only at 60s.
        fakes = Fakes(
            self,
            Behaviour(
                fence_never=frozenset({"LIST"}),
                fence_refusals={"LIST versions": 2},
            ),
        )
        outcome = probe.probe_allow_fence(fakes.context(dwell=60))
        self.assertIn("LIST versions=403 AccessDenied x2, 200 after 30s", outcome.answer)

    def test_the_policy_is_removed_and_the_bucket_is_empty_afterwards(self) -> None:
        fakes = Fakes(self, Behaviour())
        ctx = fakes.context()
        probe.probe_allow_fence(ctx)
        removed, left = probe.run_cleanup(ctx)
        self.assertEqual(left, [])
        self.assertGreater(removed, 0)
        self.assertIsNone(fakes.states["nbg1"].policy)
        self.assertEqual(fakes.states["nbg1"].objects, {})


class Ipv6Tests(unittest.TestCase):
    def verdict(
        self, network: probe.Network, behaviour: Behaviour | None = None
    ) -> probe.Outcome:
        return probe.probe_ipv6(
            Fakes(self, behaviour or Behaviour()).context(network=network)
        )

    def test_reached_over_ipv6_passes(self) -> None:
        self.assertEqual(self.verdict(V6_OK).verdict, probe.PASS)

    def test_no_aaaa_record_fails(self) -> None:
        self.assertEqual(
            self.verdict(StubNetwork([], probe.Reply(None))).verdict, probe.FAIL
        )

    def test_no_local_route_is_inconclusive(self) -> None:
        network = StubNetwork(["2001:db8::1"], probe.Reply(None, failure="no-route"))
        self.assertEqual(self.verdict(network).verdict, probe.INCONCLUSIVE)

    def test_a_timeout_is_inconclusive(self) -> None:
        network = StubNetwork(["2001:db8::1"], probe.Reply(None, failure="timeout"))
        self.assertEqual(self.verdict(network).verdict, probe.INCONCLUSIVE)

    def test_a_refusal_over_ipv6_fails(self) -> None:
        network = StubNetwork(["2001:db8::1"], probe.Reply(403, "AccessDenied"))
        self.assertEqual(self.verdict(network).verdict, probe.FAIL)

    def test_a_broken_control_is_inconclusive_even_if_ipv6_answers(self) -> None:
        outcome = self.verdict(V6_OK, Behaviour(unknown_keys=True))
        self.assertEqual(outcome.verdict, probe.INCONCLUSIVE)

    def test_limit_counting_never_passes(self) -> None:
        outcome = probe.probe_limit_counting(Fakes(self, Behaviour()).context())
        self.assertEqual(outcome.verdict, probe.INCONCLUSIVE)


class WriteAndAbandonTests(unittest.TestCase):
    def test_answered_writes_and_an_intact_abandoned_write_pass(self) -> None:
        outcome = probe.probe_write_and_abandon(Fakes(self, Behaviour()).context())
        self.assertEqual(outcome.verdict, probe.PASS, outcome.reason)

    def test_unanswered_writes_are_inconclusive_and_report_the_commit(self) -> None:
        outcome = probe.probe_write_and_abandon(
            Fakes(self, Behaviour(ack_delay=1.5)).context()
        )
        self.assertEqual(outcome.verdict, probe.INCONCLUSIVE)
        self.assertIn("committed", outcome.answer)

    def test_a_damaged_abandoned_object_fails(self) -> None:
        outcome = probe.probe_write_and_abandon(
            Fakes(self, Behaviour(truncate_matching="/dropped/")).context()
        )
        self.assertEqual(outcome.verdict, probe.FAIL)

    def test_an_abandoned_write_never_seen_is_inconclusive(self) -> None:
        outcome = probe.probe_write_and_abandon(
            Fakes(self, Behaviour()).context(wire_class=SilentAbandonWire)
        )
        self.assertEqual(outcome.verdict, probe.INCONCLUSIVE)

    def test_refused_writes_are_inconclusive(self) -> None:
        outcome = probe.probe_write_and_abandon(
            Fakes(self, Behaviour(unknown_keys=True)).context()
        )
        self.assertEqual(outcome.verdict, probe.INCONCLUSIVE)


class CompareTests(unittest.TestCase):
    def test_an_inconclusive_side_makes_the_pair_inconclusive(self) -> None:
        passing = probe.Outcome(probe.PASS, "ok", "a")
        for pair in (
            (passing, probe.inconclusive("x")),
            (probe.inconclusive("x"), passing),
        ):
            self.assertEqual(probe.compare("p", *pair).verdict, probe.INCONCLUSIVE)

    def test_the_same_reason_at_both_is_named(self) -> None:
        comparison = probe.compare(
            "p", probe.inconclusive("key refused"), probe.inconclusive("key refused")
        )
        self.assertIn("same reason at both", comparison.reason)

    def test_identical_answers_do_not_tell_the_locations_apart(self) -> None:
        same = probe.Outcome(probe.PASS, "ok", "HEAD missing=404")
        comparison = probe.compare("p", same, same)
        self.assertEqual(comparison.verdict, probe.INCONCLUSIVE)
        self.assertIn("did not tell them apart", comparison.reason)

    def test_different_answers_give_the_targets_verdict(self) -> None:
        good = probe.Outcome(probe.PASS, "ok", "404")
        bad = probe.Outcome(probe.FAIL, "no", "403")
        self.assertEqual(probe.compare("p", good, bad).verdict, probe.PASS)
        self.assertEqual(probe.compare("p", bad, good).verdict, probe.FAIL)

    def test_two_locations_that_differ_only_in_delay_answered_alike(self) -> None:
        quick = Fakes(self, Behaviour())
        slow = Fakes(self, Behaviour(fence_refusals={"LIST": 2}))
        outcomes = [
            probe.probe_allow_fence(fakes.context(dwell=60)) for fakes in (quick, slow)
        ]
        self.assertNotEqual(outcomes[0].answer, outcomes[1].answer)
        comparison = probe.compare("allow-fence", *outcomes)
        self.assertEqual(comparison.verdict, probe.INCONCLUSIVE)
        self.assertIn("answered the same way", comparison.reason)

    def test_a_refused_list_at_one_location_answered_differently(self) -> None:
        good = probe.probe_allow_fence(Fakes(self, Behaviour()).context(dwell=30))
        bad = probe.probe_allow_fence(
            Fakes(self, Behaviour(fence_never=frozenset({"LIST"}))).context(dwell=30)
        )
        comparison = probe.compare("allow-fence", bad, good)
        self.assertEqual(comparison.verdict, probe.FAIL)
        self.assertIn("answered differently", comparison.reason)


class EndToEndTests(unittest.TestCase):
    def test_a_fake_that_differs_per_location_is_told_apart(self) -> None:
        fakes = Fakes(self, Behaviour(), Behaviour(head_missing_status=403))
        code, out, err = run_main(self, fakes)
        lines = out.splitlines()
        self.assertEqual(code, probe.EXIT_FAILED, err)
        self.assertEqual(verdict_of(lines, "nbg1 head-missing"), probe.PASS)
        self.assertEqual(verdict_of(lines, "fsn1 head-missing"), probe.FAIL)
        self.assertEqual(verdict_of(lines, "compare head-missing"), probe.PASS)

    def test_a_fake_that_answers_identically_is_inconclusive_in_the_comparison(
        self,
    ) -> None:
        fakes = Fakes(self, Behaviour())
        code, out, err = run_main(self, fakes)
        lines = out.splitlines()
        self.assertEqual(code, 0, err)
        self.assertEqual(verdict_of(lines, "nbg1 head-missing"), probe.PASS)
        for name in probe.PROBE_NAMES:
            with self.subTest(probe=name):
                self.assertEqual(
                    verdict_of(lines, f"compare {name}"), probe.INCONCLUSIVE
                )

    def test_every_probe_prints_one_line_per_location_and_one_comparison(self) -> None:
        _, out, _ = run_main(self, Fakes(self, Behaviour()))
        lines = out.splitlines()
        for name in probe.PROBE_NAMES:
            for prefix in ("nbg1", "fsn1", "compare"):
                self.assertEqual(
                    len([ln for ln in lines if ln.startswith(f"{prefix} {name} ")]), 1
                )
        self.assertEqual(len([ln for ln in lines if ln.startswith("cleanup ")]), 2)

    def test_each_locations_own_line_shows_every_answer(self) -> None:
        fakes = Fakes(
            self,
            Behaviour(fence_refusals={"LIST": 1}),
            Behaviour(fence_refusals={"DELETE": 1}),
        )
        _, out, _ = run_main(self, fakes)
        for location, late in (("nbg1", "LIST"), ("fsn1", "DELETE")):
            line = next(
                ln for ln in out.splitlines() if ln.startswith(f"{location} allow-fence ")
            )
            self.assertIn(f"{late}=403 AccessDenied, ", line)
            for name in ("GET=", "LIST=", "LIST versions=", "second PUT=", "DELETE="):
                self.assertIn(name, line)

    def test_the_run_leaves_nothing_in_either_bucket(self) -> None:
        fakes = Fakes(self, Behaviour())
        run_main(self, fakes)
        for state in fakes.states.values():
            self.assertEqual(state.objects, {})
            self.assertIsNone(state.policy)
            self.assertFalse(state.exists)

    def test_no_value_reaches_the_output_or_the_wire(self) -> None:
        fakes = Fakes(self, Behaviour())
        _, out, err = run_main(self, fakes)
        secrets_ = [
            OWNER_SECRET,
            FENCE_SECRET,
            OWNER_ID,
            FENCE_ID,
            NBG1_BUCKET,
            FSN1_BUCKET,
            NBG1_HOST,
            FSN1_HOST,
        ]
        for value in secrets_:
            self.assertNotIn(value, out)
            self.assertNotIn(value, err)
        for state in fakes.states.values():
            for blob in state.seen_bytes:
                self.assertNotIn(OWNER_SECRET.encode(), blob)
                self.assertNotIn(FENCE_SECRET.encode(), blob)


class PolicyOwnershipTests(unittest.TestCase):
    """The fence policy is removed only when it is the one this run wrote."""

    def test_a_policy_that_appears_before_the_write_is_not_replaced(self) -> None:
        fakes = Fakes(self, Behaviour())
        state = fakes.states["nbg1"]

        def appears(ctx: object) -> str:
            state.policy = json.loads(json.dumps(FOREIGN_POLICY))
            return FENCE_PROJECT

        with mock.patch.object(probe, "fence_project_id", side_effect=appears):
            outcome = probe.probe_allow_fence(fakes.context())
        self.assertEqual(outcome.verdict, probe.INCONCLUSIVE)
        self.assertIn("none was written", outcome.reason)
        self.assertEqual(state.policy, FOREIGN_POLICY)
        self.assertFalse([w for w in state.writes if "policy" in w])

    def test_cleanup_leaves_a_policy_it_did_not_write(self) -> None:
        fakes = Fakes(self, Behaviour())
        ctx = fakes.context()
        self.assertEqual(probe.probe_allow_fence(ctx).verdict, probe.PASS)
        fakes.states["nbg1"].policy = json.loads(json.dumps(FOREIGN_POLICY))
        removed, left = probe.run_cleanup(ctx)
        self.assertIn("bucket policy", left)
        self.assertEqual(fakes.states["nbg1"].policy, FOREIGN_POLICY)
        self.assertGreater(removed, 0)

    def test_cleanup_removes_its_own_policy_however_the_backend_words_it(self) -> None:
        fakes = Fakes(self, Behaviour())
        ctx = fakes.context()
        self.assertEqual(probe.probe_allow_fence(ctx).verdict, probe.PASS)
        stored = fakes.states["nbg1"].policy
        assert stored is not None
        statement = stored["Statement"][0]
        statement["Action"] = list(reversed(statement["Action"]))
        statement["Principal"]["AWS"] = statement["Principal"]["AWS"][0]
        removed, left = probe.run_cleanup(ctx)
        self.assertEqual(left, [])
        self.assertIsNone(fakes.states["nbg1"].policy)
        self.assertGreater(removed, 0)


class PreflightTests(unittest.TestCase):
    """The clean-bucket reads, run on a bucket the run has just made."""

    def test_a_bucket_that_already_has_a_policy_is_not_clean(self) -> None:
        fakes = Fakes(self, Behaviour())
        fakes.states["nbg1"].policy = json.loads(json.dumps(FOREIGN_POLICY))
        reason = probe.preflight(fakes.context())
        self.assertEqual(reason, "the bucket already has a bucket policy")

    def test_a_bucket_holding_a_foreign_key_is_not_clean(self) -> None:
        fakes = Fakes(self, Behaviour())
        fakes.states["nbg1"].objects["customer/file.bin"] = b"keep"
        self.assertIn("outside the probe prefix", probe.preflight(fakes.context()) or "")

    def test_a_policy_that_cannot_be_read_is_not_assumed_absent(self) -> None:
        fakes = Fakes(self, Behaviour(policy_unreadable=True))
        self.assertIn("policy could not be read", probe.preflight(fakes.context()) or "")

    def test_a_listing_that_may_be_cut_short_is_refused(self) -> None:
        fakes = Fakes(self, Behaviour())
        ctx = fakes.context()
        for number in range(probe.PREFLIGHT_PAGE_KEYS + 1):
            fakes.states["nbg1"].objects[ctx.key(f"k{number:04d}")] = b""
        reason = probe.preflight(ctx)
        self.assertIsNotNone(reason)
        self.assertIn("more keys than one bounded page", reason or "")

    def test_a_clean_bucket_with_only_the_probe_prefix_passes(self) -> None:
        fakes = Fakes(self, Behaviour())
        ctx = fakes.context()
        fakes.states["nbg1"].objects[ctx.key("left", "over")] = b""
        self.assertIsNone(probe.preflight(ctx))


class BucketLifecycleTests(unittest.TestCase):
    """The run makes its two buckets with the owner key and deletes them at the end."""

    def interrupt(self, seconds: float) -> None:
        raise KeyboardInterrupt

    def test_the_run_makes_both_buckets_and_deletes_them(self) -> None:
        fakes = Fakes(self, Behaviour())
        code, out, _ = run_main(self, fakes)
        self.assertEqual(code, probe.EXIT_OK, out)
        for location, bucket in (("nbg1", NBG1_BUCKET), ("fsn1", FSN1_BUCKET)):
            state = fakes.states[location]
            self.assertTrue(bucket.startswith(probe.BUCKET_MARKER))
            self.assertIn(f"PUT /{bucket}", state.writes)
            self.assertFalse(state.exists)
            self.assertEqual(state.objects, {})
            self.assertIsNone(state.policy)
        self.assertIn("bucket nbg1: created for this run and deleted", out)
        self.assertIn("bucket fsn1: created for this run and deleted", out)

    def test_a_bucket_that_already_exists_is_refused_and_never_touched(self) -> None:
        fakes = Fakes(self, Behaviour())
        held = fakes.states["nbg1"]
        held.exists = True
        held.objects["customer/file.bin"] = b"keep"
        held.policy = json.loads(json.dumps(FOREIGN_POLICY))
        code, out, err = run_main(self, fakes)
        self.assertEqual(code, probe.EXIT_NOT_THROWAWAY)
        self.assertIn("already exists", err)
        self.assertNotIn(NBG1_BUCKET, err)
        self.assertTrue(held.exists)
        self.assertEqual(held.objects, {"customer/file.bin": b"keep"})
        self.assertEqual(held.policy, FOREIGN_POLICY)
        self.assertEqual([w for w in held.writes if w.startswith("DELETE")], [])
        self.assertFalse(fakes.states["fsn1"].exists)
        self.assertTrue(out.splitlines()[-1].startswith("run it again"))

    def test_a_create_that_conflicts_after_the_check_is_refused_not_deleted(
        self,
    ) -> None:
        fakes = Fakes(self, Behaviour(create_conflict=True))
        code, out, err = run_main(self, fakes)
        self.assertEqual(code, probe.EXIT_NOT_THROWAWAY, err)
        self.assertIn("already exists", err)
        held = fakes.states["nbg1"]
        self.assertEqual([w for w in held.writes if w.startswith("DELETE")], [])
        self.assertTrue(out.splitlines()[-1].startswith("run it again"))

    def test_a_supplier_that_refuses_to_create_is_a_failure_not_a_pass(self) -> None:
        fakes = Fakes(self, Behaviour(create_refused=True))
        code, out, err = run_main(self, fakes)
        self.assertEqual(code, probe.EXIT_FAILED)
        self.assertIn("refused to create", err)
        self.assertTrue(out.splitlines()[-1].startswith("something failed"))
        self.assertEqual([w for w in fakes.states["nbg1"].writes if "DELETE" in w], [])

    def test_a_bucket_the_supplier_will_not_delete_is_named_and_not_a_pass(
        self,
    ) -> None:
        fakes = Fakes(self, Behaviour(delete_refused=True))
        code, out, err = run_main(self, fakes)
        self.assertEqual(code, probe.EXIT_FAILED)
        lines = out.splitlines()
        leftover = [ln for ln in lines if ln.startswith("bucket nbg1: NOT deleted")]
        self.assertEqual(len(leftover), 1, out)
        self.assertIn(NBG1_BUCKET, leftover[0])
        self.assertTrue(lines[-1].startswith("something failed"), lines[-1])
        self.assertIn(NBG1_BUCKET, lines[-1])

    def test_a_5xx_on_the_bucket_delete_is_run_again_and_names_the_bucket(self) -> None:
        fakes = Fakes(self, Behaviour(delete_unavailable=True))
        code, out, _ = run_main(self, fakes)
        self.assertEqual(code, probe.EXIT_RUN_AGAIN)
        lines = out.splitlines()
        self.assertIn(NBG1_BUCKET, lines[-1])
        self.assertTrue(lines[-1].startswith("run it again"), lines[-1])
        self.assertIn("bucket nbg1: NOT confirmed absent", out)

    def test_an_interrupted_run_still_deletes_its_buckets(self) -> None:
        fakes = Fakes(self, Behaviour(policy_lag=3))
        by_host = {fakes.hosts[loc]: loc for loc in fakes.hosts}
        out, err = io.StringIO(), io.StringIO()
        code = probe.main(
            ARGV,
            fake_env(),
            out,
            err,
            lambda site: fakes.wire(by_host[site.endpoint]),
            V6_OK,
            fakes.time.clock,
            self.interrupt,
            run_id=RUN_ID,
        )
        self.assertEqual(code, probe.EXIT_RUN_AGAIN)
        for state in fakes.states.values():
            self.assertFalse(state.exists)
            self.assertEqual(state.objects, {})
            self.assertIsNone(state.policy)
        self.assertIn("interrupted", out.getvalue())
        self.assertTrue(out.getvalue().splitlines()[-1].startswith("run it again"))

    def test_a_probe_that_raises_still_deletes_its_buckets(self) -> None:
        fakes = Fakes(self, Behaviour())
        def boom(ctx: object) -> probe.Outcome:
            raise RuntimeError("boom")

        probes = tuple(
            (name, boom if name == "head-missing" else fn) for name, fn in probe.PROBES
        )
        with mock.patch.object(probe, "PROBES", probes):
            code, out, _ = run_main(self, fakes)
        self.assertEqual(code, probe.EXIT_RUN_AGAIN)
        for state in fakes.states.values():
            self.assertFalse(state.exists)
        self.assertIn("bucket nbg1: created for this run and deleted", out)


class VerdictTests(unittest.TestCase):
    def last_line(self, fakes: Fakes, **kwargs: object) -> tuple[int, str]:
        code, out, _ = run_main(self, fakes, **kwargs)  # type: ignore[arg-type]
        return code, out.splitlines()[-1]

    def test_everything_passing_says_all_proven_and_names_limit_counting(self) -> None:
        code, last = self.last_line(Fakes(self, Behaviour()))
        self.assertEqual(code, probe.EXIT_OK)
        self.assertTrue(last.startswith("all proven"), last)
        self.assertIn("limit-counting is not measured", last)

    def test_a_failure_says_something_failed(self) -> None:
        code, last = self.last_line(
            Fakes(self, Behaviour(), Behaviour(head_missing_status=403))
        )
        self.assertEqual(code, probe.EXIT_FAILED)
        self.assertTrue(last.startswith("something failed"), last)

    def test_an_inconclusive_measurement_says_run_it_again(self) -> None:
        code, last = self.last_line(Fakes(self, Behaviour(unavailable_at="plain")))
        self.assertEqual(code, probe.EXIT_RUN_AGAIN)
        self.assertTrue(last.startswith("run it again"), last)

    def test_every_location_line_for_ipv6_says_it_measures_this_machine(self) -> None:
        _, out, _ = run_main(self, Fakes(self, Behaviour()))
        ipv6 = [ln for ln in out.splitlines() if ln.split()[:2] in (["nbg1", "ipv6"], ["fsn1", "ipv6"])]
        self.assertEqual(len(ipv6), 2)
        for line in ipv6:
            self.assertIn("from this machine", line)


class TransientAnswerTests(unittest.TestCase):
    """A timeout, a dropped connection or a 5xx is never a FAIL and never a pass."""

    def test_a_503_on_each_upload_step_is_inconclusive(self) -> None:
        for step in ("plain", "create", "part", "complete"):
            with self.subTest(step=step):
                outcome = probe.probe_upload_no_crc32(
                    Fakes(self, Behaviour(unavailable_at=step)).context()
                )
                self.assertEqual(outcome.verdict, probe.INCONCLUSIVE, outcome.reason)

    def test_an_internal_error_inside_a_200_completion_is_inconclusive(self) -> None:
        outcome = probe.probe_upload_no_crc32(
            Fakes(self, Behaviour(complete_internal=True)).context()
        )
        self.assertEqual(outcome.verdict, probe.INCONCLUSIVE, outcome.reason)

    def test_a_refused_upload_step_is_still_a_fail(self) -> None:
        outcome = probe.probe_upload_no_crc32(
            Fakes(self, Behaviour(reject_multipart_at="part")).context()
        )
        self.assertEqual(outcome.verdict, probe.FAIL)

    def test_a_5xx_over_ipv6_is_inconclusive(self) -> None:
        network = StubNetwork(["2001:db8::1"], probe.Reply(503, "ServiceUnavailable"))
        outcome = probe.probe_ipv6(Fakes(self, Behaviour()).context(network=network))
        self.assertEqual(outcome.verdict, probe.INCONCLUSIVE)

    def test_a_timeout_on_every_write_is_inconclusive_with_the_read_back(self) -> None:
        outcome = probe.probe_write_and_abandon(
            Fakes(self, Behaviour(ack_delay=1.5)).context()
        )
        self.assertEqual(outcome.verdict, probe.INCONCLUSIVE)
        self.assertIn("committed", outcome.answer)


class RunLevelTransientTests(unittest.TestCase):
    def test_a_503_during_upload_gives_run_again_not_failed(self) -> None:
        fakes = Fakes(self, Behaviour(unavailable_at="plain"))
        code, out, _ = run_main(self, fakes)
        self.assertEqual(code, probe.EXIT_RUN_AGAIN)
        self.assertIn("nbg1 upload-no-crc32 INCONCLUSIVE", out)
        self.assertNotIn("upload-no-crc32 FAIL", out)
        for state in fakes.states.values():
            self.assertFalse(state.exists)


class CompatibilityTests(unittest.TestCase):
    """The program runs under the system interpreter, which is older than the one CI uses."""

    source = (_HERE / "probe-gateway-storage.py").read_text()

    def test_it_parses_as_python_3_9(self) -> None:
        ast.parse(self.source, feature_version=(3, 9))

    def test_it_uses_no_datetime_name_added_after_python_3_9(self) -> None:
        tree = ast.parse(self.source)
        later = [
            node.lineno
            for node in ast.walk(tree)
            if isinstance(node, ast.Attribute)
            and isinstance(node.value, ast.Name)
            and node.value.id == "datetime"
            and node.attr == "UTC"
        ]
        self.assertEqual(later, [])

    def test_the_signing_clock_is_timezone_aware_utc(self) -> None:
        fakes = Fakes(self, Behaviour())
        stamp = fakes.context().owner.now()
        self.assertEqual(stamp.utcoffset(), datetime.timedelta(0))


class HygieneTests(unittest.TestCase):
    def test_a_raising_probe_is_redacted(self) -> None:
        redact = probe.Redactor([OWNER_SECRET, NBG1_BUCKET])

        def boom(ctx: object) -> probe.Outcome:
            raise RuntimeError(f"failed with {OWNER_SECRET} in {NBG1_BUCKET}")

        outcome = probe.run_probe(mock.Mock(), boom, redact)
        self.assertEqual(outcome.verdict, probe.INCONCLUSIVE)
        self.assertNotIn(OWNER_SECRET, outcome.reason)
        self.assertNotIn(NBG1_BUCKET, outcome.reason)

    def test_the_credential_objects_do_not_print_their_values(self) -> None:
        text = repr(probe.Credentials(OWNER_ID, OWNER_SECRET)) + repr(
            Fakes(self, Behaviour()).site("nbg1")
        )
        for value in (OWNER_ID, OWNER_SECRET, FENCE_SECRET, NBG1_BUCKET, NBG1_HOST):
            self.assertNotIn(value, text)

    def refused(self, env: dict[str, str], argv=None) -> str:  # type: ignore[no-untyped-def]
        fakes = Fakes(self, Behaviour())
        code, out, err = run_main(self, fakes, env, argv)
        self.assertEqual(code, 2)
        self.assertTrue(out.splitlines()[-1].startswith("run it again"))
        return err

    def test_an_unset_variable_is_refused_without_naming_its_value(self) -> None:
        env = fake_env()
        del env["O_SECRET"]
        err = self.refused(env)
        self.assertIn("--owner-secret-env", err)

    def test_an_argument_that_is_a_value_not_a_name_is_refused_and_not_echoed(
        self,
    ) -> None:
        argv = [FENCE_SECRET if a == "F_SECRET" else a for a in ARGV]
        err = self.refused(fake_env(), argv)
        self.assertNotIn(FENCE_SECRET, err)

    def test_the_same_endpoint_for_both_locations_is_refused(self) -> None:
        env = fake_env()
        env["C_ENDPOINT"] = NBG1_HOST
        self.assertIn("same endpoint", self.refused(env))

    def test_the_same_key_for_both_roles_is_refused(self) -> None:
        env = fake_env()
        env["F_ID"] = OWNER_ID
        self.assertIn("same key", self.refused(env))

    def test_a_plain_http_endpoint_is_refused(self) -> None:
        env = fake_env()
        env["T_ENDPOINT"] = "http://" + NBG1_HOST
        err = self.refused(env)
        self.assertNotIn(NBG1_HOST, err)

    def test_the_policy_builder_refuses_a_parser_rejected_action(self) -> None:
        with (
            mock.patch.object(
                probe, "FENCE_OBJECT_ACTIONS", ("s3:GetEncryptionConfiguration",)
            ),
            self.assertRaises(probe._policy.PolicyInputError),
        ):
            probe.fence_policy(
                "probe-bucket", "arn:aws:iam:::user/p1:AAAAAAAAAAAAAAAAAAAA"
            )

    def test_crc32_header_is_the_standard_value(self) -> None:
        headers = probe.crc32_headers(b"123456789")
        self.assertEqual(headers["x-amz-checksum-crc32"], "y/Q5Jg==")

    def test_output_goes_through_one_line_per_result(self) -> None:
        outcome = probe.Outcome(probe.PASS, "two\nlines", "a")
        lines = probe.render(
            "nbg1", "fsn1",
            {n: outcome for n in probe.PROBE_NAMES}, {n: outcome for n in probe.PROBE_NAMES},
            {"nbg1": (1, []), "fsn1": (1, [])},
        )  # fmt: skip
        self.assertTrue(all("\n" not in line for line in lines))


class RealNetworkTests(unittest.TestCase):
    def test_an_ipv6_connection_that_cannot_be_made_reports_no_status(self) -> None:
        reply = probe.Network().head_v6("localhost", "::1", "/", {}, 1.0)
        self.assertIsNone(reply.status)
        self.assertIn(reply.failure, ("unreachable", "no-route", "timeout"))

    def test_an_unresolvable_name_is_a_failed_lookup_not_a_missing_record(self) -> None:
        self.assertIsNone(probe.Network().aaaa("nothing.invalid"))


class ShebangTests(unittest.TestCase):
    def test_the_program_is_isolated_mode(self) -> None:
        first = (_HERE / "probe-gateway-storage.py").read_text().splitlines()[0]
        self.assertEqual(first, "#!/usr/bin/python3 -I")


# Hyphenated lowercase names in backticks, e.g. `upload-no-crc32`. A name the
# page gives for a probe must be one the program runs.
_BACKTICK_HYPHEN_NAME = re.compile(r"`([a-z][a-z0-9]*(?:-[a-z0-9]+)+)`")
_OPTION = re.compile(r"(?<![\w-])--[a-z][a-z0-9-]*")


def program_options() -> frozenset[str]:
    """Every option the program's parser accepts, read from its own --help."""
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf), contextlib.suppress(SystemExit):
        probe.parse_args(["--help"])
    return frozenset(_OPTION.findall(buf.getvalue()))


def page_problems(text: str) -> list[str]:
    """Probe names and options the page gives that the program does not have."""
    problems = []
    known_options = program_options()
    for option in sorted(set(_OPTION.findall(text))):
        if option not in known_options:
            problems.append(
                f"page names option {option}, which the program does not have"
            )
    for name in sorted(set(_BACKTICK_HYPHEN_NAME.findall(text))):
        if name in probe.PROBE_NAMES:
            continue
        problems.append(f"page names probe {name!r}, which the program does not run")
    return problems


def run_command_argv(text: str) -> list[str]:
    """The argv (after the script name) of the fenced command that runs the probe."""
    for block in re.findall(r"```sh\n(.*?)```", text, flags=re.DOTALL):
        if "probe-gateway-storage.py" in block:
            joined = block.replace("\\\n", " ")
            tokens = joined.split()
            index = next(
                i
                for i, t in enumerate(tokens)
                if t.endswith("probe-gateway-storage.py")
            )
            return tokens[index + 1 :]
    raise AssertionError("the page has no fenced command that runs the probe")


class PageTests(unittest.TestCase):
    def setUp(self) -> None:
        self.text = (_HERE / "probe-gateway-storage.md").read_text()

    def test_the_page_names_only_probes_and_options_the_program_has(self) -> None:
        self.assertEqual(page_problems(self.text), [])

    def test_a_page_naming_a_probe_the_program_lacks_fails(self) -> None:
        bad = self.text + "\nAlso run `limit-counting-per-slash64`.\n"
        self.assertEqual(
            page_problems(bad),
            [
                "page names probe 'limit-counting-per-slash64', which the program does not run"
            ],
        )

    def test_a_page_naming_an_option_the_program_lacks_fails(self) -> None:
        bad = self.text + "\nPass --probe-only to pick one probe.\n"
        self.assertEqual(
            page_problems(bad),
            ["page names option --probe-only, which the program does not have"],
        )

    def test_the_run_command_parses_with_the_programs_own_parser(self) -> None:
        argv = run_command_argv(self.text)
        parsed = probe.parse_args(argv)
        for side in ("target", "control"):
            for what in ("endpoint", "location"):
                self.assertIsNotNone(getattr(parsed, f"{side}_{what}_env"))
        self.assertTrue(
            all(
                probe._NAME.match(v)
                for v in vars(parsed).values()
                if isinstance(v, str) and v.startswith("GW_")
            )
        )

    def test_every_option_the_command_uses_is_documented_and_real(self) -> None:
        argv = run_command_argv(self.text)
        used = {t for t in argv if t.startswith("--")}
        self.assertEqual(used - program_options(), set())
        self.assertEqual(len(used), 8)

    def test_the_page_says_one_run_executes_all_six_probes(self) -> None:
        self.assertIn("One run executes all six probes", self.text)
        for name in probe.PROBE_NAMES:
            self.assertIn(f"`{name}`", self.text)

    def test_the_command_passes_only_variable_names_never_values(self) -> None:
        argv = run_command_argv(self.text)
        values = [
            argv[i + 1]
            for i, t in enumerate(argv)
            if t.startswith("--") and i + 1 < len(argv)
        ]
        for value in values:
            self.assertTrue(value.startswith("GW_"), value)
            self.assertIsNotNone(probe._NAME.match(value), value)


class PageContentTests(unittest.TestCase):
    """The page is complete on its own: a reader needs nothing else to run it."""

    def setUp(self) -> None:
        self.text = (_HERE / "probe-gateway-storage.md").read_text()

    def test_it_starts_with_a_git_pull_of_main(self) -> None:
        self.assertIn("git pull", self.text)
        self.assertLess(self.text.index("git pull"), self.text.index("/usr/bin/python3 -I"))

    def test_every_exit_code_is_explained(self) -> None:
        for code in ("0", "1", "2", "3", "4"):
            with self.subTest(code=code):
                self.assertRegex(self.text, rf"\|\s*{code}\s*\|")

    def test_the_last_line_phrases_are_all_explained(self) -> None:
        for phrase in ("all proven", "something failed", "run it again"):
            self.assertIn(phrase, self.text)

    def test_the_ipv6_result_is_for_the_run_machine_not_the_gateway_host(self) -> None:
        self.assertIn("this machine", self.text)
        self.assertRegex(self.text, r"run from your laptop does not answer")

    def test_the_program_makes_its_buckets_so_the_owner_makes_none(self) -> None:
        self.assertIn("makes both buckets", self.text)
        self.assertNotIn("--target-bucket-env", self.text)
        self.assertNotIn("Make two buckets", self.text)

    def test_the_page_says_what_to_paste_back_and_from_which_line(self) -> None:
        self.assertIn("paste back", self.text)
        self.assertIn("from the line that starts `run `", self.text)

    def test_the_page_says_which_project_each_key_belongs_to(self) -> None:
        self.assertIn("owner project", self.text)
        self.assertIn("fence project", self.text)
        self.assertIn("another project", self.text)


class InterruptAfterCreateWire(probe.Wire):
    """Sends the create for the control bucket, then the answer is lost to a Ctrl-C."""

    def send(self, method, url, headers, payload, timeout=None):  # type: ignore[no-untyped-def]
        reply = super().send(method, url, headers, payload, timeout)
        if method == "PUT" and url.endswith("/" + FSN1_BUCKET):
            raise KeyboardInterrupt
        return reply


class CreateAndCleanupFixTests(unittest.TestCase):
    def run_with(self, fakes: Fakes, wire_class: type = probe.Wire):  # type: ignore[no-untyped-def]
        by_host = {fakes.hosts[loc]: loc for loc in fakes.hosts}
        out, err = io.StringIO(), io.StringIO()
        code = probe.main(
            ARGV,
            fake_env(),
            out,
            err,
            lambda site: fakes.wire(by_host[site.endpoint], wire_class),
            V6_OK,
            fakes.time.clock,
            fakes.time.sleep,
            run_id=RUN_ID,
        )
        return code, out.getvalue(), err.getvalue()

    def test_an_interrupt_during_a_create_names_the_bucket_it_may_have_made(self) -> None:
        fakes = Fakes(self, Behaviour())
        code, out, _ = self.run_with(fakes, InterruptAfterCreateWire)
        self.assertTrue(fakes.states["fsn1"].exists, "the fake did make the bucket")
        self.assertIn("bucket fsn1: NOT confirmed absent", out)
        self.assertIn(FSN1_BUCKET, out)
        self.assertNotIn("bucket fsn1: not made", out)
        self.assertNotIn("none was left", out)
        self.assertEqual(code, probe.EXIT_RUN_AGAIN)
        self.assertTrue(out.splitlines()[-1].startswith("run it again"))
        self.assertIn(FSN1_BUCKET, out.splitlines()[-1])

    def test_an_unanswered_create_is_never_emptied_and_is_named_to_check(self) -> None:
        fakes = Fakes(self, Behaviour(create_unanswered_after_creating=True))
        code, out, _ = run_main(self, fakes)
        held = fakes.states["nbg1"]
        self.assertTrue(held.exists)
        self.assertEqual(held.objects, {"precious/customer.jpg": b"keep"})
        self.assertEqual([w for w in held.writes if w.startswith("DELETE")], [])
        self.assertEqual(code, probe.EXIT_RUN_AGAIN)
        self.assertIn("bucket nbg1: NOT confirmed absent", out)
        self.assertNotIn("none was left", out)
        self.assertIn(NBG1_BUCKET, out.splitlines()[-1])

    def test_a_bucket_with_anything_else_in_it_is_not_emptied_at_cleanup(self) -> None:
        fakes = Fakes(self, Behaviour(foreign_after_create=True))
        with mock.patch.object(probe, "preflight", return_value=None):
            code, out, _ = run_main(self, fakes)
        held = fakes.states["nbg1"]
        self.assertTrue(held.exists)
        self.assertEqual(held.objects, {"precious/customer.jpg": b"keep"})
        self.assertEqual(code, probe.EXIT_FAILED)
        self.assertIn("bucket nbg1: NOT deleted; " + NBG1_BUCKET, out)
        self.assertTrue(out.splitlines()[-1].startswith("something failed"))

    def test_a_bucket_preflight_rejects_is_never_emptied(self) -> None:
        fakes = Fakes(self, Behaviour(foreign_after_create=True))
        code, out, _ = run_main(self, fakes)
        held = fakes.states["nbg1"]
        self.assertEqual(held.objects, {"precious/customer.jpg": b"keep"})
        self.assertTrue(held.exists)
        self.assertEqual(code, probe.EXIT_RUN_AGAIN)
        self.assertIn("bucket nbg1: NOT confirmed absent", out)

    def test_a_second_interrupt_during_cleanup_names_every_bucket_not_proven_deleted(
        self,
    ) -> None:
        fakes = Fakes(self, Behaviour())
        boom = mock.Mock(side_effect=KeyboardInterrupt)
        with (
            mock.patch.object(probe, "_clear_made_bucket", boom),
            mock.patch.object(probe, "_look_at_maybe", boom),
        ):
            code, out, _ = self.run_with(fakes)
        self.assertEqual(code, probe.EXIT_RUN_AGAIN)
        self.assertIn(NBG1_BUCKET, out)
        self.assertIn(FSN1_BUCKET, out)
        self.assertTrue(out.splitlines()[-1].startswith("run it again"))


class PageFixTests(unittest.TestCase):
    def setUp(self) -> None:
        self.text = (_HERE / "probe-gateway-storage.md").read_text()

    def test_the_page_names_the_target_control_provider_and_path(self) -> None:
        self.assertIn("Target location: `nbg1`", self.text)
        self.assertIn("Control location: `fsn1`", self.text)
        self.assertIn("Hetzner", self.text)
        self.assertIn("cd infra/provisioning/scripts", self.text)
        self.assertNotIn("/path/to", self.text)

    def test_the_page_gives_the_full_exit_table(self) -> None:
        for code in ("0", "1", "2", "3", "4"):
            self.assertRegex(self.text, rf"\|\s*{code}\s*\|")
        self.assertIn("refused create", self.text)
        self.assertIn("not confirmed deleted", self.text)

    def test_the_page_says_owner_key_is_in_an_empty_project_and_both_keys_revoked(
        self,
    ) -> None:
        self.assertIn("empty project", self.text)
        self.assertIn("never the production", self.text)
        self.assertIn("another project", self.text)
        self.assertIn("revoke both keys", self.text)

    def test_the_page_says_what_to_check_after_an_interrupt(self) -> None:
        section = self.text.split("## After an interrupt")[1].split("## ")[0]
        self.assertIn("branchleft-gw-probe-", section)
        self.assertIn("control panel", section)


if __name__ == "__main__":
    unittest.main()

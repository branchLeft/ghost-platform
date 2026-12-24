"""Identity erasure trial: what is left after a person is removed from Zitadel,
and what blanking their event payloads does. Runs only in GitHub's CI.

Part A: can a machine user with two roles, ORG_ACCOUNT_REMOVER (ours) and
ORG_USER_MANAGER (built in), remove people and nothing else?
Part B: what a removal leaves in the database, what blanking the events
changes, and whether the service keeps working through restarts, a
projection rebuild and an upgrade.

Every answer is one line `RESULT <id>: <finding>`. The job goes red only when
the trial itself breaks (a setup step fails or an unexpected shape comes back).
A refused call is an answer, not a breakage.

Nothing here prints a token, a password, a password hash or a made-up address.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from pure import (
    Column,
    Hit,
    blank_payload,
    build_role_config,
    classify_column,
    is_error_line,
    log_message,
    parse_hits,
    redact,
    result_line,
    search_sql,
    sql_text,
)

Json = dict[str, Any]

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
COMPOSE_BASE = ROOT / "services" / "identity" / "local" / "compose.yml"
COMPOSE_OVERRIDE = HERE / "compose.override.yml"

DEFAULTS_URL = (
    "https://raw.githubusercontent.com/zitadel/zitadel/v4.19.4/cmd/defaults.yaml"
)
DEFAULTS_SHA256 = "07dbde584dadeb65d78d1860a09e6237746acdd22e42413513484b4b44b0ae95"
IMAGE_OLD = (
    "ghcr.io/zitadel/zitadel:v4.19.4@sha256:"
    "90a3045b80a2b5b395e1e770302076906af3a5911225af7c464b4f3bd00d0a1b"
)
IMAGE_NEW_TAG = "ghcr.io/zitadel/zitadel:v4.23.2"

PORT = int(os.environ.get("PROOF_ZITADEL_PORT", "18080"))
COPY_PORT = 18081
REDIRECT = "http://localhost:9999/callback"
ROLE = "ORG_ACCOUNT_REMOVER"
ROLE_PERMISSIONS = ["user.read", "user.delete"]
GONE_LIMIT_MS = 10_000
POLL_MS = 100
SETTLE_SECONDS = 2
# How long a sign-in is tried again after a restart, a rebuild or an upgrade.
SIGN_IN_LIMIT_S = 120

# The service's working tables that it fills from its events, and their rows.
# A projection is reset when it has a table of its own name; its other tables
# begin with that name. Left alone: the instance's own tables, without which the
# service does not know its address, and everything that sends messages.
# A projection's own name may be a view over its tables (the log-in names).
REBUILT_WITH = (
    "WITH p AS (SELECT DISTINCT projection_name AS n FROM projections.current_states "
    "WHERE to_regclass(projection_name) IS NOT NULL "
    "AND split_part(projection_name, '.', 2) !~ '^(instance|system)') "
)
REBUILT_SQL = (
    REBUILT_WITH
    + "SELECT DISTINCT t.schemaname || '.' || t.tablename FROM pg_tables t JOIN p "
    "ON t.schemaname || '.' || t.tablename = p.n "
    "OR starts_with(t.schemaname || '.' || t.tablename, p.n || '_') ORDER BY 1;"
)
REBUILD_LIMIT_S = 240

# Every column of every ordinary, partitioned and materialised table, with the
# type facts classify_column needs. Views hold no rows of their own: not listed.
CATALOG_SQL = (
    "SELECT n.nspname, c.relname, a.attname, t.typname, t.typtype, t.typcategory, "
    "COALESCE(bt.typname, ''), COALESCE(bt.typtype::text, ''), COALESCE(et.typname, '') "
    "FROM pg_attribute a "
    "JOIN pg_class c ON c.oid = a.attrelid "
    "JOIN pg_namespace n ON n.oid = c.relnamespace "
    "JOIN pg_type t ON t.oid = a.atttypid "
    "LEFT JOIN pg_type bt ON t.typtype = 'd' AND bt.oid = t.typbasetype "
    "LEFT JOIN pg_type et ON t.typcategory = 'A' AND et.oid = t.typelem "
    "WHERE c.relkind IN ('r', 'p', 'm') AND a.attnum > 0 AND NOT a.attisdropped "
    "AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') "
    "ORDER BY 1, 2, 3;"
)

START = time.monotonic()
SUMMARY = os.environ.get("GITHUB_STEP_SUMMARY")


def emit(line: str) -> None:
    """Prints a line and, at once, appends it to the job summary, so a run that
    is cut short still leaves the answers it had."""
    print(line, flush=True)
    if SUMMARY:
        with open(SUMMARY, "a", encoding="utf-8") as handle:
            handle.write(line + "\n")


def counts(values: dict[str, int]) -> str:
    return ", ".join(f"{name} {n}" for name, n in sorted(values.items()))


EVENT_COLUMNS = (
    "instance_id",
    "aggregate_type",
    "aggregate_id",
    "sequence",
    "event_type",
)
EVENT_TABLE = "eventstore.events2"

# Extra permissions tried one at a time in A6, only when A1 or A2 is refused.
A6_CANDIDATES = ["org.read", "user.global.read", "session.read"]


class Broke(Exception):
    """The trial itself failed: a setup step or an unexpected answer."""


@dataclass(frozen=True)
class Reply:
    status: int
    data: Json

    @property
    def ok(self) -> bool:
        """Any 2xx. A new session answers 201, most other calls 200."""
        return 200 <= self.status < 300

    @property
    def why(self) -> str:
        message = str(self.data.get("message", ""))[:160]
        return f"HTTP {self.status}" + (f", {message}" if message else "")


def _json_object(raw: bytes) -> Json:
    try:
        parsed: object = json.loads(raw.decode("utf-8") or "{}")
    except (UnicodeDecodeError, json.JSONDecodeError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def items(data: Json, key: str = "result") -> list[Json]:
    raw = data.get(key)
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise Broke(f"{key} is not a list")
    return [entry for entry in raw if isinstance(entry, dict)]


def http(
    base: str,
    method: str,
    path: str,
    token: str,
    org: str | None = None,
    body: Json | None = None,
) -> Reply:
    headers = {"authorization": f"Bearer {token}", "accept": "application/json"}
    payload: bytes | None = None
    if body is not None:
        headers["content-type"] = "application/json"
        payload = json.dumps(body).encode("utf-8")
    if org is not None:
        headers["x-zitadel-orgid"] = org
    request = urllib.request.Request(
        base + path, data=payload, method=method, headers=headers
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return Reply(response.status, _json_object(response.read()))
    except urllib.error.HTTPError as error:
        return Reply(error.code, _json_object(error.read()))
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        raise Broke(f"no answer from {path}: {type(error).__name__}") from error


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(
        self,
        req: urllib.request.Request,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> None:
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)


def is_ready(base: str) -> bool:
    try:
        with urllib.request.urlopen(base + "/debug/ready", timeout=5) as response:
            return bool(response.status == 200)
    except (urllib.error.URLError, TimeoutError, OSError):
        return False


def takes_calls(base: str) -> bool:
    """`/debug/ready` answers a moment before calls get through, so make one."""
    try:
        return http(base, "GET", "/management/v1/healthz", "").status < 500
    except Broke:
        return False


def wait_ready(base: str, seconds: int = 240) -> None:
    answered = 0
    for _ in range(seconds):
        answered = answered + 1 if is_ready(base) and takes_calls(base) else 0
        if answered == 3:
            return
        time.sleep(1)
    raise Broke(f"{base} did not become ready")


def address(tag: str) -> str:
    """A made-up address under proof.test: never a real mailbox."""
    return f"{tag}-{secrets.token_hex(4)}@proof.test"


def password() -> str:
    return f"Aa1!{secrets.token_hex(12)}"


class Stack:
    """The compose project and the database, driven through docker compose."""

    def __init__(self, state_dir: Path, config_dir: Path) -> None:
        self.state_dir = state_dir
        self.config_dir = config_dir
        self.env = os.environ.copy()
        self.env.update(
            {
                "PROOF_DB_PASSWORD": secrets.token_hex(16),
                "PROOF_ZITADEL_DB_PASSWORD": secrets.token_hex(16),
                "PROOF_MASTERKEY": secrets.token_hex(16),
                "PROOF_ZITADEL_PORT": str(PORT),
                "PROOF_SINK_PORT": "12525",
                "PROOF_SMTP_USER": "noreply@proof.test",
                "PROOF_SMTP_PASSWORD": secrets.token_hex(16),
                "PROOF_STATE_DIR": str(state_dir),
                "TRIAL_CONFIG_DIR": str(config_dir),
                "TRIAL_ZITADEL_IMAGE": IMAGE_OLD,
                "TRIAL_COPY_IMAGE": IMAGE_OLD,
                "TRIAL_COPY_PORT": str(COPY_PORT),
            }
        )

    def compose(
        self, *args: str, stdin: bytes | None = None, check: bool = True
    ) -> subprocess.CompletedProcess[bytes]:
        command = [
            "docker",
            "compose",
            "-f",
            str(COMPOSE_BASE),
            "-f",
            str(COMPOSE_OVERRIDE),
            *args,
        ]
        proc = subprocess.run(
            command,
            input=stdin,
            capture_output=True,
            env=self.env,
            cwd=str(ROOT),
            check=False,
        )
        if check and proc.returncode != 0:
            tail = redact(proc.stderr.decode("utf-8", "replace")[-400:], self.secrets())
            raise Broke(f"docker compose {args[0]} exited {proc.returncode}: {tail}")
        return proc

    def secrets(self) -> list[str]:
        keys = ("PROOF_DB_PASSWORD", "PROOF_ZITADEL_DB_PASSWORD", "PROOF_MASTERKEY")
        return [self.env[key] for key in keys]

    def psql_raw(
        self, sql: str, db: str = "zitadel"
    ) -> subprocess.CompletedProcess[bytes]:
        return self.compose(
            "exec",
            "-T",
            "db",
            "psql",
            "-U",
            "postgres",
            "-d",
            db,
            "-X",
            "-A",
            "-t",
            "-F",
            "|",
            "-v",
            "ON_ERROR_STOP=1",
            "-f",
            "-",
            stdin=sql.encode("utf-8"),
            check=False,
        )

    def psql(self, sql: str, db: str = "zitadel") -> str:
        proc = self.psql_raw(sql, db)
        if proc.returncode != 0:
            tail = redact(
                proc.stderr.decode("utf-8", "replace").strip()[-300:], self.secrets()
            )
            raise Broke(f"psql failed: {tail}")
        return proc.stdout.decode("utf-8")

    def start(self, image: str, service: str = "zitadel") -> None:
        self.env["TRIAL_ZITADEL_IMAGE"] = image
        self.compose("up", "-d", "--force-recreate", "--no-deps", service)

    def stop(self, service: str = "zitadel") -> None:
        self.compose("stop", service, check=False)


class Trial:
    def __init__(self, stack: Stack, scratch: Path, token_file: Path) -> None:
        self.stack = stack
        self.scratch = scratch
        self.token_file = token_file
        self.base = f"http://localhost:{PORT}"
        self.copy_base = f"http://localhost:{COPY_PORT}"
        self.admin_token = ""
        self.org: dict[str, str] = {}
        self.grant: dict[str, str] = {}
        self.project = ""
        self.client_id = ""
        self.login_tokens: dict[str, str] = {}
        self.columns: list[Column] = []
        self.payload_column = "payload"
        self.results: list[str] = []
        self.secrets_seen: list[str] = []
        self.broken = False
        self.remover = ("", "")
        self.manager = ("", "")

    # ----- answers -------------------------------------------------------

    def answer(self, question: str, finding: str) -> None:
        line = result_line(question, redact(finding, self.secrets_seen))
        emit(line)
        self.results.append(line)

    def progress(self, text: str) -> None:
        emit(f"[{int(time.monotonic() - START)} s used] {text}")

    # ----- calls -----------------------------------------------------------

    def admin(
        self,
        path: str,
        body: Json | None = None,
        org: str | None = None,
        method: str = "POST",
    ) -> Reply:
        return http(self.base, method, path, self.admin_token, org=org, body=body)

    def login_token(self, base: str) -> str:
        if base in self.login_tokens:
            return self.login_tokens[base]
        reply = http(
            base,
            "POST",
            "/management/v1/users/machine",
            self.admin_token,
            body={
                "userName": f"login-{secrets.token_hex(4)}",
                "name": "login",
                "accessTokenType": "ACCESS_TOKEN_TYPE_BEARER",
            },
        )
        user_id = str(reply.data.get("userId", ""))
        if not user_id:
            raise Broke(f"login client user was not made ({reply.why})")
        membership = http(
            base,
            "POST",
            "/admin/v1/members",
            self.admin_token,
            body={"userId": user_id, "roles": ["IAM_LOGIN_CLIENT"]},
        )
        if membership.status != 200:
            raise Broke(f"login client membership: {membership.why}")
        pat = http(
            base,
            "POST",
            f"/management/v1/users/{user_id}/pats",
            self.admin_token,
            body={"expirationDate": "2030-01-01T00:00:00Z"},
        )
        token = str(pat.data.get("token", ""))
        if not token:
            raise Broke(f"login client token was not made ({pat.why})")
        self.secrets_seen.append(token)
        self.login_tokens[base] = token
        return token

    def human_ids(self, token: str, org: str) -> tuple[int, list[str]]:
        ids: list[str] = []
        offset = 0
        while True:
            reply = http(
                self.base,
                "POST",
                "/management/v1/users/_search",
                token,
                org=org,
                body={
                    "query": {
                        "offset": offset,
                        "limit": 100,
                        "asc": True,
                        "sortingColumn": "USER_FIELD_NAME_CREATION_DATE",
                    },
                    "queries": [{"typeQuery": {"type": "TYPE_HUMAN"}}],
                },
            )
            if reply.status != 200:
                return reply.status, ids
            page = items(reply.data)
            if not page:
                break
            ids.extend(str(entry.get("id", "")) for entry in page)
            offset += len(page)
            total = int(reply.data.get("details", {}).get("totalResult", 0) or 0)
            if offset >= total:
                break
        return 200, ids

    def exists(self, token: str, org: str, user_id: str) -> bool:
        reply = http(
            self.base,
            "POST",
            "/management/v1/users/_search",
            token,
            org=org,
            body={"queries": [{"inUserIdsQuery": {"userIds": [user_id]}}]},
        )
        return any(entry.get("id") == user_id for entry in items(reply.data))

    def password_ok(self, base: str, user_id: str, secret: str) -> bool:
        reply = http(
            base,
            "POST",
            "/v2/sessions",
            self.login_token(base),
            body={
                "checks": {
                    "user": {"userId": user_id},
                    "password": {"password": secret},
                }
            },
        )
        return reply.ok

    # ----- setup -----------------------------------------------------------

    def setup(self) -> None:
        self.admin_token = self.token_file.read_text(encoding="utf-8").strip()
        self.secrets_seen.append(self.admin_token)
        owner = http(self.base, "GET", "/management/v1/orgs/me", self.admin_token)
        owner_id = (
            str(owner.data.get("org", {}).get("id", ""))
            if isinstance(owner.data.get("org"), dict)
            else ""
        )
        if owner.status != 200 or not owner_id:
            raise Broke(f"the owner organisation was not found ({owner.why})")
        self.org["owner"] = owner_id
        for name in ("customers", "other"):
            reply = self.admin("/management/v1/orgs", {"name": name})
            if reply.status != 200 or not reply.data.get("id"):
                raise Broke(f"organisation {name} was not made ({reply.why})")
            self.org[name] = str(reply.data["id"])
        project = self.admin(
            "/management/v1/projects",
            {
                "name": "trial-project",
                "projectRoleAssertion": True,
                "projectRoleCheck": True,
                "hasProjectCheck": True,
            },
            org=self.org["owner"],
        )
        self.project = str(project.data.get("id", ""))
        if not self.project:
            raise Broke(f"the trial project was not made ({project.why})")
        role = self.admin(
            f"/management/v1/projects/{self.project}/roles",
            {"roleKey": "reader", "displayName": "reader"},
            org=self.org["owner"],
        )
        if role.status != 200:
            raise Broke(f"role reader was not made ({role.why})")
        for name in ("customers", "other"):
            grant = self.admin(
                f"/management/v1/projects/{self.project}/grants",
                {"grantedOrgId": self.org[name], "roleKeys": ["reader"]},
                org=self.org["owner"],
            )
            if not grant.data.get("grantId"):
                raise Broke(f"project grant to {name} was not made ({grant.why})")
            self.grant[name] = str(grant.data["grantId"])
        app = self.admin(
            f"/management/v1/projects/{self.project}/apps/oidc",
            {
                "name": "trial-app",
                "redirectUris": [REDIRECT],
                "postLogoutRedirectUris": [REDIRECT],
                "responseTypes": ["OIDC_RESPONSE_TYPE_CODE"],
                "grantTypes": ["OIDC_GRANT_TYPE_AUTHORIZATION_CODE"],
                "appType": "OIDC_APP_TYPE_WEB",
                "authMethodType": "OIDC_AUTH_METHOD_TYPE_NONE",
                "version": "OIDC_VERSION_1_0",
                "devMode": True,
                "accessTokenType": "OIDC_TOKEN_TYPE_JWT",
                "accessTokenRoleAssertion": True,
                "idTokenRoleAssertion": True,
                "idTokenUserinfoAssertion": True,
            },
            org=self.org["owner"],
        )
        self.client_id = str(app.data.get("clientId", ""))
        if not self.client_id:
            raise Broke(f"the OIDC application was not made ({app.why})")
        self.remover = self.machine("remover", "customers", "ORG_ACCOUNT_REMOVER")
        self.manager = self.machine("manager", "customers", "ORG_USER_MANAGER")

    def machine(self, name: str, org_name: str, role: str) -> tuple[str, str]:
        """A machine user in the owner organisation, with an access token, made
        a member of `org_name` with one role."""
        made = self.admin(
            "/management/v1/users/machine",
            {
                "userName": f"{name}-{secrets.token_hex(4)}",
                "name": name,
                "accessTokenType": "ACCESS_TOKEN_TYPE_BEARER",
            },
            org=self.org["owner"],
        )
        user_id = str(made.data.get("userId", ""))
        if not user_id:
            raise Broke(f"machine user {name} was not made ({made.why})")
        pat = self.admin(
            f"/management/v1/users/{user_id}/pats",
            {"expirationDate": "2030-01-01T00:00:00Z"},
            org=self.org["owner"],
        )
        token = str(pat.data.get("token", ""))
        if not token:
            raise Broke(f"machine user {name} has no token ({pat.why})")
        self.secrets_seen.append(token)
        member = self.admin(
            "/management/v1/orgs/me/members",
            {"userId": user_id, "roles": [role]},
            org=self.org[org_name],
        )
        if member.status != 200:
            raise Broke(f"membership of {name} in {org_name}: {member.why}")
        return user_id, token

    def person(
        self, org_name: str, tag: str, with_grant: bool = True
    ) -> tuple[str, str, str]:
        """A human with a verified address and a password, optionally with a
        role grant on the trial project. Returns (id, address, password)."""
        addr = address(tag)
        secret = password()
        self.secrets_seen.extend([secret, addr])
        made = self.admin(
            "/management/v1/users/human/_import",
            {
                "userName": f"{tag}-{secrets.token_hex(4)}",
                "profile": {
                    "firstName": f"Given{secrets.token_hex(3)}",
                    "lastName": f"Family{secrets.token_hex(3)}",
                },
                "email": {"email": addr, "isEmailVerified": True},
                "password": secret,
                "passwordChangeRequired": False,
            },
            org=self.org[org_name],
        )
        user_id = str(made.data.get("userId", ""))
        if not user_id:
            raise Broke(f"person {tag} was not made ({made.why})")
        if with_grant:
            grant = self.admin(
                f"/management/v1/users/{user_id}/grants",
                {
                    "projectId": self.project,
                    "projectGrantId": self.grant[org_name],
                    "roleKeys": ["reader"],
                },
                org=self.org[org_name],
            )
            if grant.status != 200:
                raise Broke(f"grant for {tag}: {grant.why}")
        return user_id, addr, secret

    def sign_in(self, base: str, user_id: str, secret: str) -> str:
        verifier = secrets.token_urlsafe(32)
        challenge = (
            base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest())
            .rstrip(b"=")
            .decode()
        )
        query = urllib.parse.urlencode(
            {
                "client_id": self.client_id,
                "redirect_uri": REDIRECT,
                "response_type": "code",
                "scope": f"openid urn:zitadel:iam:org:projects:roles urn:zitadel:iam:org:project:id:{self.project}:aud",
                "code_challenge": challenge,
                "code_challenge_method": "S256",
                "state": "trial",
            }
        )
        try:
            response = _OPENER.open(f"{base}/oauth/v2/authorize?{query}", timeout=30)
            location = response.headers.get("Location", "")
            status = response.status
        except urllib.error.HTTPError as error:
            location = error.headers.get("Location", "") or ""
            status = error.code
        if not location:
            return f"refused at authorize (HTTP {status})"
        parsed = urllib.parse.urlparse(urllib.parse.urljoin(base, location))
        params = dict(urllib.parse.parse_qsl(parsed.query))
        auth_id = next(
            (
                value
                for key, value in params.items()
                if key.lower().startswith("authrequest")
            ),
            "",
        )
        if not auth_id:
            return "refused: no auth request"
        session = http(
            base,
            "POST",
            "/v2/sessions",
            self.login_token(base),
            body={
                "checks": {
                    "user": {"userId": user_id},
                    "password": {"password": secret},
                }
            },
        )
        if not session.ok:
            return f"refused at password session ({session.why})"
        callback = http(
            base,
            "POST",
            f"/v2/oidc/auth_requests/{urllib.parse.quote(auth_id)}",
            self.login_token(base),
            body={
                "session": {
                    "sessionId": session.data.get("sessionId"),
                    "sessionToken": session.data.get("sessionToken"),
                }
            },
        )
        if not callback.ok:
            return f"refused at callback ({callback.why})"
        callback_url = urllib.parse.urlparse(str(callback.data.get("callbackUrl", "")))
        code = dict(urllib.parse.parse_qsl(callback_url.query)).get("code", "")
        if not code:
            return "refused: no code in callback"
        body = urllib.parse.urlencode(
            {
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": REDIRECT,
                "client_id": self.client_id,
                "code_verifier": verifier,
            }
        ).encode()
        request = urllib.request.Request(
            f"{base}/oauth/v2/token",
            data=body,
            method="POST",
            headers={"content-type": "application/x-www-form-urlencoded"},
        )
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                token_reply = _json_object(response.read())
                return (
                    "signed in"
                    if token_reply.get("access_token")
                    else "refused: no token"
                )
        except urllib.error.HTTPError as error:
            return f"refused at token exchange (HTTP {error.code})"

    def sign_in_patiently(self, base: str, user_id: str, secret: str) -> str:
        """The first answer, and when that is a refusal the answer once it works
        or the time is up. A service that rebuilds its tables is behind at first."""
        started = time.monotonic()
        first = self.sign_in(base, user_id, secret)
        result = first
        while result != "signed in" and time.monotonic() - started < SIGN_IN_LIMIT_S:
            time.sleep(5)
            result = self.sign_in(base, user_id, secret)
        if result == first:
            return result
        return f"{result} after {int(time.monotonic() - started)} s (at first {first})"

    # ----- part A ----------------------------------------------------------

    def part_a(self) -> None:
        _, remover_token = self.remover
        customers = self.org["customers"]

        bare_id, _, _ = self.person("customers", "bare", with_grant=False)
        removed = [self.person("customers", f"a{n}") for n in range(5)]
        rich_id, _, rich_pw = self.person("customers", "rich")

        status, ids = self.human_ids(remover_token, customers)
        admin_status, admin_ids = self.human_ids(self.admin_token, customers)
        pages = max(1, -(-len(ids) // 100))
        self.answer(
            "A1",
            f"listing customers as the remover: HTTP {status}, {len(ids)} humans in {pages} page(s); the admin listing sees {len(admin_ids)} (HTTP {admin_status})",
        )
        a1_ok = status == 200

        delete = http(
            self.base,
            "DELETE",
            f"/management/v1/users/{bare_id}",
            remover_token,
            org=customers,
        )
        gone = False
        for _ in range(GONE_LIMIT_MS // POLL_MS):
            gone = not self.exists(self.admin_token, customers, bare_id)
            if gone:
                break
            time.sleep(POLL_MS / 1000)
        self.answer(
            "A2",
            f"removing one bare person as the remover: HTTP {delete.status}; gone when read as admin: {'yes' if gone else 'no'}",
        )
        a2_ok = delete.status == 200 and gone

        for number, (user_id, _, _) in enumerate(removed, start=1):
            started = time.monotonic()
            reply = http(
                self.base,
                "DELETE",
                f"/management/v1/users/{user_id}",
                remover_token,
                org=customers,
            )
            elapsed: int | None = None
            while (time.monotonic() - started) * 1000 < GONE_LIMIT_MS:
                if not self.exists(remover_token, customers, user_id):
                    elapsed = int((time.monotonic() - started) * 1000)
                    break
                time.sleep(POLL_MS / 1000)
            where = (
                f"gone from the remover's search after {elapsed} ms"
                if elapsed is not None
                else f"still there after {GONE_LIMIT_MS} ms"
            )
            self.answer(f"A3.{number}", f"delete HTTP {reply.status}; {where}")

        if not (a1_ok and a2_ok):
            self.part_a6(customers, remover_token)

        self.part_a_refusals("A4", remover_token)
        manager_token = self.manager[1]
        self.part_a_refusals("A5", manager_token)

        # The session is opened first, so the removal finds it open.
        session_id = self.open_session(rich_id, rich_pw)
        if not session_id:
            raise Broke("the open session for the A7 person was not made")
        remaining = http(
            self.base,
            "DELETE",
            f"/management/v1/users/{rich_id}",
            remover_token,
            org=customers,
        )
        session_after = http(
            self.base, "GET", f"/v2/sessions/{session_id}", self.login_token(self.base)
        )
        self.answer(
            "A7",
            f"removing a person with a role grant, an open session and a verified address: HTTP {remaining.status}; "
            f"the session read after removal: HTTP {session_after.status}",
        )

    def open_session(self, user_id: str, secret: str) -> str:
        reply = http(
            self.base,
            "POST",
            "/v2/sessions",
            self.login_token(self.base),
            body={
                "checks": {
                    "user": {"userId": user_id},
                    "password": {"password": secret},
                }
            },
        )
        return str(reply.data.get("sessionId", ""))

    def snapshot(
        self, target: str, secret: str, other_target: str
    ) -> tuple[object, ...]:
        customers, other = self.org["customers"], self.org["other"]
        _, customer_ids = self.human_ids(self.admin_token, customers)
        _, other_ids = self.human_ids(self.admin_token, other)
        record = self.admin(
            "/management/v1/users/_search",
            {"queries": [{"inUserIdsQuery": {"userIds": [target]}}]},
            org=customers,
        )
        orgs = self.admin("/admin/v1/orgs/_search", {})
        return (
            tuple(sorted(customer_ids)),
            tuple(sorted(other_ids)),
            json.dumps(items(record.data), sort_keys=True),
            len(items(orgs.data)),
            self.exists(self.admin_token, self.org["owner"], self.remover[0]),
            self.exists(self.admin_token, self.org["owner"], self.manager[0]),
            self.password_ok(self.base, target, secret),
            other_target,
        )

    def part_a_refusals(self, prefix: str, token: str) -> None:
        customers = self.org["customers"]
        other = self.org["other"]
        owner = self.org["owner"]
        target, target_addr, target_pw = self.person("customers", f"{prefix.lower()}t")
        del target_addr
        outsider, _, outsider_pw = self.person("other", f"{prefix.lower()}o")
        del outsider_pw
        self_id = self.remover[0] if prefix == "A4" else self.manager[0]
        new_pw = password()
        self.secrets_seen.append(new_pw)
        new_person = {
            "userName": f"made-{secrets.token_hex(4)}",
            "profile": {"firstName": "Made", "lastName": "Person"},
            "email": {"email": address("made"), "isEmailVerified": True},
            "password": new_pw,
            "passwordChangeRequired": False,
        }
        calls: list[tuple[str, str, str, Json | None, str]] = [
            (
                "set password",
                "POST",
                f"/management/v1/users/{target}/password",
                {"password": new_pw, "noChangeRequired": True},
                customers,
            ),
            (
                "change address",
                "PUT",
                f"/management/v1/users/{target}/email",
                {"email": address("changed"), "isEmailVerified": True},
                customers,
            ),
            (
                "make a person",
                "POST",
                "/management/v1/users/human/_import",
                new_person,
                customers,
            ),
            (
                "deactivate a person",
                "POST",
                f"/management/v1/users/{target}/_deactivate",
                {},
                customers,
            ),
            (
                "add a member to the organisation",
                "POST",
                "/management/v1/orgs/me/members",
                {"userId": outsider, "roles": ["ORG_USER_MANAGER"]},
                customers,
            ),
            (
                "list people of other",
                "POST",
                "/management/v1/users/_search",
                {"queries": [{"typeQuery": {"type": "TYPE_HUMAN"}}]},
                other,
            ),
            (
                "remove a person of other",
                "DELETE",
                f"/management/v1/users/{outsider}",
                None,
                other,
            ),
            (
                "list organisations",
                "POST",
                "/v2/organizations/_search",
                {},
                "",
            ),
            (
                "list every organisation of the service",
                "POST",
                "/admin/v1/orgs/_search",
                {},
                "",
            ),
            (
                "read the machine user itself",
                "GET",
                f"/management/v1/users/{self_id}",
                None,
                owner,
            ),
            (
                "remove the machine user itself",
                "DELETE",
                f"/management/v1/users/{self_id}",
                None,
                owner,
            ),
        ]
        time.sleep(SETTLE_SECONDS)
        for number, (label, method, path, body, org) in enumerate(calls, start=1):
            before = self.snapshot(target, target_pw, outsider)
            reply = http(self.base, method, path, token, org=org or None, body=body)
            # The searches lag behind a write, so a change is given time to show.
            time.sleep(SETTLE_SECONDS)
            after = self.snapshot(target, target_pw, outsider)
            changed = before != after
            extra = ""
            if label == "list people of other" and reply.status == 200:
                extra = f"; {len(items(reply.data))} people listed"
            if label.startswith("list ") and "organisation" in label and reply.ok:
                extra = f"; {len(items(reply.data))} organisations listed"
            self.answer(
                f"{prefix}.{number}",
                f"{label}: {reply.why}{extra}; nothing changed: {'no' if changed else 'yes'}",
            )

    def part_a6(self, customers: str, token: str) -> None:
        """Only when A1 or A2 is refused: the smallest single permission that
        makes both work. Each candidate costs a restart with a new config."""
        defaults = self.defaults_text()
        found = "none of the candidates was enough"
        try:
            for permission in A6_CANDIDATES:
                config = build_role_config(
                    defaults, ROLE, [*ROLE_PERMISSIONS, permission]
                )
                (self.stack.config_dir / "roles.yaml").write_text(
                    config.text, encoding="utf-8"
                )
                self.stack.start(IMAGE_OLD)
                wait_ready(self.base)
                status, _ = self.human_ids(token, customers)
                victim, _, _ = self.person("customers", "a6")
                delete = http(
                    self.base,
                    "DELETE",
                    f"/management/v1/users/{victim}",
                    token,
                    org=customers,
                )
                if status == 200 and delete.status == 200:
                    found = f"adding {permission} to {ROLE} is enough (listing HTTP {status}, removal HTTP {delete.status})"
                    break
        finally:
            baseline = build_role_config(defaults, ROLE, ROLE_PERMISSIONS)
            (self.stack.config_dir / "roles.yaml").write_text(
                baseline.text, encoding="utf-8"
            )
            self.stack.start(IMAGE_OLD)
            wait_ready(self.base)
        self.answer("A6", found)

    def defaults_text(self) -> str:
        path = self.scratch / "defaults.yaml"
        if not path.exists():
            with urllib.request.urlopen(DEFAULTS_URL, timeout=60) as response:
                path.write_bytes(response.read())
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        if digest != DEFAULTS_SHA256:
            raise Broke(
                "cmd/defaults.yaml at v4.19.4 does not have the pinned checksum"
            )
        return path.read_text(encoding="utf-8")

    # ----- part B ----------------------------------------------------------

    def load_columns(self) -> None:
        """Every column that can hold text, classified from the catalogue. The
        coverage lines say what was searched and what was left out."""
        text = self.stack.psql(CATALOG_SQL)
        self.columns = []
        scanned: set[tuple[str, str]] = set()
        tables: set[tuple[str, str]] = set()
        searched: dict[str, int] = {}
        left_out: dict[str, int] = {}
        for line in text.splitlines():
            if not line.strip():
                continue
            (
                schema,
                table,
                column,
                typname,
                typtype,
                typcategory,
                base,
                base_typtype,
                elem,
            ) = line.split("|")
            scanned.add((f"{schema}.{table}", column))
            tables.add((schema, table))
            kind = classify_column(
                typname, typtype, typcategory, base, base_typtype, elem
            )
            if kind is None:
                if typcategory == "A":
                    label = f"{elem}[]"
                elif typtype == "d" and base:
                    label = f"domain over {base}"
                else:
                    label = typname
                left_out[label] = left_out.get(label, 0) + 1
                continue
            searched[kind] = searched.get(kind, 0) + 1
            self.columns.append(Column(schema, table, column, kind))
        event_cols = {column for name, column in scanned if name == EVENT_TABLE}
        for required in EVENT_COLUMNS:
            if required not in event_cols:
                raise Broke(
                    f"{EVENT_TABLE} has no column {required}; columns are {sorted(event_cols)}"
                )
        if "payload" in event_cols:
            self.payload_column = "payload"
        elif "event_data" in event_cols:
            self.payload_column = "event_data"
        else:
            raise Broke(f"{EVENT_TABLE} has no payload column")
        searched_tables = {(c.schema, c.table) for c in self.columns}
        large = self.stack.psql("SELECT count(*) FROM pg_largeobject_metadata;").strip()
        self.answer(
            "B1.coverage",
            f"searched {len(self.columns)} column(s) in {len(searched_tables)} table(s), "
            f"of {len(scanned)} column(s) in {len(tables)} table(s) scanned; "
            f"searched kinds: {counts(searched)}; left out types: {counts(left_out) or 'none'}; "
            "views are not searched (they hold no rows of their own)",
        )
        self.answer(
            "B1.large-objects",
            f"the database has {large} large object(s); their bytes are not searched by the column search",
        )

    def hash_of(self, user_id: str) -> str:
        """The stored password hash of a user, read only to be searched for.
        Its value is never printed."""
        text = self.stack.psql(
            "SELECT row_to_json(t) FROM (SELECT "
            + self.payload_column
            + " AS payload FROM "
            + EVENT_TABLE
            + " WHERE aggregate_id = "
            + sql_text(user_id)
            + ") t;"
        )
        for line in text.splitlines():
            if not line.strip():
                continue
            payload = json.loads(line).get("payload", {})
            if isinstance(payload, dict):
                encoded = payload.get("encodedHash")
                if isinstance(encoded, str) and encoded:
                    return encoded
        return ""

    def search(self, label: str, value: str) -> list[Hit]:
        if not value:
            return []
        sql = search_sql(self.columns, sql_text(value))
        if sql is None:
            return []
        hits = parse_hits(self.stack.psql(sql))
        for hit in hits:
            print(f"  {label}: {hit.table}.{hit.column} rows={hit.rows}", flush=True)
        return hits

    def event_types_with(self, value: str) -> list[str]:
        if not value:
            return []
        text = self.stack.psql(
            f"SELECT DISTINCT event_type FROM {EVENT_TABLE} WHERE strpos({self.payload_column}::text, {sql_text(value)}) > 0 ORDER BY 1;"
        )
        return [line for line in text.splitlines() if line.strip()]

    def search_all(self, tag: str, values: dict[str, str]) -> dict[str, list[Hit]]:
        out: dict[str, list[Hit]] = {}
        for label, value in values.items():
            if not value:
                self.answer(
                    f"B1.{tag}.{label}",
                    "not searched: the value is not in the event payload",
                )
                out[label] = []
                continue
            hits = self.search(f"{tag}/{label}", value)
            out[label] = hits
            total = sum(hit.rows for hit in hits)
            where = (
                ", ".join(f"{hit.table}.{hit.column} ({hit.rows})" for hit in hits)
                or "nowhere"
            )
            types = self.event_types_with(value)
            types_text = f"; event types: {', '.join(types)}" if types else ""
            self.answer(
                f"B1.{tag}.{label}",
                f"found in {len(hits)} column(s), {total} row(s): {where}{types_text}",
            )
        return out

    def dump(self, path: Path) -> None:
        proc = self.stack.compose(
            "exec",
            "-T",
            "db",
            "pg_dump",
            "-U",
            "postgres",
            "-Fc",
            "zitadel",
            check=False,
        )
        if proc.returncode != 0:
            raise Broke(f"pg_dump exited {proc.returncode}")
        path.write_bytes(proc.stdout)

    def restore(self, path: Path, db: str, clean: bool) -> None:
        args = [
            "exec",
            "-T",
            "db",
            "pg_restore",
            "-U",
            "postgres",
            "-d",
            db,
            "--exit-on-error",
        ]
        if clean:
            args += ["--clean", "--if-exists"]
        with path.open("rb") as stream:
            command = [
                "docker",
                "compose",
                "-f",
                str(COMPOSE_BASE),
                "-f",
                str(COMPOSE_OVERRIDE),
                *args,
            ]
            proc = subprocess.run(
                command,
                stdin=stream,
                capture_output=True,
                env=self.stack.env,
                cwd=str(ROOT),
                check=False,
            )
        if proc.returncode != 0:
            tail = redact(
                proc.stderr.decode("utf-8", "replace")[-300:], self.stack.secrets()
            )
            raise Broke(f"pg_restore into {db} exited {proc.returncode}: {tail}")

    def blank_rows(self, rows: list[Json]) -> int:
        """Blanks the personal values of each event row in one transaction, and
        returns how many rows it changed. A row with nothing personal is left alone."""
        statements = ["BEGIN;"]
        changed = 0
        for row in rows:
            cleaned = blank_payload(row["payload"])
            if cleaned == row["payload"]:
                continue
            changed += 1
            statements.append(
                f"UPDATE {EVENT_TABLE} SET {self.payload_column} = {sql_text(json.dumps(cleaned))}::jsonb "
                f"WHERE instance_id = {sql_text(str(row['instance_id']))} "
                f"AND aggregate_type = {sql_text(str(row['aggregate_type']))} "
                f"AND aggregate_id = {sql_text(str(row['aggregate_id']))} "
                f"AND sequence = {int(row['sequence'])};"
            )
        statements.append("COMMIT;")
        proc = self.stack.psql_raw("\n".join(statements))
        if proc.returncode != 0:
            message = proc.stderr.decode("utf-8", "replace").strip().splitlines()
            first = message[0] if message else "no message"
            raise Broke(
                f"the blanking write was refused: {redact(first[:200], self.stack.secrets() + self.secrets_seen)}"
            )
        return changed

    def event_rows(self, user_id: str) -> list[Json]:
        text = self.stack.psql(
            "SELECT row_to_json(t) FROM (SELECT instance_id, aggregate_type, aggregate_id, sequence, "
            f"{self.payload_column} AS payload FROM {EVENT_TABLE} WHERE aggregate_id = {sql_text(user_id)}) t;"
        )
        rows: list[Json] = []
        for line in text.splitlines():
            if line.strip():
                rows.append(json.loads(line))
        return rows

    def rows_by_ids(self, ids: list[Json]) -> list[Json]:
        rows: list[Json] = []
        for key in ids:
            text = self.stack.psql(
                "SELECT row_to_json(t) FROM (SELECT instance_id, aggregate_type, aggregate_id, sequence, "
                f"{self.payload_column} AS payload FROM {EVENT_TABLE} WHERE instance_id = {sql_text(str(key['instance_id']))} "
                f"AND aggregate_type = {sql_text(str(key['aggregate_type']))} AND aggregate_id = {sql_text(str(key['aggregate_id']))} "
                f"AND sequence = {int(key['sequence'])}) t;"
            )
            rows.extend(json.loads(line) for line in text.splitlines() if line.strip())
        return rows

    def service_check(
        self,
        phase: str,
        base: str,
        subject: tuple[str, str, str],
        since: str,
        control: tuple[str, str],
    ) -> None:
        """B4: does the service answer, sign the control in, and make a new
        person with a fresh address; do the removed person's events read; what
        errors since. The removed address is not used here (see B10)."""
        ready = is_ready(base)
        control_result = self.sign_in_patiently(base, control[0], control[1])
        fresh = address("again")
        self.secrets_seen.append(fresh)
        made = self.admin(
            "/management/v1/users/human/_import",
            {
                "userName": f"again-{secrets.token_hex(4)}",
                "profile": {"firstName": "Again", "lastName": "Person"},
                "email": {"email": fresh, "isEmailVerified": True},
                "password": password(),
                "passwordChangeRequired": False,
            },
            org=self.org["customers"],
        )
        events = http(
            base,
            "POST",
            "/admin/v1/events/_search",
            self.admin_token,
            body={"aggregateId": subject[0], "limit": 100},
        )
        events_text = f"HTTP {events.status}" + (
            f", {len(items(events.data, 'events'))} event(s)" if events.ok else ""
        )
        self.answer(
            f"B4.{phase}",
            f"ready: {'yes' if ready else 'no'}; control sign-in: {control_result}; new person with a fresh address: HTTP {made.status}; removed person's events: {events_text}; error lines since blanking: {self.error_lines(since, subject)}",
        )

    def error_lines(self, since: str, subject: tuple[str, str, str]) -> str:
        proc = self.stack.compose(
            "logs", "--no-color", "--since", since, "zitadel", check=False
        )
        lines = proc.stdout.decode("utf-8", "replace").splitlines()
        errors = [line for line in lines if is_error_line(line)]
        messages: list[str] = []
        for line in errors:
            message = log_message(line)
            clean = redact(message, [subject[1], *self.secrets_seen])[:160]
            if clean not in messages:
                messages.append(clean)
        detail = " | ".join(messages[:5]) if messages else "none"
        return f"{len(errors)} ({detail})"

    def part_b(self) -> None:
        customers = self.org["customers"]
        subject_id, subject_addr, subject_pw = self.person("customers", "subject")
        subject = (subject_id, subject_addr, subject_pw)
        second_id, _, _ = self.person("customers", "second")
        control_id, control_addr, control_pw = self.person("customers", "control")
        control = (control_id, control_pw)
        del control_addr

        signed = self.sign_in(self.base, subject_id, subject_pw)
        self.answer("B0.sign-in", f"subject signs in once: {signed}")
        reset = http(
            self.base,
            "POST",
            f"/v2/users/{subject_id}/password_reset",
            self.admin_token,
            body={"returnCode": {}},
        )
        self.answer(
            "B0.reset",
            f"password reset started: HTTP {reset.status} (the code is returned to the caller, not mailed)",
        )
        removed = http(
            self.base,
            "DELETE",
            f"/management/v1/users/{subject_id}",
            self.admin_token,
            org=customers,
        )
        second = self.admin(
            f"/management/v1/users/{second_id}", org=customers, method="DELETE"
        )
        self.answer(
            "B0.remove",
            f"subject removed: HTTP {removed.status}; a second person removed: HTTP {second.status}",
        )

        self.load_columns()
        values = {
            "address": subject_addr,
            "given name": self.name_of(subject_id, "firstName"),
            "family name": self.name_of(subject_id, "lastName"),
            "login name": self.login_name_of(subject_id),
            "password hash": self.hash_of(subject_id),
        }
        self.search_all("before", values)

        dump_path = self.scratch / "older-copy.dump"
        self.dump(dump_path)
        digest = hashlib.sha256(dump_path.read_bytes()).hexdigest()
        self.answer(
            "B2",
            f"pg_dump of the database taken: {dump_path.stat().st_size} bytes, sha256 {digest[:12]}",
        )

        ids = [
            {
                "instance_id": row["instance_id"],
                "aggregate_type": row["aggregate_type"],
                "aggregate_id": row["aggregate_id"],
                "sequence": row["sequence"],
            }
            for row in [*self.event_rows(subject_id), *self.event_rows(second_id)]
        ]
        (self.scratch / "event-ids.json").write_text(json.dumps(ids), encoding="utf-8")
        since = datetime.now(UTC).isoformat(timespec="seconds")
        rows = [*self.event_rows(subject_id), *self.event_rows(second_id)]
        changed = self.blank_rows(rows)
        self.answer(
            "B3.blank",
            f"blanked the personal values in {changed} of the two removed people's {len(rows)} event row(s), all with the same marker",
        )
        self.search_all("after-blank", values)

        self.service_check("initial", self.base, subject, since, control)
        self.stack.start(IMAGE_OLD)
        wait_ready(self.base)
        self.answer("B5", "zitadel restarted (same image, same config)")
        self.service_check("after-B5", self.base, subject, since, control)

        blanked_path = self.scratch / "blanked.dump"
        self.dump(blanked_path)

        def upgraded() -> None:
            self.upgrade(subject, since, control)
            self.same_address_again(subject[1])

        def rebuilt(name: str, path: Path) -> None:
            """The same rebuild twice: only the blanking differs."""
            self.restore_older(path)
            started = datetime.now(UTC).isoformat(timespec="seconds")
            self.rebuild_projections(name, subject_id)
            self.service_check(f"after-{name}", self.base, subject, started, control)

        def restored() -> None:
            self.restore_older(dump_path)
            self.answer("B8.restore", "older copy restored into the v4.19.4 service")
            self.search_all("restored", values)
            self.blank_from_ids(subject_addr, values)
            since_restore = datetime.now(UTC).isoformat(timespec="seconds")
            self.service_check("after-B8", self.base, subject, since_restore, control)

        self.step(
            "B7.control",
            lambda: self.upgrade_control(dump_path, subject, since, control),
        )
        self.step("B7", upgraded)
        self.step("B6.control", lambda: rebuilt("B6.control", dump_path))
        self.step("B6", lambda: rebuilt("B6", blanked_path))
        self.step("B8", restored)
        self.step("B9", self.schema_facts)

    def step(self, name: str, run: Callable[[], None]) -> None:
        """One step whose failure is an answer and does not stop the next one."""
        try:
            run()
        except Exception as error:  # noqa: BLE001 - see above
            self.broken = True
            self.answer(
                f"TRIAL.{name}", f"trial broke ({type(error).__name__}): {error}"
            )
            self.last_logs()

    def name_of(self, user_id: str, key: str) -> str:
        text = self.stack.psql(
            f"SELECT row_to_json(t) FROM (SELECT payload FROM {EVENT_TABLE} WHERE aggregate_id = {sql_text(user_id)}) t;"
        )
        for line in text.splitlines():
            if not line.strip():
                continue
            payload = json.loads(line).get("payload", {})
            if (
                isinstance(payload, dict)
                and isinstance(payload.get(key), str)
                and payload.get(key)
            ):
                return str(payload[key])
        return ""

    def login_name_of(self, user_id: str) -> str:
        return self.name_of(user_id, "userName")

    def table_rows(self, tables: list[str]) -> dict[str, int]:
        text = self.stack.psql(
            " UNION ALL ".join(
                f"SELECT {sql_text(name)}, count(*) FROM {name}" for name in tables
            )
            + ";"
        )
        pairs = [line.split("|") for line in text.splitlines() if line.strip()]
        return {name: int(count) for name, count in pairs}

    def rebuild_projections(self, name: str, subject_id: str) -> None:
        """B6: empty the working tables and their place in the event log, so
        the service fills them again from its events. It reads its place from
        projections.current_states and, with no row there, starts at the first
        event (internal/eventstore/handler/v2/state.go)."""
        self.stack.stop("zitadel")
        tables = [line for line in self.stack.psql(REBUILT_SQL).splitlines() if line]
        if not any(table.startswith("projections.users") for table in tables):
            raise Broke(f"the people table is not among the {len(tables)} to rebuild")
        before = self.table_rows(tables)
        # Some tables carry a trigger that keeps a count and refuses a TRUNCATE.
        self.stack.psql(
            "SET session_replication_role = replica;\n"
            f"TRUNCATE {', '.join(tables)};\n"
            f"{REBUILT_WITH}DELETE FROM projections.current_states WHERE projection_name IN (SELECT n FROM p);"
        )
        emptied = sum(self.table_rows(tables).values())
        if emptied:
            raise Broke(f"{emptied} row(s) were left after the emptying")
        self.stack.start(IMAGE_OLD)
        started = time.monotonic()
        wait_ready(self.base)
        after = self.table_rows(tables)
        while after != before and time.monotonic() - started < REBUILD_LIMIT_S:
            time.sleep(5)
            after = self.table_rows(tables)
        differ = [
            f"{table} {before[table]} to {after[table]}"
            for table in tables
            if before[table] != after[table]
        ]
        failed = self.stack.psql(
            "SELECT count(*), count(*) FILTER (WHERE aggregate_id = "
            f"{sql_text(subject_id)}) FROM projections.failed_events2;"
        ).strip()
        total, of_subject = failed.split("|")
        self.answer(
            name,
            f"{len(tables)} working table(s) with {sum(before.values())} row(s) emptied and filled again from the events; "
            f"after {int(time.monotonic() - started)} s {len(tables) - len(differ)} hold as many rows as before; "
            f"different: {', '.join(differ) or 'none'}; events the service could not process: {total}, of the removed person: {of_subject}",
        )

    def upgrade_control(
        self,
        dump_path: Path,
        subject: tuple[str, str, str],
        since: str,
        control: tuple[str, str],
    ) -> None:
        """B7 control: the same upgrade on a copy of the dump taken before any
        blanking. If this fails too, the upgrade fails by itself."""
        self.stack.compose(
            "exec",
            "-T",
            "db",
            "createdb",
            "-U",
            "postgres",
            "zitadel_copy",
            check=False,
        )
        self.restore(dump_path, "zitadel_copy", clean=False)
        self.stack.env["TRIAL_COPY_IMAGE"] = IMAGE_NEW_TAG
        started = datetime.now(UTC).isoformat(timespec="seconds")
        self.stack.compose("up", "-d", "--no-deps", "zitadel-copy")
        wait_ready(self.copy_base)
        self.service_check_copy(subject, started, control)
        self.stack.compose("stop", "zitadel-copy", check=False)
        self.stack.compose("rm", "-f", "zitadel-copy", check=False)
        self.stack.compose(
            "exec", "-T", "db", "dropdb", "-U", "postgres", "zitadel_copy", check=False
        )

    def service_check_copy(
        self, subject: tuple[str, str, str], since: str, control: tuple[str, str]
    ) -> None:
        ready = is_ready(self.copy_base)
        signed = self.sign_in_patiently(self.copy_base, control[0], control[1])
        self.answer(
            "B7.control",
            f"copy of the pre-blanking dump upgraded to v4.23.2: ready: {'yes' if ready else 'no'}; control sign-in: {signed}; error lines since start: {self.error_lines_of('zitadel-copy', since, subject)}",
        )

    def error_lines_of(
        self, service: str, since: str, subject: tuple[str, str, str]
    ) -> str:
        proc = self.stack.compose(
            "logs", "--no-color", "--since", since, service, check=False
        )
        errors = [
            line
            for line in proc.stdout.decode("utf-8", "replace").splitlines()
            if is_error_line(line)
        ]
        return str(len(errors))

    def upgrade(
        self, subject: tuple[str, str, str], since: str, control: tuple[str, str]
    ) -> None:
        pull = subprocess.run(
            ["docker", "pull", IMAGE_NEW_TAG],
            capture_output=True,
            env=self.stack.env,
            check=False,
        )
        if pull.returncode != 0:
            raise Broke("pulling the upgrade image failed")
        inspect = subprocess.run(
            [
                "docker",
                "image",
                "inspect",
                "--format",
                "{{index .RepoDigests 0}}",
                IMAGE_NEW_TAG,
            ],
            capture_output=True,
            env=self.stack.env,
            check=False,
        )
        digest = (
            inspect.stdout.decode("utf-8", "replace").strip() or "no digest reported"
        )
        self.answer("B7.digest", f"upgrade image {IMAGE_NEW_TAG} resolves to {digest}")
        started = datetime.now(UTC).isoformat(timespec="seconds")
        self.stack.start(digest if "@sha256:" in digest else IMAGE_NEW_TAG)
        wait_ready(self.base)
        self.service_check("after-B7", self.base, subject, started, control)

    def same_address_again(self, subject_addr: str) -> None:
        """B10: may the removed address sign up again? Run once, on the blanked
        and upgraded database, and nothing is searched on that database after it.
        The restore in B8 replaces the database, so the person made here is gone
        from the restored copy."""
        made = self.admin(
            "/management/v1/users/human/_import",
            {
                "userName": f"again-{secrets.token_hex(4)}",
                "profile": {"firstName": "Again", "lastName": "Person"},
                "email": {"email": subject_addr, "isEmailVerified": True},
                "password": password(),
                "passwordChangeRequired": False,
            },
            org=self.org["customers"],
        )
        self.answer(
            "B10",
            f"may the same address sign up again after the blanking: HTTP {made.status} "
            "(a 200 means yes; the person made here is removed by the B8 restore)",
        )

    def restore_older(self, dump_path: Path) -> None:
        """Back to the v4.19.4 service on a dump taken earlier in this run."""
        self.stack.stop("zitadel")
        self.stack.compose(
            "exec",
            "-T",
            "db",
            "dropdb",
            "-U",
            "postgres",
            "--if-exists",
            "zitadel",
            check=False,
        )
        self.stack.compose(
            "exec", "-T", "db", "createdb", "-U", "postgres", "zitadel", check=False
        )
        self.restore(dump_path, "zitadel", clean=False)
        self.stack.start(IMAGE_OLD)
        wait_ready(self.base)

    def blank_from_ids(self, subject_addr: str, values: dict[str, str]) -> None:
        raw = json.loads((self.scratch / "event-ids.json").read_text(encoding="utf-8"))
        ids: list[Json] = [dict(entry) for entry in raw]
        rows = self.rows_by_ids(ids)
        changed = self.blank_rows(rows)
        self.answer(
            "B8.blank",
            f"blanked again from a list of {len(ids)} event id(s) kept outside the database; {len(rows)} row(s) read back, {changed} changed",
        )
        self.search_all("after-restore-blank", values)

    def schema_facts(self) -> None:
        """B9: trigger or rule on the event table that would stop an UPDATE."""
        triggers = self.stack.psql(
            f"SELECT tgname FROM pg_trigger WHERE tgrelid = '{EVENT_TABLE}'::regclass AND NOT tgisinternal ORDER BY 1;"
        )
        rules = self.stack.psql(
            "SELECT rulename FROM pg_rules WHERE schemaname = 'eventstore' AND tablename = 'events2' ORDER BY 1;"
        )
        columns = self.stack.psql(
            "SELECT string_agg(column_name, ', ' ORDER BY ordinal_position) FROM information_schema.columns "
            "WHERE table_schema = 'eventstore' AND table_name = 'events2';"
        ).strip()
        trig_names = [line for line in triggers.splitlines() if line.strip()]
        rule_names = [line for line in rules.splitlines() if line.strip()]
        self.answer(
            "B9",
            f"{EVENT_TABLE}: {len(trig_names)} user trigger(s) {trig_names or ''}, {len(rule_names)} rule(s) {rule_names or ''}; "
            f"columns: {columns} (a checksum or signature over a row would need one)",
        )

    def config_was_read(self) -> None:
        """The service starts without a config file it cannot read, so ask."""
        proc = self.stack.compose("logs", "--no-color", "zitadel", check=False)
        logs = proc.stdout.decode("utf-8", "replace")
        if "unable to read config file" in logs:
            raise Broke("the service could not read its config file")

    def last_logs(self) -> None:
        """What the service logged last, for a run that broke. Not an answer."""
        proc = self.stack.compose(
            "logs", "--no-color", "--tail", "25", "zitadel", check=False
        )
        text = proc.stdout.decode("utf-8", "replace")
        hidden = [*self.stack.secrets(), *self.secrets_seen]
        for line in redact(text, hidden).splitlines():
            print(f"  log: {line[:400]}", flush=True)

    def finish(self) -> None:
        emit("")
        emit("=== ALL RESULTS ===")
        for line in self.results:
            emit(line)
        if SUMMARY:
            with open(SUMMARY, "a", encoding="utf-8") as handle:
                handle.write("```\n\n### All results again\n\n```\n")
                for line in self.results:
                    handle.write(line + "\n")
                handle.write("```\n")


def main() -> int:
    state_dir = Path(
        tempfile.mkdtemp(prefix="idtrial-state-", dir=os.environ.get("RUNNER_TEMP"))
    )
    config_dir = Path(
        tempfile.mkdtemp(prefix="idtrial-config-", dir=os.environ.get("RUNNER_TEMP"))
    )
    scratch = Path(
        tempfile.mkdtemp(prefix="idtrial-scratch-", dir=os.environ.get("RUNNER_TEMP"))
    )
    state_dir.chmod(0o777)
    # The service runs as another user: a folder only the runner can open leaves
    # it on its built-in roles, with no more than a warning in its log.
    config_dir.chmod(0o755)
    if SUMMARY:
        with open(SUMMARY, "a", encoding="utf-8") as handle:
            handle.write("## Identity erasure trial (draft, never merged)\n\n```\n")
    stack = Stack(state_dir, config_dir)
    trial = Trial(stack, scratch, state_dir / "reconciler.pat")
    broke = False
    try:
        trial.progress("setup starts")
        (config_dir / "roles.yaml").write_text(
            build_role_config(trial.defaults_text(), ROLE, ROLE_PERMISSIONS).text,
            encoding="utf-8",
        )
        stack.compose("up", "-d", "db", "zitadel")
        wait_ready(trial.base)
        for _ in range(60):
            pat = state_dir / "reconciler.pat"
            if pat.exists() and pat.stat().st_size > 0:
                break
            time.sleep(2)
        trial.config_was_read()
        trial.setup()
    except Exception as error:  # noqa: BLE001 - a broken part must not stop the rest
        broke = True
        trial.answer("TRIAL.setup", f"trial broke ({type(error).__name__}): {error}")
        trial.last_logs()
    else:
        # A part that breaks does not stop the next one: the job goes red at the end.
        for name, part in (("A", trial.part_a), ("B", trial.part_b)):
            trial.progress(f"part {name} starts")
            try:
                part()
            except Exception as error:  # noqa: BLE001 - a broken part must not stop the rest
                broke = True
                trial.answer(
                    f"TRIAL.{name}", f"trial broke ({type(error).__name__}): {error}"
                )
                trial.last_logs()
            trial.progress(f"part {name} ends")
    finally:
        trial.finish()
        stack.compose("down", "--volumes", "--remove-orphans", check=False)
        shutil.rmtree(state_dir, ignore_errors=True)
    return 1 if broke or trial.broken else 0


if __name__ == "__main__":
    sys.exit(main())

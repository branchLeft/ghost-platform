#!/usr/bin/env python3
"""Proof stand-in for one colour's Ghost Admin API, listening on loopback.

The broker's real Admin client (services/broker/src/ghostAdmin/client.ts) builds
a fresh site over HTTP: setup, the owner's session, the owner's staff access
token, settings, and the due-diligence reader. The site image itself cannot run
in this container, so this answers those calls on one slot port, which is what
lets a real start finish. It keeps the Admin API's response shapes and the
settings read-back, but it does not verify the Admin API token's signature.

One process serves one port, for one first build. Usage: ghost-stand-in.py <port>
"""

import json
import secrets
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlsplit

ADMIN = "/ghost/api/admin"


class Site:
    def __init__(self) -> None:
        self.set_up = False
        self.owner_id = secrets.token_hex(12)  # 24 hex characters, as the client expects
        self.secret = secrets.token_hex(32)  # 64 hex characters
        self.session = secrets.token_hex(16)


SITE = Site()


class Handler(BaseHTTPRequestHandler):
    def _send(self, status: int, body: Any = None, headers: dict[str, str] | None = None) -> None:
        data = b"" if body is None else json.dumps(body).encode("utf-8")
        self.send_response(status)
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        if body is not None:
            self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _read_json(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0") or 0)
        raw = self.rfile.read(length) if length else b""
        if not raw:
            return {}
        parsed: Any = json.loads(raw.decode("utf-8"))
        return parsed if isinstance(parsed, dict) else {}

    def _dispatch(self, method: str) -> None:
        path = urlsplit(self.path).path
        if not path.startswith(ADMIN + "/"):
            self._send(404, {"errors": [{"message": "not an Admin API path"}]})
            return
        route = path[len(ADMIN) :]
        body = self._read_json() if method in ("POST", "PUT") else {}

        if method == "GET" and route == "/authentication/setup/":
            self._send(200, {"setup": [{"status": SITE.set_up}]})
        elif method == "POST" and route == "/authentication/setup/":
            if SITE.set_up:
                self._send(403, {"errors": [{"message": "already set up"}]})
                return
            SITE.set_up = True
            self._send(201, {"setup": [{"status": True}]})
        elif method == "POST" and route == "/session/":
            if not SITE.set_up:
                self._send(401, {"errors": [{"message": "not set up"}]})
                return
            cookie = f"ghost-admin-api-session={SITE.session}; Path=/; HttpOnly"
            self._send(201, {}, {"Set-Cookie": cookie})
        elif method == "DELETE" and route == "/session/":
            self._send(204)
        elif method == "GET" and route == "/users/me/":
            self._send(200, {"users": [{"id": SITE.owner_id}]})
        elif method == "GET" and route == f"/users/{SITE.owner_id}/token/":
            self._send(200, {"apiKey": {"id": SITE.owner_id, "secret": SITE.secret}})
        elif method == "PUT" and route == "/settings/":
            self._send(200, {"settings": body.get("settings", [])})
        elif method == "GET" and route in ("/posts/", "/pages/", "/members/"):
            self._send(200, {route.strip("/"): []})
        elif method == "POST" and route == "/members/":
            members = body.get("members", [])
            added = [{"email": m.get("email")} for m in members if isinstance(m, dict)]
            self._send(201, {"members": added})
        else:
            self._send(404, {"errors": [{"message": f"no stand-in for {method} {route}"}]})

    def do_GET(self) -> None:
        self._dispatch("GET")

    def do_POST(self) -> None:
        self._dispatch("POST")

    def do_PUT(self) -> None:
        self._dispatch("PUT")

    def do_DELETE(self) -> None:
        self._dispatch("DELETE")


def main(argv: list[str]) -> int:
    if len(argv) != 2 or not argv[1].isdigit():
        print("usage: ghost-stand-in.py <port>", file=sys.stderr)
        return 2
    server = ThreadingHTTPServer(("127.0.0.1", int(argv[1])), Handler)
    server.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))

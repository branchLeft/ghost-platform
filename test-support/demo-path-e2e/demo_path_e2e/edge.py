"""What a stage may do to the environment: look at the demo as a visitor, and recycle its slot.

The stages know only this interface. The real environment (environment.py)
answers it with a rendered demo edge, the gate and stand-in colours; the unit
tests answer it in memory, so a stage's checks are shown able to fail without
Docker.
"""

from __future__ import annotations

import http.client
import ssl
import urllib.parse
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Protocol

COOKIE_NAME = "__Host-bl_demo_gate"


@dataclass(frozen=True)
class Reply:
    status: int
    # Header names are lower case; a header sent twice has both values.
    headers: Mapping[str, tuple[str, ...]]
    body: str

    def cookie(self) -> str:
        """The gate's cookie as a request would send it back (`name=value`), or empty."""
        for value in self.headers.get("set-cookie", ()):
            pair = value.split(";", 1)[0]
            if pair.startswith(COOKIE_NAME + "="):
                return pair
        return ""

    def set_cookie_line(self) -> str:
        for value in self.headers.get("set-cookie", ()):
            if value.startswith(COOKIE_NAME + "="):
                return value
        return ""


@dataclass(frozen=True)
class LogScan:
    """The edge access log scanner's verdict: its exit code (0 clean, 1 found, 2 unreadable) and its output."""

    code: int
    output: str


@dataclass(frozen=True)
class Recycled:
    """The new tenancy of the slot, as the broker hands it over on a recycle."""

    passphrase: str
    lease: str


class Edge(Protocol):
    @property
    def passphrase(self) -> str:
        """The passphrase the slot's current tenancy was issued."""
        ...

    @property
    def lease(self) -> str:
        """The lease the slot's current tenancy holds."""
        ...

    def request(
        self,
        method: str,
        path: str,
        *,
        cookie: str = "",
        form: Mapping[str, str] | None = None,
    ) -> Reply:
        """One request to the demo's own hostname through the edge, from a visitor."""
        ...

    def recycle(self) -> Recycled:
        """Hand the slot to its next tenancy: a new passphrase and a new lease."""
        ...

    def slot_residue(self) -> tuple[str, ...]:
        """What is left in the slot directory and its colours' volumes, relative to the slot; empty when nothing is."""
        ...

    def queued_mail(self, lease: str) -> tuple[str, ...]:
        """The unsent messages queued for `lease`, by name; empty when none is."""
        ...

    def mint_arrival_link(self) -> str:
        """The emailed arrival link for this slot, as a path with its single-use token."""
        ...

    def run_mail_probe(self, working: bool) -> None:
        """Ask the slot's mail path to prove itself: it proves only when `working`."""
        ...

    def scan_edge_log(self, passphrase: str) -> LogScan:
        """The edge access log scanned for `passphrase` in any URL, as the scanner reads it."""
        ...


def login(edge: Edge, passphrase: str, landing: str = "/ghost/") -> Reply:
    """The passphrase form's post, as a visitor's browser sends it."""
    return edge.request("POST", "/__gate/login", form={"passphrase": passphrase, "r": landing})


class LiveRecycleError(RuntimeError):
    """A live run cannot recycle a slot, or see its files and mail: the broker owns those, not the run."""


class LiveEdge:
    """The Edge a visitor reaches on the public names, given one base URL and the current tenancy.

    The base URL is the only address input: `https://host[:port]` (verified
    against the system trust store, never switched off) or `http://host[:port]`
    for a local stub. The passphrase and lease are the slot's current tenancy as
    the operator gives them; the run does not issue or recycle them.
    """

    def __init__(self, base_url: str, passphrase: str = "", lease: str = "", *, timeout: float = 15.0) -> None:
        parts = urllib.parse.urlsplit(base_url)
        if parts.scheme not in ("http", "https") or not parts.hostname:
            raise ValueError("the base URL must be http:// or https:// followed by a host name")
        if parts.path not in ("", "/") or parts.query or parts.fragment:
            raise ValueError("the base URL is an origin: no path, query or fragment")
        self._https = parts.scheme == "https"
        self._host = parts.hostname
        self._port = parts.port
        self._timeout = timeout
        self._passphrase = passphrase
        self._lease = lease

    @property
    def passphrase(self) -> str:
        return self._passphrase

    @property
    def lease(self) -> str:
        return self._lease

    def request(
        self,
        method: str,
        path: str,
        *,
        cookie: str = "",
        form: Mapping[str, str] | None = None,
    ) -> Reply:
        headers: dict[str, str] = {}
        body: bytes | None = None
        if cookie:
            headers["Cookie"] = cookie
        if form is not None:
            body = urllib.parse.urlencode(form).encode()
            headers["Content-Type"] = "application/x-www-form-urlencoded"
        connection: http.client.HTTPConnection
        if self._https:
            connection = http.client.HTTPSConnection(
                self._host, self._port, timeout=self._timeout, context=ssl.create_default_context()
            )
        else:
            connection = http.client.HTTPConnection(self._host, self._port, timeout=self._timeout)
        try:
            connection.request(method, path, body=body, headers=headers)
            response = connection.getresponse()
            collected: dict[str, list[str]] = {}
            for name, value in response.getheaders():
                collected.setdefault(name.lower(), []).append(value)
            text = response.read().decode("utf-8", errors="replace")
            return Reply(response.status, {k: tuple(v) for k, v in collected.items()}, text)
        finally:
            connection.close()

    def recycle(self) -> Recycled:
        raise LiveRecycleError("a live run cannot recycle the slot: the broker hands a slot to its next tenancy")

    def slot_residue(self) -> tuple[str, ...]:
        raise LiveRecycleError("a live run cannot see the slot's disk: the broker owns the slot's files")

    def queued_mail(self, lease: str) -> tuple[str, ...]:
        raise LiveRecycleError("a live run cannot see the mail queue: the broker owns the spool")

    def mint_arrival_link(self) -> str:
        raise LiveRecycleError("a live run cannot mint the arrival link: the broker mints and mails it")

    def run_mail_probe(self, working: bool) -> None:
        raise LiveRecycleError("a live run cannot prove the mail path: the broker owns the mail path")

    def scan_edge_log(self, passphrase: str) -> LogScan:
        raise LiveRecycleError("a live run cannot read the edge access log: the edge host owns it")

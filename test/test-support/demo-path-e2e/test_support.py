"""An in-memory edge that keeps the gate's contract, with the faults the real sabotage makes."""

from __future__ import annotations

from collections.abc import Mapping

from demo_path_e2e.edge import COOKIE_NAME, LogScan, Recycled, Reply
from demo_path_e2e.stages import ARRIVAL_PATH, LANDING_PATH, START_PATH, TIE_COOKIE_NAME

TRIAL_FORM_URL = "https://trial-form.example.test/start-form"


class FakeEdge:
    def __init__(
        self,
        *,
        wrong_hash: bool = False,
        exempt_ghost: bool = False,
        keep_hash_on_recycle: bool = False,
        landing_not_served: bool = False,
        residue_kept: bool = False,
        mail_kept: bool = False,
        token_reusable: bool = False,
        passphrase_in_url: bool = False,
        untied: bool = False,
    ) -> None:
        self._issued = "first-passphrase"
        self._lease = "LEASE-1"
        self._on_file = "some-other-passphrase" if wrong_hash else self._issued
        self._exempt_ghost = exempt_ghost
        self._keep_hash = keep_hash_on_recycle
        self._generation = 1
        self._landing_served = not landing_not_served
        self._residue_kept = residue_kept
        self._mail_kept = mail_kept
        self._footprint: tuple[str, ...] = ("colour-a/data/ghost.db", "colour-b/data/ghost.db")
        self._mail: dict[str, tuple[str, ...]] = {"LEASE-1": ("unsent.json",)}
        self._token_reusable = token_reusable
        self._passphrase_in_url = passphrase_in_url
        self._untied = untied
        self._minted: dict[str, str] = {}
        self._spent: set[str] = set()
        self._log: list[str] = []

    def slot_residue(self) -> tuple[str, ...]:
        return self._footprint

    def queued_mail(self, lease: str) -> tuple[str, ...]:
        return self._mail.get(lease, ())

    @property
    def passphrase(self) -> str:
        return self._issued

    @property
    def lease(self) -> str:
        return self._lease

    def recycle(self) -> Recycled:
        outgoing = self._lease
        self._generation += 1
        self._issued = f"passphrase-{self._generation}"
        self._lease = f"LEASE-{self._generation}"
        if not self._keep_hash:
            self._on_file = self._issued
        self._footprint = ("colour-b/data/ghost.db",) if self._residue_kept else ()
        if not self._mail_kept:
            self._mail.pop(outgoing, None)
        return Recycled(self._issued, self._lease)

    def mint_arrival_link(self, tie: str) -> str:
        token = f"token-{len(self._minted) + 1}"
        self._minted[token] = tie
        link = f"{ARRIVAL_PATH}?t={token}"
        if self._passphrase_in_url:
            link += f"&passphrase={self._issued}"
        return link

    def scan_edge_log(self, passphrase: str) -> LogScan:
        if any(passphrase in url for url in self._log):
            return LogScan(1, "RED: line 1: a known passphrase appears in the URL")
        return LogScan(0, f"CLEAN: {len(self._log)} entries, no passphrase in a URL")

    def _arrival(self, path: str, cookie: str) -> Reply:
        token = path.split("t=", 1)[1].split("&", 1)[0]
        tie = self._minted.get(token)
        if tie is None or (not self._untied and cookie != f"{TIE_COOKIE_NAME}={tie}"):
            return Reply(401, {}, "")
        if token in self._spent:
            return Reply(410, {}, "")
        if not self._token_reusable:
            self._spent.add(token)
        line = f"{COOKIE_NAME}=v1.0.{self._lease}.mac; Path=/; Max-Age=60; HttpOnly; Secure; SameSite=Lax"
        return Reply(303, {"location": (f"/ghost/?bl_break_glass={token}",), "set-cookie": (line,)}, "")

    def request(
        self,
        method: str,
        path: str,
        *,
        cookie: str = "",
        form: Mapping[str, str] | None = None,
    ) -> Reply:
        self._log.append(path)
        if method == "GET" and path == START_PATH:
            # The fake's hash of a secret is the secret: only equality matters here.
            line = f"{TIE_COOKIE_NAME}=the-secret; Path=/"
            to = "https://portal.example.test/trial/open?tie=the-secret"
            return Reply(303, {"location": (to,), "set-cookie": (line,)}, "")
        if method == "GET" and path.startswith(ARRIVAL_PATH + "?"):
            return self._arrival(path, cookie)
        if method == "GET" and path == LANDING_PATH and self._landing_served:
            return Reply(302, {"location": (TRIAL_FORM_URL,)}, "")
        if method == "POST" and path == "/__gate/login":
            if form is not None and form.get("passphrase") == self._on_file:
                line = (
                    f"{COOKIE_NAME}=v1.0.{self._lease}.mac; Path=/; Max-Age=60; "
                    "HttpOnly; Secure; SameSite=Lax"
                )
                return Reply(303, {"set-cookie": (line,)}, "")
            return Reply(401, {}, "")
        if self._exempt_ghost and path.startswith("/ghost/"):
            return Reply(200, {}, f"colour-a {method} {path}")
        if cookie.startswith(f"{COOKIE_NAME}=v1.0.{self._lease}."):
            return Reply(200, {}, f"colour-a {method} {path}")
        return Reply(401, {}, "")

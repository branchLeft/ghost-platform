"""The control case: break one stage of the path in the real environment and the run must go red there.

Each sabotage breaks the real thing (the file the broker writes, the edge's own
configuration), never the stage's check, so a pass here shows the check can see
the fault it is there for.
"""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum


class Fault(StrEnum):
    # The slot's passphrase hash belongs to some other passphrase: the issued passphrase never opens it.
    WRONG_HASH = "wrong-hash"
    # The edge's gate is skipped for the admin area: a stranger with no cookie reaches Ghost.
    EXEMPT_GHOST = "exempt-ghost"
    # A recycle that writes the next tenancy's lease and keeps the last tenancy's hash:
    # the previous occupant simply logs in again.
    HASH_NOT_ROTATED = "hash-not-rotated"
    # The edge's route for the landing path matches some other path, so the gate answers the start page.
    LANDING_NOT_SERVED = "landing-not-served"
    # A recycle that empties the slot but leaves one file of the previous tenancy in a colour's volume.
    RESIDUE = "residue"
    # A recycle that does not purge the outgoing lease's unsent mail: the queued message stays behind.
    MAIL_KEPT = "mail-kept"
    # The spent arrival link's record does not outlive its admission, so the same link is admitted again.
    TOKEN_REUSABLE = "token-reusable"
    # The emailed arrival link carries the passphrase as a query parameter.
    PASSPHRASE_IN_URL = "passphrase-in-url"
    # The mail path is down, yet the readiness proof is written anyway: the page says ready.
    MAIL_BROKEN = "mail-broken"


@dataclass(frozen=True)
class Sabotage:
    stage_id: str
    fault: Fault
    what: str

    @property
    def name(self) -> str:
        return f"{self.stage_id}:{self.fault.value}"


SABOTAGES: tuple[Sabotage, ...] = (
    Sabotage("landing", Fault.LANDING_NOT_SERVED, "the edge's landing route matches a path nobody requests"),
    Sabotage("gated-read", Fault.WRONG_HASH, "the slot's hash is not the issued passphrase's"),
    Sabotage("gated-read", Fault.EXEMPT_GHOST, "the edge leaves /ghost/* outside the gate"),
    Sabotage("recycle", Fault.HASH_NOT_ROTATED, "a recycle keeps the previous tenancy's hash"),
    Sabotage("recycle", Fault.RESIDUE, "a recycle leaves one file of the previous tenancy in a colour's volume"),
    Sabotage("recycle", Fault.MAIL_KEPT, "a recycle does not purge the outgoing lease's unsent mail"),
    Sabotage("arrival", Fault.TOKEN_REUSABLE, "the spent link's record is dropped, so the link is admitted again"),
    Sabotage("arrival", Fault.PASSPHRASE_IN_URL, "the emailed arrival link carries the passphrase"),
    Sabotage("arrival", Fault.MAIL_BROKEN, "the mail path is down but the readiness proof is still written"),
)


def find(name: str) -> Sabotage:
    for sabotage in SABOTAGES:
        if sabotage.name == name:
            return sabotage
    raise KeyError(f"no sabotage named {name!r}; known: {', '.join(s.name for s in SABOTAGES)}")

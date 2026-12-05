"""The demo path, stage by stage, in the order a prospect meets it.

A stage with a `run` is built and is driven against the real environment on
every run. A stage without one names what is not built yet; it is reported
`pending` in every run, so the run's verdict is never read as the whole path.
Building a stage is giving its entry a `run` and adding its sabotage to
sabotage.py: the registry test fails until both are done.
"""

from __future__ import annotations

from urllib.parse import parse_qs, urlsplit

from .edge import COOKIE_NAME, Edge, Reply, login
from .runner import Checks, StageDef

# Paths a stranger with no cookie must be refused on, the admin area and its
# API included: the gate answers before Ghost does.
REFUSED_WITHOUT_COOKIE = ("/", "/ghost/", "/ghost/api/admin/", "/ghost/api/admin/settings/", "/rss/")


# The public page a stranger starts from. It is the one path a visitor with no
# cookie is served, and it links on to the front door (the form is not built).
LANDING_PATH = "/start"
FRONT_DOOR_PATH = "/front-door"

# The arrival link's page and its form, and the Ghost admin entry the gate sends the owner to.
ARRIVAL_PATH = "/__gate/enter"
ARRIVAL_FORM = 'name="t"'
ADMIN_ENTRY = "/ghost/"


def landing(edge: Edge, checks: Checks) -> None:
    """A stranger with no cookie is served the landing page, and its link goes on to the front door."""
    reply = edge.request("GET", LANDING_PATH)
    checks.equal(f"GET {LANDING_PATH} with no cookie", 200, reply.status)
    checks.true(
        "the landing page is HTML",
        any(v.startswith("text/html") for v in reply.headers.get("content-type", ())),
    )
    checks.true("the landing page carries its headline", "HEADLINE_TEXT" in reply.body)
    checks.true("the landing page links to the front door", f"href='{FRONT_DOOR_PATH}'" in reply.body)
    checks.true("the landing page shows none of the slot", "colour-" not in reply.body)


def gated_read(edge: Edge, checks: Checks) -> None:
    """A stranger is refused, a wrong passphrase gets nothing, the right one reads the slot."""
    for path in REFUSED_WITHOUT_COOKIE:
        reply = edge.request("GET", path)
        checks.equal(f"GET {path} with no cookie", 401, reply.status)
        checks.true(f"GET {path} with no cookie shows none of the site", "colour-" not in reply.body)

    wrong = login(edge, "not-the-passphrase")
    checks.equal("a wrong passphrase", 401, wrong.status)
    checks.equal("a cookie set on a wrong passphrase", "", wrong.cookie())

    right = login(edge, edge.passphrase)
    checks.equal("the right passphrase", 303, right.status)
    line = right.set_cookie_line()
    checks.true("the gate set its cookie", line.startswith(COOKIE_NAME + "="))
    for attribute in ("HttpOnly", "Secure", "SameSite=Lax", "Path=/"):
        checks.true(f"the cookie carries {attribute}", f"; {attribute}" in line)
    checks.true("the cookie is host-only", "domain=" not in line.lower())
    checks.true("the cookie names the slot's current lease", f".{edge.lease}." in line)

    cookie = right.cookie()
    home = edge.request("GET", "/", cookie=cookie)
    checks.equal("GET / with the cookie", 200, home.status)
    checks.true("the slot's own body is read", home.body.startswith("colour-"))
    for path in ("/ghost/", "/ghost/api/admin/"):
        checks.equal(f"GET {path} with the cookie", 200, edge.request("GET", path, cookie=cookie).status)


def recycle(edge: Edge, checks: Checks) -> None:
    """The next tenancy gets the slot; the previous one's cookie and passphrase open nothing."""
    previous = login(edge, edge.passphrase)
    checks.equal("the outgoing tenancy's login", 303, previous.status)
    old_cookie = previous.cookie()
    checks.equal(
        "the outgoing tenancy reads the slot",
        200,
        edge.request("GET", "/", cookie=old_cookie).status,
    )
    old_passphrase = edge.passphrase
    old_lease = edge.lease
    # The checks below are only worth something if the outgoing tenancy left things to clear.
    checks.true("the outgoing tenancy left a footprint in the slot", len(edge.slot_residue()) > 0)
    checks.true("the outgoing lease has unsent mail queued", len(edge.queued_mail(old_lease)) > 0)

    handed = edge.recycle()
    checks.true("the slot has a new passphrase", handed.passphrase != old_passphrase)

    checks.equal(
        "the outgoing cookie after the recycle",
        401,
        edge.request("GET", "/", cookie=old_cookie).status,
    )
    again = login(edge, old_passphrase)
    checks.equal("the outgoing passphrase after the recycle", 401, again.status)
    checks.equal("a cookie set to the outgoing passphrase", "", again.cookie())

    arrived = login(edge, handed.passphrase)
    checks.equal("the incoming tenancy's login", 303, arrived.status)
    checks.true(
        "the incoming cookie names the new lease",
        f".{handed.lease}." in arrived.set_cookie_line(),
    )
    checks.equal(
        "the incoming tenancy reads the slot",
        200,
        edge.request("GET", "/", cookie=arrived.cookie()).status,
    )
    checks.equal(
        "the slot directory and both colours are empty after the recycle",
        (),
        edge.slot_residue(),
    )
    checks.equal(
        "no unsent mail is queued for the outgoing lease after the recycle",
        (),
        edge.queued_mail(old_lease),
    )


def _header(reply: Reply, name: str) -> str:
    values = reply.headers.get(name, ())
    return values[0] if values else ""


def arrival(edge: Edge, checks: Checks) -> None:
    """The emailed link is single use, is refused with the mail path down, and becomes a gate session."""
    link = edge.mint_arrival_link()
    token = parse_qs(urlsplit(link).query).get("t", [""])[0]
    checks.true("the arrival link carries a token", token != "")

    # The readiness proof is written only by a working mail path. Down, the page must not say ready.
    edge.run_mail_probe(working=False)
    down = edge.request("GET", link)
    checks.equal("the arrival link with the mail path down", 503, down.status)
    checks.true("the arrival page with the mail path down has no form", ARRIVAL_FORM not in down.body)

    edge.run_mail_probe(working=True)
    ready = edge.request("GET", link)
    checks.equal("the arrival link with the mail path proved", 200, ready.status)
    checks.true("the arrival page with the mail path proved shows its form", ARRIVAL_FORM in ready.body)

    arrived = edge.request("POST", ARRIVAL_PATH, form={"t": token})
    checks.equal("the arrival form", 303, arrived.status)
    location = urlsplit(_header(arrived, "location"))
    checks.equal("the arrival redirects to the admin entry", ADMIN_ENTRY, location.path)
    checks.equal("the redirect carries only the spent link's token", {"bl_break_glass"}, set(parse_qs(location.query)))
    checks.true("the redirect carries no passphrase", edge.passphrase not in _header(arrived, "location"))
    checks.true("the arrival sets the gate cookie", arrived.cookie() != "")
    checks.equal(
        "the owner's session reads the admin entry",
        200,
        edge.request("GET", ADMIN_ENTRY, cookie=arrived.cookie()).status,
    )

    again = edge.request("POST", ARRIVAL_PATH, form={"t": token})
    checks.equal("a replayed arrival form", 410, again.status)
    checks.equal("a replayed arrival sets no cookie", "", again.cookie())
    checks.equal("a used arrival link's page", 410, edge.request("GET", link).status)

    scan = edge.scan_edge_log(edge.passphrase)
    checks.true(
        "the edge access log holds no passphrase in a URL",
        scan.code == 0,
        scan.output.splitlines()[0] if scan.output else "the scanner printed nothing",
    )


STAGES: tuple[StageDef[Edge], ...] = (
    StageDef("landing", "The landing page a stranger starts from", landing),
    StageDef("front-door", "The form a stranger fills in", None, "no form takes a stranger's details yet"),
    StageDef(
        "provisioning",
        "A slot is claimed and made, the stranger watching",
        None,
        "the lifecycle worker that runs a claim to a live slot is not built",
    ),
    StageDef("arrival", "The single-use link becomes a gate session", arrival),
    StageDef(
        "admin-sign-in",
        "The owner signs into Ghost admin on their own demo",
        None,
        "the test environment has no real Ghost behind the gate (its colours are stand-ins), so no owner can sign in here",
    ),
    StageDef("gated-read", "A passphrase opens the gated Ghost", gated_read),
    StageDef(
        "extension",
        "The extension request and its consent",
        None,
        "no extension request exists yet",
    ),
    StageDef("expiry", "The term ends on a shortened clock", None, "no reaper drives expiry yet"),
    StageDef("recycle", "The slot passes to the next tenancy", recycle),
)

# Where the path stops being a prospect's: the stages that are built must stay
# in this order, because a later one is only run when every earlier one held.
LIVE_IDS: tuple[str, ...] = tuple(s.stage_id for s in STAGES if s.run is not None)

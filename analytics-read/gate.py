"""The read listener's first gates: which pipe a stats request names, and which parameters it may carry.

LLD-11 section 05, checks 6 and 7 (ghost-platform-docs, 19-try-it-now-design/11-analytics.html).
Pure: no I/O, no database and no key. A refusal is returned as a value; the listener turns it into a response.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass

# The thirteen pipes Ghost calls with no tinybird:stats:version set (LLD-11 section 06). mv_hits is the
# materialisation the pipes read, not an endpoint, so it is not here.
CONTRACT_PIPES: frozenset[str] = frozenset(
    {
        "api_kpis",
        "api_top_pages",
        "api_top_locations",
        "api_top_sources",
        "api_top_devices",
        "api_top_utm_sources",
        "api_top_utm_mediums",
        "api_top_utm_campaigns",
        "api_top_utm_contents",
        "api_top_utm_terms",
        "api_active_visitors",
        "api_gift_link_visits",
        "api_post_visitor_counts",
    }
)

# Parameters the client adds on every call that are not query parameters of the pipe: the token itself
# (checked by the token gate, not here) and the 'from' the charts client keeps when it switches to POST.
TRANSPORT_PARAMS: frozenset[str] = frozenset({"token", "from"})


@dataclass(frozen=True)
class Refusal:
    """A request the listener refuses, with the HTTP status it answers."""

    status: int
    reason: str


def gate(
    pipe: str,
    params: Mapping[str, str],
    allow_lists: Mapping[str, frozenset[str]],
) -> Refusal | None:
    """Return None when the pipe and every parameter are on the contract, else the refusal.

    A pipe outside the contract, or one with no allow-list yet, is 404. A parameter not on that pipe's
    allow-list is 400 and is named; it is never dropped silently, because a dropped parameter draws a
    wrong chart that looks right (LLD-11 section 06).
    """
    if pipe not in CONTRACT_PIPES or pipe not in allow_lists:
        return Refusal(404, "pipe not on the contract")
    allowed = allow_lists[pipe] | TRANSPORT_PARAMS
    unknown = sorted(set(params) - allowed)
    if unknown:
        return Refusal(400, "parameter not on the allow-list: " + ", ".join(unknown))
    return None

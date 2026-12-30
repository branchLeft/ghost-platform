"""The read listener's site check: a token must verify under the key of the site it names, and that site
must be the one the edge stamped (LLD-11 section 05, checks 1 to 5; ghost-platform-docs, 19-try-it-now-design/11-analytics.html).

Pure: the key store is injected, so no key file is read here. The claimed site is read from the token before
its signature is checked, so it is validated as a lower-case UUID before it can name a key (check 2), and is
compared with the stamp (check 3) before any key is looked up. The header's alg is never read: only HS256 is verified.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import re
from dataclasses import dataclass
from typing import Any, Protocol

UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")


class KeyStore(Protocol):
    """Returns one tenant's signing key by site UUID, or None when no key exists for that site."""

    def key_for(self, site: str) -> bytes | None: ...


@dataclass(frozen=True)
class SiteDecision:
    """The site check's answer. status 200 accepts the request for `site`; anything else refuses it."""

    status: int
    site: str | None
    reason: str


def _refuse(reason: str) -> SiteDecision:
    return SiteDecision(403, None, reason)


def _b64url_decode(part: str) -> bytes:
    return base64.urlsafe_b64decode(part + "=" * (-len(part) % 4))


def _payload(part: str) -> dict[str, Any] | None:
    try:
        value = json.loads(_b64url_decode(part))
    except (ValueError, binascii.Error, UnicodeDecodeError):
        return None
    return value if isinstance(value, dict) else None


def _claimed_sites(payload: dict[str, Any]) -> list[object] | None:
    scopes = payload.get("scopes")
    if not isinstance(scopes, list) or not scopes:
        return None
    sites: list[object] = []
    for scope in scopes:
        if not isinstance(scope, dict):
            return None
        fixed = scope.get("fixed_params")
        if not isinstance(fixed, dict):
            return None
        sites.append(fixed.get("site_uuid"))
    return sites


def check_site_token(token: str, stamped_site: str | None, keys: KeyStore, now: float) -> SiteDecision:
    """Apply checks 1 to 5 in order; the first failure refuses the request."""
    # Check 1: the edge stamped one lower-case UUID. No stamp is a misconfiguration and is refused.
    if stamped_site is None or UUID_RE.match(stamped_site) is None:
        return _refuse("no valid site stamp")

    parts = token.split(".")
    if len(parts) != 3:
        return _refuse("token is not three parts")
    payload = _payload(parts[1])
    if payload is None:
        return _refuse("token payload is not a JSON object")

    # Check 2 and 3: every scope names one lower-case UUID, and every one is the stamped site. A mixed
    # or malformed claim is refused whole, and no key file is touched before this passes.
    claimed = _claimed_sites(payload)
    if claimed is None:
        return _refuse("token scopes are missing or malformed")
    for site in claimed:
        if not isinstance(site, str) or UUID_RE.match(site) is None:
            return _refuse("claimed site is not a lower-case UUID")
        if site != stamped_site:
            return _refuse("claimed site is not the stamped site")

    # Check 4: the key is chosen by the stamped site. No key file for it is a refusal.
    key = keys.key_for(stamped_site)
    if key is None:
        return _refuse("no key for the stamped site")

    # Check 5: HS256 over header and payload, compared in constant time; then expiry.
    try:
        signature = _b64url_decode(parts[2])
    except (ValueError, binascii.Error):
        return _refuse("token signature is not base64url")
    try:
        signed = (parts[0] + "." + parts[1]).encode("ascii")
    except UnicodeEncodeError:
        return _refuse("token is not ASCII")
    expected = hmac.new(key, signed, hashlib.sha256).digest()
    if not hmac.compare_digest(expected, signature):
        return _refuse("signature does not verify under the stamped site's key")

    exp = payload.get("exp")
    if isinstance(exp, bool) or not isinstance(exp, int) or exp <= now:
        return _refuse("token has no valid expiry or has expired")

    return SiteDecision(200, stamped_site, "accepted")

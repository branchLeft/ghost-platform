"""The site check: a token verifies only under the key of the site it names and the site the edge stamped."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import unittest
from typing import Any

from token_check import check_site_token

SITE_A = "6f1d2c3e-1111-4a2b-9c3d-000000000001"
SITE_B = "6f1d2c3e-2222-4a2b-9c3d-000000000002"
KEY_A = b"a" * 32
KEY_B = b"b" * 32
NOW = 1_800_000_000.0


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def make_token(
    key: bytes | None,
    sites: list[Any],
    exp: Any = int(NOW) + 3600,
    alg: str = "HS256",
) -> str:
    header = _b64(json.dumps({"alg": alg, "typ": "JWT"}).encode())
    scopes = [{"type": "PIPES:READ", "resource": "api_kpis", "fixed_params": {"site_uuid": s}} for s in sites]
    payload = _b64(json.dumps({"scopes": scopes, "exp": exp}).encode())
    signing = (header + "." + payload).encode("ascii")
    sig = b"" if key is None else hmac.new(key, signing, hashlib.sha256).digest()
    return header + "." + payload + "." + _b64(sig)


class DictKeys:
    """A key store that records every site it is asked for."""

    def __init__(self, keys: dict[str, bytes]) -> None:
        self.keys = keys
        self.asked: list[str] = []

    def key_for(self, site: str) -> bytes | None:
        self.asked.append(site)
        return self.keys.get(site)


class SiteTokenTests(unittest.TestCase):
    def setUp(self) -> None:
        self.keys = DictKeys({SITE_A: KEY_A, SITE_B: KEY_B})

    def test_valid_token_for_its_own_site_is_accepted(self) -> None:
        decision = check_site_token(make_token(KEY_A, [SITE_A]), SITE_A, self.keys, NOW)
        self.assertEqual(decision.status, 200)
        self.assertEqual(decision.site, SITE_A)

    def test_token_signed_with_other_sites_key_claiming_this_site_is_refused(self) -> None:
        decision = check_site_token(make_token(KEY_B, [SITE_A]), SITE_A, self.keys, NOW)
        self.assertEqual(decision.status, 403)

    def test_valid_token_for_site_a_sent_to_site_b_is_refused(self) -> None:
        decision = check_site_token(make_token(KEY_A, [SITE_A]), SITE_B, self.keys, NOW)
        self.assertEqual(decision.status, 403)

    def test_path_shaped_or_missing_stamp_is_refused_before_any_key_lookup(self) -> None:
        for stamp in (None, "../etc/passwd", SITE_A.upper()):
            keys = DictKeys({SITE_A: KEY_A})
            decision = check_site_token(make_token(KEY_A, [SITE_A]), stamp, keys, NOW)
            self.assertEqual(decision.status, 403, stamp)
            self.assertEqual(keys.asked, [], stamp)

    def test_path_shaped_claimed_site_never_reaches_key_lookup(self) -> None:
        keys = DictKeys({SITE_A: KEY_A})
        decision = check_site_token(make_token(KEY_A, ["../x"]), SITE_A, keys, NOW)
        self.assertEqual(decision.status, 403)
        self.assertEqual(keys.asked, [])

    def test_mixed_scopes_are_refused_whole(self) -> None:
        decision = check_site_token(make_token(KEY_A, [SITE_A, SITE_B]), SITE_A, self.keys, NOW)
        self.assertEqual(decision.status, 403)

    def test_alg_none_is_refused(self) -> None:
        decision = check_site_token(make_token(None, [SITE_A], alg="none"), SITE_A, self.keys, NOW)
        self.assertEqual(decision.status, 403)

    def test_bad_signature_is_refused(self) -> None:
        token = make_token(b"c" * 32, [SITE_A])
        decision = check_site_token(token, SITE_A, self.keys, NOW)
        self.assertEqual(decision.status, 403)

    def test_expired_token_is_refused(self) -> None:
        decision = check_site_token(make_token(KEY_A, [SITE_A], exp=int(NOW) - 1), SITE_A, self.keys, NOW)
        self.assertEqual(decision.status, 403)

    def test_site_without_a_key_file_is_refused(self) -> None:
        keys = DictKeys({})
        decision = check_site_token(make_token(KEY_A, [SITE_A]), SITE_A, keys, NOW)
        self.assertEqual(decision.status, 403)

    def test_key_is_chosen_by_the_stamped_site_not_by_any_known_key(self) -> None:
        # Sabotage target: a check that verifies against any key that happens to match would accept this.
        decision = check_site_token(make_token(KEY_B, [SITE_B]), SITE_A, self.keys, NOW)
        self.assertEqual(decision.status, 403)


if __name__ == "__main__":
    unittest.main()

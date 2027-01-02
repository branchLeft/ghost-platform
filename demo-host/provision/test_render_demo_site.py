#!/usr/bin/env python3
"""Unit tests for render_demo_site.

Each gate has a test that names it, so a sabotage of one directive turns
exactly that test red (see render_demo_site.md, "Sabotage").
"""

from __future__ import annotations

import contextlib
import http.client
import http.server
import copy
import http.client
import io
import ipaddress
import json
import os
import pathlib
import re
import socket
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from typing import Any, Iterator

import render_demo_edge as rde
import render_demo_site as rds

GOLDEN = pathlib.Path(__file__).parents[2] / "render-core" / "test" / "golden" / "demo.edge.json"
EDGE = json.loads(GOLDEN.read_text(encoding="utf-8"))
BASE = "demo-domain.example.test"
SECOND_HOST = f"p4q-rowan-quiet.{BASE}"
LOCAL_TLS = "tls internal"
TRIAL_FORM = "https://trial-form.example.test/start-form"
DNS_DIRECTIVE = "dns hetzner {file./etc/demo-edge/dns-token}"


def edge_for(host: str, **overrides: Any) -> dict[str, Any]:
    edge = copy.deepcopy(EDGE)
    edge["displayHostname"] = host
    edge.update(overrides)
    return edge


SECOND_EDGE = edge_for(SECOND_HOST)


def block(**overrides: Any) -> str:
    """Slot 0's matcher and handle, as the wildcard site carries them."""
    edge = copy.deepcopy(EDGE)
    edge.update(overrides)
    return "\n".join(rds.render_slot_handle("0", edge, BASE, TRIAL_FORM)) + "\n"


def caddyfile(
    sites: list[tuple[str, dict[str, Any]]] | None = None,
    tls: str | None = LOCAL_TLS,
    dns_directive: str | None = None,
) -> str:
    chosen = [("0", EDGE)] if sites is None else sites
    return rds.render_caddyfile(BASE, chosen, tls=tls, dns_directive=dns_directive, trial_form_url=TRIAL_FORM)


def two_slots() -> str:
    return caddyfile([("0", EDGE), ("1", SECOND_EDGE)])


def slot_section(text: str, slot: str) -> list[str]:
    """The lines inside one slot's `handle @slotN { }`, up to its closing brace."""
    lines = text.splitlines()
    start = lines.index(f"\thandle @slot{slot} {{") + 1
    end = lines.index("\t}", start)
    return lines[start:end]


class GateTests(unittest.TestCase):
    def test_every_path_is_behind_forward_auth(self):
        text = two_slots()
        # The site's own handlers are one per slot matcher and the final
        # abort; inside each slot only two exist: the gate's own login, and
        # the catch-all that begins with forward_auth. No path matcher can
        # sit in front of the catch-all, so /ghost/* cannot be exempted.
        site_handles = [line.strip() for line in text.splitlines() if line.startswith("\thandle ")]
        self.assertEqual(site_handles, ["handle @slot0 {", "handle @slot1 {", "handle {"])
        for slot in ("0", "1"):
            section = slot_section(text, slot)
            handles = [line.strip() for line in section if line.strip().startswith("handle")]
            self.assertEqual(handles, ["handle @federationPaths {", "handle @landing {", "handle @gateOwn {", "handle {"])
            catch_all = "\n".join(section).split("\t\thandle {\n", 1)[1]
            self.assertLess(catch_all.index("forward_auth"), catch_all.index(f"import slot{slot}-upstream"))
            self.assertLess(catch_all.index("forward_auth"), catch_all.index("respond"))
        forward_auths = [line for line in text.splitlines() if line.strip().startswith("forward_auth ")]
        self.assertEqual(len(forward_auths), 2)

    def test_the_start_page_is_the_only_route_before_the_gate(self):
        section = slot_section(two_slots(), "0")
        before_catch_all = "\n".join(section).split("\t\thandle {\n", 1)[0]
        landing = before_catch_all.split("\t\thandle @landing {", 1)[1].split("\t\t}", 1)[0]
        self.assertNotIn("forward_auth", landing)
        self.assertEqual(landing.strip(), f"redir {TRIAL_FORM} 302")
        matcher = before_catch_all.split("@landing {", 1)[1].split("}", 1)[0]
        self.assertEqual(
            [line.strip() for line in matcher.strip().splitlines()],
            ["method GET HEAD", f"path {rds.LANDING_PATH}"],
        )
        self.assertEqual(rds.LANDING_PATH, "/start")

    def test_the_start_page_redirects_to_the_trial_form(self):
        self.assertIn(f"\t\tredir {TRIAL_FORM} 302", two_slots())

    def test_the_placeholder_page_is_gone(self):
        self.assertFalse(hasattr(rds, "LANDING_HTML"))
        self.assertFalse(hasattr(rds, "FRONT_DOOR_PATH"))

    def test_the_trial_form_address_must_be_a_plain_https_url(self):
        for reason, url in {
            "plain http": "http://trial-form.example.test/start-form",
            "a space": "https://trial-form.example.test/a b",
            "a quote": 'https://trial-form.example.test/"',
            "a brace": "https://trial-form.example.test/{x}",
            "a newline": "https://trial-form.example.test/\nrespond",
            "empty": "",
        }.items():
            with self.subTest(reason=reason):
                with self.assertRaises(rds.InvalidTrialFormUrl):
                    rds.render_landing(url)

    def test_no_trial_form_address_means_no_render(self):
        with self.assertRaises(rds.InvalidTrialFormUrl):
            rds.render_caddyfile(BASE, [("0", EDGE)], tls=LOCAL_TLS, trial_form_url=None)  # type: ignore[arg-type]
        with self.assertRaises(rds.InvalidTrialFormUrl):
            rds.render_caddyfile(BASE, [], tls=LOCAL_TLS, trial_form_url=None)  # type: ignore[arg-type]
        with self.assertRaises(rds.InvalidTrialFormUrl):
            rds.render_front_door_caddyfile(BASE, ["3"], EDGE, tls=LOCAL_TLS, trial_form_url="")

    def test_only_the_gates_own_paths_skip_forward_auth(self):
        own = block().split("handle @gateOwn {", 1)[1].split("}", 1)[0]
        self.assertNotIn("forward_auth", own)
        self.assertNotIn("slot0-upstream", own)
        self.assertIn(f"reverse_proxy {rds.GATE_UPSTREAM}", own)

    def test_exactly_the_login_arrival_and_font_paths_are_the_gates_own(self):
        matchers = [line.strip() for line in block().splitlines() if line.strip().startswith("@gateOwn ")]
        self.assertEqual(matchers, ["@gateOwn path /__gate/login /__gate/start /__gate/enter /__gate/jost.woff2"])
        self.assertEqual(rds.GATE_OWN_PATHS, ("/__gate/login", "/__gate/start", "/__gate/enter", "/__gate/jost.woff2"))

    def test_gate_verify_uri(self):
        self.assertIn("uri /__gate/verify", block())

    def test_a_non_passphrase_gate_is_refused(self):
        with self.assertRaises(rds.InvalidEdgeBlock):
            block(gate={"kind": "none"})

    def test_an_admitted_hostname_is_still_refused(self):
        with self.assertRaises(rds.InvalidEdgeBlock) as raised:
            block(admittedHostname=f"x.{BASE}")
        self.assertIn("admitted hostname", str(raised.exception))


class WildcardSiteTests(unittest.TestCase):
    def test_two_slots_share_one_fragment_and_one_wildcard_site(self):
        text = two_slots()
        fragment = rde.render()
        self.assertTrue(text.startswith(fragment))
        self.assertEqual(text.count(fragment), 1)
        self.assertEqual(text.count(f"*.{BASE} {{\n"), 1)
        for slot, host in (("0", EDGE["displayHostname"]), ("1", SECOND_HOST)):
            with self.subTest(slot=slot):
                self.assertEqual(text.count(host), 1)
                self.assertIn(f"\t@slot{slot} host {host}\n\thandle @slot{slot} {{\n", text)
                self.assertEqual(text.count(f"import slot{slot}-upstream"), 1)
                self.assertIn(f"import slot{slot}-upstream", "\n".join(slot_section(text, slot)))

    def test_every_slot_carries_every_gate_directive(self):
        text = two_slots()
        for slot in ("0", "1"):
            section = "\n".join(slot_section(text, slot))
            with self.subTest(slot=slot):
                # Three POST matchers for the members import (two) and the theme refusal,
                # plus two for each admin row that refuses POST.
                admin_post_rows = sum("POST" in row.methods for row in rds.DEMO_ADMIN_REFUSALS)
                self.assertEqual(post_matchers(section), 3 + 2 * admin_post_rows)
                self.assertIn("respond @membersImportByPath 403", section)
                self.assertIn("respond @membersImportByPattern 403", section)
                self.assertIn('>X-Robots-Tag "noindex, nofollow"', section)
                self.assertIn(f'>Content-Security-Policy-Report-Only "{EDGE["contentSecurityPolicy"]}"', section)
                self.assertIn("max_size 10MiB", section)
                self.assertNotIn("max_size 64MiB", section)
                self.assertIn("uri /__gate/verify", section)

    def test_the_only_tls_directive_in_the_output_is_the_wildcard_block(self):
        for label, sources in (
            ("local CA", {"tls": LOCAL_TLS}),
            ("DNS challenge", {"tls": None, "dns_directive": DNS_DIRECTIVE}),
        ):
            with self.subTest(source=label):
                text = caddyfile([("0", EDGE), ("1", SECOND_EDGE)], **sources)
                lines = text.splitlines()
                tls_lines = [line for line in lines if line.strip().startswith("tls")]
                self.assertEqual(len(tls_lines), 1)
                self.assertTrue(lines[lines.index(f"*.{BASE} {{") + 1].startswith("\ttls"))
                sites = [line for line in lines if line.endswith(" {") and line[0] not in " \t(#"]
                self.assertEqual(sites, [f"*.{BASE} {{"])
                # The start redirect's target is the one https address the site names.
                self.assertNotIn("https://", text.replace(TRIAL_FORM, ""))
                self.assertNotIn("http://", text)

    def test_a_name_under_the_wildcard_that_is_no_slot_is_aborted(self):
        text = two_slots()
        self.assertTrue(text.endswith("\thandle {\n\t\tabort\n\t}\n}\n"))
        self.assertEqual(text.count("abort"), 1)
        site_handles = [line.strip() for line in text.splitlines() if line.startswith("\thandle ")]
        self.assertEqual(site_handles[-1], "handle {")
        self.assertTrue(all(handle.startswith("handle @slot") for handle in site_handles[:-1]))

    def test_the_dns_directive_goes_inside_the_wildcard_tls_block(self):
        text = caddyfile(tls=None, dns_directive=DNS_DIRECTIVE)
        self.assertIn(f"*.{BASE} {{\n\ttls {{\n\t\t{DNS_DIRECTIVE}\n\t\tpropagation_delay 2m\n\t}}\n\t@slot0 host", text)


class MembersUploadTests(unittest.TestCase):
    # Every spelling Ghost 6.55.0 routes to the members import handler:
    # `legacy-api-path-match.js` accepts v2|v3|v4|canary before admin, and
    # express does not require the trailing slash.
    GHOST_SPELLINGS = (
        "/ghost/api/admin/members/upload/",
        "/ghost/api/admin/members/upload",
        "/ghost/api/v4/admin/members/upload/",
        "/ghost/api/v4/admin/members/upload",
        "/ghost/api/canary/admin/members/upload/",
        "/ghost/api/canary/admin/members/upload",
        "/ghost/api/v2/admin/members/upload/",
        "/ghost/api/v3/admin/members/upload",
        "/ghost/api/Admin/Members/Upload",
    )
    NOT_THE_IMPORT = (
        "/ghost/api/admin/members/",
        "/ghost/api/admin/members/upload/x",
        "/ghost/api/admin/members/uploads/",
        "/ghost/api/admin/posts/",
        "/members/upload/",
    )

    def test_post_is_refused_by_both_matchers(self):
        text = block()
        admin_post_rows = sum("POST" in row.methods for row in rds.DEMO_ADMIN_REFUSALS)
        self.assertEqual(post_matchers(text), 3 + 2 * admin_post_rows)
        self.assertIn("respond @membersImportByPath 403", text)
        self.assertIn("respond @membersImportByPattern 403", text)

    def test_the_pattern_matches_every_ghost_spelling(self):
        pattern = re.compile(rds.MEMBERS_UPLOAD_PATH_REGEXP)
        for path in self.GHOST_SPELLINGS:
            with self.subTest(path=path):
                self.assertIsNotNone(pattern.match(path))

    def test_the_pattern_leaves_other_paths_alone(self):
        pattern = re.compile(rds.MEMBERS_UPLOAD_PATH_REGEXP)
        for path in self.NOT_THE_IMPORT:
            with self.subTest(path=path):
                self.assertIsNone(pattern.match(path))

    def test_the_globs_cover_with_and_without_slash_and_any_version(self):
        globs = rds.MEMBERS_UPLOAD_PATH_GLOBS
        self.assertIn("/ghost/api/admin/members/upload", globs)
        self.assertIn("/ghost/api/admin/members/upload/", globs)
        self.assertIn("/ghost/api/*/admin/members/upload", globs)
        self.assertIn("/ghost/api/*/admin/members/upload/", globs)
        text = block()
        for glob in globs:
            self.assertIn(glob, text)

    def test_the_narrow_literal_alone_is_not_enough(self):
        # The original matcher; the review showed four spellings pass it.
        self.assertGreater(len(rds.MEMBERS_UPLOAD_PATH_GLOBS), 1)

    def test_get_is_not_matched(self):
        # The start page is the one route that matches GET and HEAD; the upload
        # refusal's own matchers must not.
        text = block()
        for name in ("@membersImportByPath {", "@membersImportByPattern {"):
            with self.subTest(matcher=name):
                body = text.split(name)[1].split("}")[0]
                self.assertIn("method POST", body)
                self.assertNotIn("GET", body)
                self.assertNotIn("HEAD", body)


class ThemeInstallTests(unittest.TestCase):
    # The same list shared-infra PR 1717 puts on the tenant edge: Ghost's admin
    # theme upload and install, with and without a trailing slash, and under any
    # version prefix. A drift from that list must turn these tests red.
    TENANT_EDGE_GLOBS = (
        "/ghost/api/admin/themes/upload",
        "/ghost/api/admin/themes/upload/",
        "/ghost/api/admin/themes/install",
        "/ghost/api/admin/themes/install/",
        "/ghost/api/*/admin/themes/upload",
        "/ghost/api/*/admin/themes/upload/",
        "/ghost/api/*/admin/themes/install",
        "/ghost/api/*/admin/themes/install/",
    )

    def test_the_globs_equal_the_tenant_edge_list_in_order(self):
        self.assertEqual(rds.THEME_INSTALL_PATH_GLOBS, self.TENANT_EDGE_GLOBS)

    def test_post_is_refused_by_the_theme_matcher(self):
        text = block()
        self.assertIn("\t\t\t\t@themeInstall {\n\t\t\t\t\tmethod POST\n", text)
        self.assertIn(f"path {' '.join(self.TENANT_EDGE_GLOBS)}", text)
        self.assertIn("respond @themeInstall 403", text)

    def test_the_refusal_sits_after_forward_auth_and_before_the_upload_guard(self):
        text = block()
        auth = text.index("forward_auth")
        refusal = text.index("respond @themeInstall 403")
        upstream = text.index("import slot0-upstream")
        self.assertLess(auth, refusal)
        self.assertLess(refusal, upstream)
        self.assertLess(text.index("respond @membersImportByPattern 403"), refusal)

    def test_every_slot_of_a_two_slot_render_carries_the_refusal(self):
        text = two_slots()
        for slot in ("0", "1"):
            with self.subTest(slot=slot):
                section = "\n".join(slot_section(text, slot))
                self.assertIn("respond @themeInstall 403", section)
                self.assertIn("path " + " ".join(self.TENANT_EDGE_GLOBS), section)

    def test_get_and_a_non_theme_path_are_not_matched(self):
        text = block()
        self.assertNotIn("method GET", text.split("@themeInstall {")[1].split("}")[0])
        for path in (
            "/ghost/api/admin/themes/",
            "/ghost/api/admin/themes/activate/",
            "/ghost/api/admin/themes/upload/x",
            "/ghost/api/admin/posts/",
        ):
            with self.subTest(path=path):
                self.assertNotIn(path, self.TENANT_EDGE_GLOBS)


A = rds.AdminRefusal
# The listed rows, in order. A row removed from DEMO_ADMIN_REFUSALS turns
# test_the_rows_are_the_listed_addresses red.
EXPECTED_ADMIN_REFUSALS = (
    A("db-content", ("GET", "POST"), "/db"),
    A("posts-csv-upload", ("POST",), "/posts/upload"),
    A("routes-file-upload", ("POST",), "/settings/routes/yaml"),
    A("redirects-file-upload", ("POST",), "/redirects/upload"),
    A("integrations", ("POST", "PUT", "DELETE"), "/integrations"),
    A("integration", ("POST", "PUT", "DELETE"), "/integrations/*"),
    A("integration-api-key-refresh", ("POST",), "/integrations/*/api_key/*/refresh"),
    A("webhooks", ("POST", "PUT", "DELETE"), "/webhooks"),
    A("webhook", ("POST", "PUT", "DELETE"), "/webhooks/*"),
    A("db-media-inline", ("POST",), "/db/media/inline"),
    A("db-delete-all", ("DELETE",), "/db"),
    A("db-backup", ("POST",), "/db/backup"),
    A("exports", ("POST", "GET"), "/exports"),
    A("exports-download", ("POST", "GET"), "/exports/download"),
    A("slack-test", ("POST",), "/slack/test"),
    A("members-stripe-connect", ("GET",), "/members/stripe_connect"),
)
ROUTE_FIXTURE = pathlib.Path(__file__).parent / "ghost-admin-routes-v6.78.0.txt"
# Method and address pairs the listed rows name that Ghost does not route.
# They are refused as listed; this set keeps the fixture test honest about them.
NOT_GHOST_ROUTES = {
    ("PUT", "/integrations"), ("DELETE", "/integrations"), ("POST", "/integrations/*"),
    ("PUT", "/webhooks"), ("DELETE", "/webhooks"), ("POST", "/webhooks/*"),
    ("GET", "/exports"), ("POST", "/exports/download"),
}
ADMIN_MATCHER = "@adminRefusal"
ADMIN_ROOTS = ("/ghost/api/admin", "/ghost/api/v4/admin", "/ghost/api/canary/admin")


def ghost_routes() -> set[tuple[str, str]]:
    """(method, path) pairs from the committed Ghost v6.78.0 route fixture, with
    Express's :name segments written as *."""
    routes: set[tuple[str, str]] = set()
    for line in ROUTE_FIXTURE.read_text(encoding="utf-8").splitlines():
        if not line or line.startswith("#"):
            continue
        method, path = line.split(" ", 1)
        routes.add((method, re.sub(r":[A-Za-z_]+", "*", path)))
    return routes


def respond_matchers(text: str) -> dict[str, tuple[list[str] | None, list[str], list[str]]]:
    """Each named matcher that is followed by a 403, as (methods, globs, regexps).
    Methods None means every method."""
    found: dict[str, list[Any]] = {}
    current: str | None = None
    for raw in text.splitlines():
        line = raw.strip()
        if current is None:
            if line.startswith("@") and line.endswith("{"):
                current = line.split()[0]
                found[current] = [None, [], []]
            continue
        if line == "}":
            current = None
        elif line.startswith("method "):
            found[current][0] = line.split()[1:]
        elif line.startswith("path_regexp "):
            found[current][2].append(line[len("path_regexp "):])
        elif line.startswith("path "):
            found[current][1].extend(line.split()[1:])
    return {name: (v[0], v[1], v[2]) for name, v in found.items() if f"respond {name} 403" in text}


def refused(text: str, method: str, path: str, prefix: str = "@") -> bool:
    """Whether a 403 matcher with this prefix answers the request. Caddy's `path`
    is a case-insensitive whole-path match where `*` spans any text; regexps are
    searched as written."""
    for name, (methods, globs, regexps) in respond_matchers(text).items():
        if not name.startswith(prefix):
            continue
        if methods is not None and method not in methods:
            continue
        if any(re.fullmatch(".*".join(re.escape(p) for p in g.split("*")), path, re.IGNORECASE)
               for g in globs):
            return True
        if any(re.search(p, path) for p in regexps):
            return True
    return False


def post_matchers(text: str) -> int:
    """How many matcher lines list POST among their methods, wherever it sits in the list."""
    return sum(1 for line in text.splitlines()
               if line.strip().startswith("method ") and "POST" in line.split()[1:])


def expected_methods(row: rds.AdminRefusal) -> tuple[str, ...]:
    """The methods a row must refuse. Written out here, not read from the renderer:
    Ghost runs a GET route's handler for a HEAD."""
    return (*row.methods, "HEAD") if "GET" in row.methods else row.methods


def listed_addresses(path: str) -> list[str]:
    """Concrete requests for one row's path: each root (plain and versioned),
    with and without a trailing slash, in lower and upper case."""
    concrete = path.replace("*", "abc")
    out = []
    for root in ADMIN_ROOTS:
        for tail in ("", "/"):
            address = root + concrete + tail
            out += [address, address.upper()]
    return out


class AdminRefusalTests(unittest.TestCase):
    """The Ghost Admin API addresses refused on every demo site.
    Asserted on the rendered text, as the members and theme refusals are."""

    def setUp(self):
        self.text = caddyfile()

    def test_the_rows_are_the_listed_addresses(self):
        self.assertEqual(rds.DEMO_ADMIN_REFUSALS, EXPECTED_ADMIN_REFUSALS)

    def test_every_listed_address_with_every_listed_method_is_refused(self):
        for row in EXPECTED_ADMIN_REFUSALS:
            for method in expected_methods(row):
                for address in listed_addresses(row.path):
                    with self.subTest(row=row.name, method=method, address=address):
                        self.assertTrue(refused(self.text, method, address, prefix=ADMIN_MATCHER))

    def test_the_pattern_alone_covers_every_listed_address(self):
        # The globs cover the same addresses, so the test above stays green with a
        # broken pattern. The pattern reads the path as received, the globs do not.
        patterns = {name: regexps for name, (_methods, _globs, regexps)
                    in respond_matchers(self.text).items()
                    if name.startswith(ADMIN_MATCHER) and name.endswith("ByPattern")}
        self.assertEqual(len(patterns), len(EXPECTED_ADMIN_REFUSALS))
        for index, row in enumerate(EXPECTED_ADMIN_REFUSALS, start=1):
            (pattern,) = patterns[f"{ADMIN_MATCHER}{index}ByPattern"]
            for address in listed_addresses(row.path):
                with self.subTest(row=row.name, address=address):
                    self.assertRegex(address, pattern)

    def test_an_unlisted_method_on_a_listed_path_passes(self):
        for method, address in (
            ("GET", "/ghost/api/admin/posts/upload"),
            ("PUT", "/ghost/api/admin/db/"),
            ("PATCH", "/ghost/api/admin/integrations/abc"),
            ("GET", "/ghost/api/admin/webhooks/abc"),
            ("POST", "/ghost/api/admin/members/stripe_connect"),
            ("HEAD", "/ghost/api/admin/posts/upload"),
        ):
            with self.subTest(method=method, address=address):
                self.assertFalse(refused(self.text, method, address))

    def test_kept_open_addresses_pass(self):
        for method, address in (
            ("GET", "/ghost/api/admin/integrations/"),
            ("GET", "/ghost/api/admin/integrations/abc"),
            ("GET", "/ghost/api/admin/webhooks"),
            ("GET", "/ghost/api/admin/posts/export/"),
            ("GET", "/ghost/api/admin/members/upload/"),
            ("GET", "/ghost/api/admin/settings/"),
            ("GET", "/ghost/api/admin/settings/routes/yaml"),
            ("GET", "/ghost/api/admin/oembed"),
        ):
            with self.subTest(method=method, address=address):
                self.assertFalse(refused(self.text, method, address))

    def test_ordinary_admin_work_passes(self):
        for method, address in (
            ("POST", "/ghost/api/admin/posts/"),
            ("POST", "/ghost/api/admin/images/upload/"),
            ("POST", "/ghost/api/admin/session/"),
            ("GET", "/ghost/api/admin/settings/"),
        ):
            with self.subTest(method=method, address=address):
                self.assertFalse(refused(self.text, method, address))

    def test_a_path_must_match_whole(self):
        for method, address in (
            ("POST", "/ghost/api/admin/integrations-foo"),
            ("POST", "/ghost/api/admin/posts/uploads"),
            ("POST", "/ghost/api/admin/webhooks2"),
            ("POST", "/ghost/api/admin/db/media/inlinex"),
            ("DELETE", "/ghost/api/admin/db/backups"),
            ("GET", "/ghost/api/admin/exports/downloadx"),
        ):
            with self.subTest(method=method, address=address):
                self.assertFalse(refused(self.text, method, address))

    def test_the_refusals_sit_after_forward_auth_and_before_the_upstream(self):
        lines = [line.strip() for line in slot_section(caddyfile(), "0")]
        refusal_lines = [
            i for i, line in enumerate(lines) if line.startswith(f"respond {ADMIN_MATCHER}")
        ]
        self.assertEqual(len(refusal_lines), 2 * len(EXPECTED_ADMIN_REFUSALS))
        auth = next(i for i, line in enumerate(lines) if line.startswith("forward_auth"))
        upstream = lines.index("import slot0-upstream")
        self.assertLess(auth, min(refusal_lines))
        self.assertLess(max(refusal_lines), upstream)

    def test_the_fixture_has_every_listed_address(self):
        paths = {path for _method, path in ghost_routes()}
        for row in EXPECTED_ADMIN_REFUSALS:
            with self.subTest(row=row.name):
                self.assertIn(row.path, paths)

    def test_each_listed_method_is_a_ghost_route_or_named_as_not_one(self):
        routes = ghost_routes()
        for row in EXPECTED_ADMIN_REFUSALS:
            for method in row.methods:
                with self.subTest(row=row.name, method=method):
                    pair = (method, row.path)
                    self.assertTrue(pair in routes or pair in NOT_GHOST_ROUTES)
        for pair in NOT_GHOST_ROUTES:
            with self.subTest(pair=pair):
                self.assertNotIn(pair, routes)




class UploadGuardTests(unittest.TestCase):
    """A file a tenant uploads is served from the tenant's own origin,
    where `script-src 'self'` allows it to run. The edge refuses the ones a
    browser would run; the live proof is csp/gate (Chromium) and
    scripts/test-demo-edge.sh (real Caddy)."""

    # Written out here, not read from the module: a test that takes its list
    # from the code under test passes when an entry is dropped from it.
    PREFIXES = ("/content/files/", "/content/images/", "/content/media/")
    EXTENSIONS = (
        "js", "mjs", "cjs", "html", "htm", "shtml", "xhtml", "xht", "xml", "xsl", "xslt", "css", "svg", "svgz",
        "kml", "gpx",
    )

    def setUp(self) -> None:
        self.text = two_slots()
        self.pattern = re.compile(rds.UPLOAD_ACTIVE_PATH_REGEXP[len("(?i)"):], re.IGNORECASE)

    def test_the_guard_sits_after_forward_auth_and_before_the_upstream(self):
        for slot in ("0", "1"):
            with self.subTest(slot=slot):
                catch_all = "\n".join(slot_section(self.text, slot)).split("\t\thandle {\n", 1)[1]
                forward_auth = catch_all.index("forward_auth")
                upstream = catch_all.index(f"import slot{slot}-upstream")
                for directive in ("respond @activeUploadByPath 403", "respond @activeUploadByPattern 403"):
                    self.assertIn(directive, catch_all)
                    self.assertLess(forward_auth, catch_all.index(directive))
                    self.assertLess(catch_all.index(directive), upstream)

    def test_the_guard_in_the_site_is_the_guard_the_proof_imports(self):
        guard = [line.strip() for line in rds.render_upload_guard()]
        for slot in ("0", "1"):
            section = [line.strip() for line in slot_section(self.text, slot)]
            start = section.index(guard[0])
            self.assertEqual(section[start:start + len(guard)], guard)

    def test_every_prefix_and_extension_is_covered_by_the_glob_matchers(self):
        tokens = "\n".join(rds.render_upload_guard()).split()
        for prefix in self.PREFIXES:
            self.assertIn(f"{prefix}*", tokens)
        for extension in self.EXTENSIONS:
            self.assertIn(f"*.{extension}", tokens)

    def test_the_prefix_and_the_extension_are_separate_matchers(self):
        # Two `path` lines in one named matcher are an OR in Caddy (measured on
        # 2.11.4): the whole of /content/ would be refused, or every .js.
        guard = "\n".join(rds.render_upload_guard()) + "\n"
        path_lines = [line.strip() for line in guard.splitlines() if line.strip().startswith("path ")]
        self.assertEqual(len(path_lines), 2)
        prefix_line = next(line for line in path_lines if "/content/" in line)
        extension_line = next(line for line in path_lines if "*.js" in line)
        self.assertNotIn("*.", prefix_line)
        self.assertNotIn("/content/", extension_line)

    def test_the_pattern_matches_every_prefix_extension_case_and_depth(self):
        for prefix in self.PREFIXES:
            for extension in self.EXTENSIONS:
                for path in (
                    f"{prefix}x.{extension}",
                    f"{prefix}2026/11/x.{extension}",
                    f"{prefix}2026/11/X.{extension.upper()}",
                    f"{prefix}2026/11/x-abc123.{extension}",
                    f"/{prefix}x.{extension}",
                    f"{prefix}a//b/x.{extension}",
                    f"{prefix}x.{extension}/",
                ):
                    with self.subTest(path=path):
                        self.assertIsNotNone(self.pattern.match(path))

    def test_the_pattern_leaves_other_paths_alone(self):
        for path in (
            "/content/images/a.png", "/content/images/2026/11/a.webp", "/content/files/report.pdf",
            "/content/media/clip.mp4", "/content/files/x.jsx", "/content/files/js", "/content/files/x.js.png",
            "/ghost/assets/app.js", "/assets/built/main.css", "/x.js", "/content/other/x.js", "/content/x.js",
            "/members/api/member/", "/ghost/api/admin/files/upload/",
        ):
            with self.subTest(path=path):
                self.assertIsNone(self.pattern.match(path))

    def test_every_method_is_refused(self):
        self.assertNotIn("method", "\n".join(rds.render_upload_guard()))

    def test_each_matcher_is_followed_by_a_403(self):
        guard = "\n".join(rds.render_upload_guard())
        self.assertEqual(guard.count("respond @"), 2)
        self.assertIn("respond @activeUploadByPath 403", guard)
        self.assertIn("respond @activeUploadByPattern 403", guard)

    def test_nosniff_is_on_every_slot(self):
        for slot in ("0", "1"):
            self.assertIn('>X-Content-Type-Options "nosniff"', "\n".join(slot_section(self.text, slot)))

    def test_it_is_independent_of_the_policy_mode(self):
        for mode in ("enforcing", "report-only"):
            with self.subTest(mode=mode):
                self.assertIn("respond @activeUploadByPath 403", block(contentSecurityPolicyMode=mode))

    def test_the_guard_adds_no_handler(self):
        for slot in ("0", "1"):
            handles = [line.strip() for line in slot_section(self.text, slot) if line.strip().startswith("handle")]
            self.assertEqual(handles, ["handle @federationPaths {", "handle @landing {", "handle @gateOwn {", "handle {"])

    def test_the_print_flag_prints_the_refusals_alone(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = rds.main(["--print-upload-guard"])
        self.assertEqual(code, 0)
        self.assertEqual(
            out.getvalue(),
            "\n".join([*rds.render_theme_install_refusal(), *rds.render_upload_guard()]) + "\n",
        )

    def test_the_print_flag_carries_the_theme_refusal_the_local_rig_imports(self):
        # The local rig mounts only this printed block (isolation-attack
        # src/rig/localRig.ts). Without the theme refusal here, a hostile theme
        # uploads and activates on the rig, and its script file runs on the origin.
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rds.main(["--print-upload-guard"])
        printed = out.getvalue()
        self.assertIn("\t\t\t@themeInstall {\n\t\t\t\tmethod POST\n", printed)
        self.assertIn(f"path {' '.join(rds.THEME_INSTALL_PATH_GLOBS)}", printed)
        self.assertIn("respond @themeInstall 403", printed)


class HeaderTests(unittest.TestCase):
    def test_noindex_on_the_site(self):
        self.assertIn('>X-Robots-Tag "noindex, nofollow"', block())

    def test_nosniff_on_the_error_response_at_the_site_level(self):
        text = two_slots()
        self.assertEqual(text.count("handle_errors {"), 1)
        self.assertIn('\thandle_errors {\n\t\theader {\n\t\t\t>X-Content-Type-Options "nosniff"\n\t\t}\n\t}\n', text)
        self.assertLess(text.index("\t@slot1 host"), text.index("\thandle_errors {"))
        self.assertLess(text.index("\thandle_errors {"), text.index("\thandle {\n\t\tabort"))

    def test_report_only_policy_uses_the_report_only_header(self):
        text = block()
        self.assertIn('>Content-Security-Policy-Report-Only "', text)
        self.assertNotIn('>Content-Security-Policy "', text)

    def test_enforcing_policy_uses_the_enforcing_header(self):
        text = block(contentSecurityPolicyMode="enforcing")
        self.assertIn('\t\t\t>Content-Security-Policy "default-src', text)
        self.assertNotIn("Report-Only", text)

    def test_policy_text_is_carried_verbatim(self):
        self.assertIn(EDGE["contentSecurityPolicy"], block())

    def test_policy_with_a_quote_is_refused(self):
        with self.assertRaises(rds.InvalidEdgeBlock):
            block(contentSecurityPolicy='default-src "x"')

    def test_a_demo_body_limit_of_64_mib_is_capped_at_10_mib(self):
        self.assertEqual(EDGE["requestBodyMaxSize"], "64MiB")
        self.assertIn("\t\tmax_size 10MiB\n", block())
        self.assertNotIn("64MiB", block())

    def test_a_smaller_body_limit_is_kept_as_the_descriptor_gave_it(self):
        self.assertIn("\t\tmax_size 5MiB\n", block(requestBodyMaxSize="5MiB"))
        self.assertIn("\t\tmax_size 9MB\n", block(requestBodyMaxSize="9MB"))

    def test_a_decimal_limit_of_ten_mb_is_below_ten_mib_and_kept(self):
        self.assertIn("\t\tmax_size 10MB\n", block(requestBodyMaxSize="10MB"))

    def test_an_unreadable_body_limit_is_refused(self):
        for bad in ("64 MiB", "big", "", None, 10485760):
            with self.subTest(bad=bad):
                with self.assertRaises(rds.InvalidEdgeBlock):
                    block(requestBodyMaxSize=bad)

    def test_a_body_limit_of_zero_is_refused(self):
        for bad in ("0", "0MiB", "000KB"):
            with self.subTest(bad=bad):
                with self.assertRaisesRegex(rds.InvalidEdgeBlock, "no limit"):
                    block(requestBodyMaxSize=bad)

    def test_the_demo_limit_is_ten_mib(self):
        self.assertEqual(rds.DEMO_BODY_LIMIT, "10MiB")
        self.assertEqual(rds.body_limit_bytes(rds.DEMO_BODY_LIMIT), 10 * 1024 * 1024)


class HealthTests(unittest.TestCase):
    def test_site_imports_its_slots_own_two_colour_snippet(self):
        text = caddyfile([("2", EDGE)])
        self.assertIn("import slot2-upstream", text)
        self.assertIn("(slot2-upstream) {", text)
        self.assertIn("lb_policy first", text)
        self.assertIn("health_headers {", text)
        self.assertIn("X-Colour-Upstream {http.reverse_proxy.active.target_upstream}", text)

    def test_every_import_resolves_to_a_defined_snippet(self):
        text = caddyfile([("0", EDGE)])
        self.assertIn("(slot0-upstream) {", text)

    def test_admin_api_is_off(self):
        self.assertIn("\tadmin off\n", caddyfile())


class GateEnvironmentTests(unittest.TestCase):
    """The gate keys its attempt ceilings on the socket peer unless that peer
    is listed in GATE_TRUSTED_PROXIES, and behind the edge the peer is always
    the edge. An unset list pools every visitor into one bucket."""

    @staticmethod
    def environment() -> dict[str, str]:
        render = getattr(rds, "render_gate_environment", None)
        assert render is not None, "render_demo_site renders no gate environment"
        pairs = [
            line.split("=", 1)
            for line in render().splitlines()
            if line and not line.startswith("#")
        ]
        return {key: value for key, value in pairs}

    def test_trusted_proxies_is_exactly_the_edge_address(self):
        self.assertEqual(self.environment().get("GATE_TRUSTED_PROXIES", ""), rde.DEMO_EDGE_ADDR)

    def test_trusted_proxies_is_one_host_never_a_range_or_a_list(self):
        value = self.environment().get("GATE_TRUSTED_PROXIES", "")
        self.assertNotEqual(value, "", "the trusted list is unset")
        self.assertNotIn(",", value)
        network = ipaddress.ip_network(value, strict=True)
        self.assertEqual(network.prefixlen, network.max_prefixlen)

    def test_the_gate_listens_where_the_site_block_dials_it(self):
        host, port = rds.GATE_UPSTREAM.rsplit(":", 1)
        environment = self.environment()
        self.assertEqual((environment.get("LISTEN_HOST", ""), environment.get("PORT", "")), (host, port))
        self.assertIn(f"reverse_proxy {rds.GATE_UPSTREAM}", block())

    def test_the_trusted_address_is_the_one_the_edge_dials_upstreams_from(self):
        trusted = self.environment().get("GATE_TRUSTED_PROXIES", "")
        self.assertEqual(trusted, rds.GATE_UPSTREAM.rsplit(":", 1)[0])
        self.assertIn(f"reverse_proxy {rde.DEMO_EDGE_ADDR}:", caddyfile())

    def test_main_writes_the_gate_environment_beside_the_caddyfile(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            edge_json = root / "edge.json"
            edge_json.write_text(json.dumps(EDGE), encoding="utf-8")
            code = rds.main([
                "--base", BASE, "--trial-form", TRIAL_FORM, "--site", f"0={edge_json}", "--tls", LOCAL_TLS,
                "--out", str(root / "Caddyfile"), "--gate-env-out", str(root / "gate.env"),
            ])
            self.assertEqual(code, 0)
            self.assertEqual((root / "gate.env").read_text(encoding="utf-8"), rds.render_gate_environment())


class InputTests(unittest.TestCase):
    BAD_BASES = {
        "upper case": "Demo-Domain.example.test",
        "leading dot": f".{BASE}",
        "trailing dot": f"{BASE}.",
        "a wildcard already": f"*.{BASE}",
        "a brace": f"{BASE} {{",
        "a trailing newline": f"{BASE}\n",
        "a leading space": f" {BASE}",
        "a single label": "test",
        "an IP address": "127.0.0.1",
        "an underscore": "demo_domain.example.test",
        "empty": "",
        "an empty label": "demo-domain..example.test",
        "a leading hyphen": "-demo.example.test",
        "a numeric top label": "example.123",
    }
    NOT_ONE_LABEL_BELOW = {
        "two labels below": f"a.b.{BASE}",
        "the base itself": BASE,
        "a sibling domain": "k7m-vale-bright.example.test",
        "another domain": "k7m-vale-bright.other.example.test",
        "the base as a label suffix": f"k7m.{BASE}.example.test",
        "a label glued onto the base": f"k7m{BASE}",
    }

    def test_base_must_be_a_plain_lower_case_domain(self):
        for reason, base in self.BAD_BASES.items():
            with self.subTest(base=reason):
                with self.assertRaises(rds.InvalidBaseDomain):
                    rds.render_caddyfile(
                        base, [("0", edge_for(f"k7m-vale-bright.{base}"))], tls=LOCAL_TLS, trial_form_url=TRIAL_FORM)

    def test_a_slot_host_must_be_exactly_one_label_below_the_base(self):
        for reason, host in self.NOT_ONE_LABEL_BELOW.items():
            with self.subTest(host=reason):
                with self.assertRaises(rds.HostOutsideWildcard):
                    caddyfile([("0", edge_for(host))])

    def test_a_host_used_by_two_slots_is_refused(self):
        with self.assertRaises(rds.InvalidEdgeBlock) as raised:
            caddyfile([("0", EDGE), ("1", EDGE)])
        self.assertIn("appears twice", str(raised.exception))

    def test_a_slot_used_twice_is_refused(self):
        with self.assertRaises(rds.InvalidEdgeBlock) as raised:
            caddyfile([("0", EDGE), ("0", SECOND_EDGE)])
        self.assertIn("slot 0 appears twice", str(raised.exception))

    def test_hostname_with_a_brace_is_refused(self):
        with self.assertRaises(rds.InvalidEdgeBlock):
            block(displayHostname=f"a.{BASE} {{\n respond 200")

    def test_a_hostname_that_is_not_text_is_refused_with_a_named_error(self):
        for host in (None, ["a"], 7):
            with self.subTest(host=host):
                with self.assertRaises(rds.InvalidEdgeBlock):
                    caddyfile([("0", edge_for(host))])

    def test_unknown_slot_is_refused(self):
        with self.assertRaises(rds.InvalidEdgeBlock):
            caddyfile([("9", EDGE)])


class TlsSourceTests(unittest.TestCase):
    REFUSED_DNS_DIRECTIVES = {
        "a newline and a second line": f"{DNS_DIRECTIVE}\n\trespond 200",
        "a trailing newline": f"{DNS_DIRECTIVE}\n",
        "a leading newline": f"\n{DNS_DIRECTIVE}",
        "a carriage return": f"{DNS_DIRECTIVE}\r",
        "a newline that closes the tls block": f"{DNS_DIRECTIVE}\n\t}}\n\trespond 200\n\ttls {{",
        "an extra closing brace": f"{DNS_DIRECTIVE}}}",
        "an extra opening brace": "dns hetzner {{file./etc/demo-edge/dns-token}",
        "a second directive on the line": f"{DNS_DIRECTIVE} dns other {{env.OTHER_TOKEN}}",
        "a second argument": f"{DNS_DIRECTIVE} {{env.OTHER_TOKEN}}",
        "a semicolon then a directive": f"{DNS_DIRECTIVE}; respond 200",
        "the block form": "dns hetzner {\n\tapi_token x\n}",
        "a literal token": "dns hetzner literal-token-value",
        "no argument": "dns hetzner",
        "a relative file path": "dns hetzner {file.dns-token}",
        "an empty file path": "dns hetzner {file.}",
        "a directory path": "dns hetzner {file./etc/demo-edge/}",
        "a doubled slash": "dns hetzner {file.//etc/dns-token}",
        "a space in the path": "dns hetzner {file./etc/dns token}",
        "a non-ASCII path": "dns hetzner {file./etc/dns-t\uff4fken}",
        "an empty env name": "dns hetzner {env.}",
        "a dotted env name": "dns hetzner {env.A.B}",
        "a default value": "dns hetzner {env.NAME:-fallback}",
        "another placeholder": "dns hetzner {http.request.uri}",
        "an upper case provider": "dns Hetzner {env.DNS_API_TOKEN}",
        "a tab separator": "dns\thetzner {env.DNS_API_TOKEN}",
        "a different directive": "tls internal",
        "empty": "",
    }
    ACCEPTED_DNS_DIRECTIVES = (
        DNS_DIRECTIVE,
        "dns hetzner {env.DNS_API_TOKEN}",
        "dns hetzner {file./run/demo-edge/dns_token-1.txt}",
        "dns hetzner {file./etc/a..b/token}",
    )
    DOT_SEGMENT_PATHS = (
        "/etc/../dns-token",
        "/..",
        "/etc/..",
        "/../dns-token",
        "/./dns-token",
        "/etc/.",
        "/etc/./dns-token",
    )

    def test_neither_tls_source_is_refused(self):
        with self.assertRaises(rds.InvalidTlsSource) as raised:
            rds.render_caddyfile(BASE, [("0", EDGE)], trial_form_url=TRIAL_FORM)
        self.assertIn("no default", str(raised.exception))
        with self.assertRaises(rds.InvalidTlsSource):
            caddyfile(tls=None, dns_directive=None)

    def test_both_tls_sources_are_refused(self):
        with self.assertRaises(rds.InvalidTlsSource):
            caddyfile(tls=LOCAL_TLS, dns_directive=DNS_DIRECTIVE)

    def test_a_dns_directive_with_a_newline_brace_or_second_directive_is_refused(self):
        for reason, directive in self.REFUSED_DNS_DIRECTIVES.items():
            with self.subTest(directive=reason):
                with self.assertRaises(rds.InvalidDnsDirective):
                    caddyfile(tls=None, dns_directive=directive)

    def test_a_dns_directive_path_with_dot_dot_is_refused(self):
        for path in self.DOT_SEGMENT_PATHS:
            with self.subTest(path=path):
                with self.assertRaises(rds.InvalidDnsDirective):
                    caddyfile(tls=None, dns_directive=f"dns hetzner {{file.{path}}}")

    def test_a_dns_directive_with_one_placeholder_is_accepted(self):
        for directive in self.ACCEPTED_DNS_DIRECTIVES:
            with self.subTest(directive=directive):
                self.assertIn(f"\ttls {{\n\t\t{directive}\n\t\tpropagation_delay 2m\n\t}}\n", caddyfile(tls=None, dns_directive=directive))

    def test_a_refused_dns_directive_is_never_echoed(self):
        # A literal token is the secret this pattern exists to keep out of the file.
        with self.assertRaises(rds.InvalidDnsDirective) as raised:
            caddyfile(tls=None, dns_directive="dns hetzner SECRET-LOOKING-VALUE")
        self.assertNotIn("SECRET-LOOKING-VALUE", str(raised.exception))
        self.assertNotIn("SECRET-LOOKING-VALUE", repr(raised.exception))

    def test_the_dns_directive_is_not_accepted_by_the_tls_option(self):
        with self.assertRaises(rds.InvalidTlsSource):
            caddyfile(tls=DNS_DIRECTIVE, dns_directive=None)

    def test_tls_directive_must_be_one_directive(self):
        with self.assertRaises(rds.InvalidTlsSource):
            caddyfile(tls="tls internal\n\trespond 200")


class CommandLineTests(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = pathlib.Path(self.directory.name)
        self.first = self.root / "edge0.json"
        self.second = self.root / "edge1.json"
        self.first.write_text(json.dumps(EDGE), encoding="utf-8")
        self.second.write_text(json.dumps(SECOND_EDGE), encoding="utf-8")
        self.out = self.root / "Caddyfile"

    def test_main_renders_every_site_in_one_file(self):
        code = rds.main([
            "--base", BASE, "--trial-form", TRIAL_FORM, "--site", f"0={self.first}", "--site", f"1={self.second}",
            "--dns-directive", DNS_DIRECTIVE, "--out", str(self.out),
        ])
        self.assertEqual(code, 0)
        expected = caddyfile([("0", EDGE), ("1", SECOND_EDGE)], tls=None, dns_directive=DNS_DIRECTIVE)
        self.assertEqual(self.out.read_text(encoding="utf-8"), expected)

    def test_main_without_a_tls_source_writes_nothing(self):
        with self.assertRaises(rds.InvalidTlsSource):
            rds.main(["--base", BASE, "--trial-form", TRIAL_FORM, "--site", f"0={self.first}", "--out", str(self.out)])
        self.assertFalse(self.out.exists())

    def test_main_refuses_a_site_without_a_slot_and_a_file(self):
        for site in ("0", "=file.json", "0="):
            with self.subTest(site=site):
                with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as raised:
                    rds.main(["--base", BASE, "--trial-form", TRIAL_FORM, "--site", site, "--tls", LOCAL_TLS])
                self.assertEqual(raised.exception.code, 2)

    def test_main_requires_a_base_and_a_site(self):
        for argv in (["--site", f"0={self.first}", "--tls", LOCAL_TLS], ["--base", BASE, "--trial-form", TRIAL_FORM, "--tls", LOCAL_TLS]):
            with self.subTest(argv=argv[0]):
                with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as raised:
                    rds.main(argv)
                self.assertEqual(raised.exception.code, 2)


def federation_routes(section: list[str]) -> list[str]:
    """The lines of one slot's section that name a federation path, outside
    the renderer's own refusal. Anything left is a route the demo host serves."""
    refusal = {line.strip() for line in rds.render_federation_refusal()}
    return [
        line.strip() for line in section
        if line.strip() not in refusal and any(path in line for path in rds.FEDERATION_PATHS)
    ]


class FederationRefusalTests(unittest.TestCase):
    def setUp(self):
        self.text = two_slots()

    def test_every_slot_refuses_every_federation_path(self):
        for slot in ("0", "1"):
            section = "\n".join(line.strip() for line in slot_section(self.text, slot))
            with self.subTest(slot=slot):
                self.assertIn(
                    "@federationPaths path /.ghost/activitypub* /.well-known/webfinger* /.well-known/nodeinfo*",
                    section,
                )
                self.assertIn("handle @federationPaths {", section)
                self.assertIn("respond 404", section)

    def test_the_refusal_sits_before_the_gate(self):
        for slot in ("0", "1"):
            lines = [line.strip() for line in slot_section(self.text, slot)]
            with self.subTest(slot=slot):
                self.assertLess(lines.index("handle @federationPaths {"),
                                lines.index("@gateOwn path /__gate/login /__gate/start /__gate/enter /__gate/jost.woff2"))

    def test_no_federation_route_is_served_outside_the_refusal(self):
        for slot in ("0", "1"):
            with self.subTest(slot=slot):
                self.assertEqual(federation_routes(slot_section(self.text, slot)), [])

    def test_a_route_added_in_a_scratch_copy_is_found_by_the_same_assertion(self):
        section = slot_section(self.text, "0") + [
            "\thandle /.ghost/activitypub* {",
            "\t\treverse_proxy 127.0.0.1:1",
            "\t}",
        ]
        self.assertEqual(federation_routes(section), ["handle /.ghost/activitypub* {"])

    def test_the_refusal_is_the_only_federation_text_in_the_slot_body(self):
        body = rds.render_slot_body("0", EDGE, TRIAL_FORM)
        self.assertEqual(federation_routes(body), [])


# The adapted config is what Caddy runs, so the refusal is proven on that, not on
# the text: Caddy orders a `respond` after a `handle`, so a text-ordered refusal
# can sit behind the slot's terminal catch-all and never answer. The image is the
# pinned Caddy (v2.11.9 for the demo edge); the local tag is overridable.
CADDY_BIN = os.environ.get("CADDY_BIN")
CADDY_IMAGE = os.environ.get(
    "CADDY_IMAGE",
    "caddy:2.11.9-alpine@sha256:fc9cbc100585871d18d4e451cca7021785c90a7006087427ae5ceb3e4efe6424",
)
FEDERATION_SAMPLES = ("/.ghost/activitypub/inbox", "/.ghost/activitypub", "/.well-known/webfinger",
                      "/.well-known/nodeinfo", "/.well-known/nodeinfo/2.0")
CONTAINER_PORT = 18080


def _docker_create(args: list[str], name: str) -> None:
    """Containers get their input by copy, not bind mount: on this host a bind
    mount leaves the container in Created."""
    subprocess.run(["docker", "create", "--name", name, *args], check=True, capture_output=True, text=True)


def _docker_copy_in(name: str, source: pathlib.Path, target: str) -> None:
    subprocess.run(["docker", "cp", str(source), f"{name}:{target}"], check=True, capture_output=True)


def caddy_adapt(text: str) -> dict[str, Any]:
    """`caddy adapt` of the rendered Caddyfile: the binary at CADDY_BIN, or the
    Caddy image with the file copied in."""
    with tempfile.TemporaryDirectory() as tmp:
        source = pathlib.Path(tmp, "Caddyfile")
        source.write_text(text, encoding="utf-8")
        if CADDY_BIN:
            run = subprocess.run([CADDY_BIN, "adapt", "--config", str(source), "--adapter", "caddyfile"],
                                 capture_output=True, text=True, check=False)
        else:
            name = f"caddy-adapt-{os.getpid()}-{time.monotonic_ns()}"
            try:
                _docker_create(["--entrypoint", "caddy", CADDY_IMAGE,
                                "adapt", "--config", "/Caddyfile", "--adapter", "caddyfile"], name)
                _docker_copy_in(name, source, "/Caddyfile")
                run = subprocess.run(["docker", "start", "-a", name], capture_output=True, text=True, check=False)
            finally:
                subprocess.run(["docker", "rm", "-f", name], capture_output=True, check=False)
    if run.returncode != 0:
        raise AssertionError(f"caddy adapt failed: {run.stderr.strip()}")
    return json.loads(run.stdout)


@contextlib.contextmanager
def caddy_serving(config: dict[str, Any], port: int) -> Iterator[None]:
    """A running Caddy with `config` listening on 127.0.0.1:`port`."""
    with tempfile.TemporaryDirectory() as tmp:
        payload = pathlib.Path(tmp, "config.json")
        payload.write_text(json.dumps(config), encoding="utf-8")
        if CADDY_BIN:
            process = subprocess.Popen([CADDY_BIN, "run", "--config", str(payload)],
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                yield
            finally:
                process.terminate()
                process.wait(timeout=10)
        else:
            name = f"federation-proof-{port}"
            try:
                _docker_create(["-p", f"127.0.0.1:{port}:{CONTAINER_PORT}", "--entrypoint", "caddy", CADDY_IMAGE,
                                "run", "--config", "/config.json"], name)
                _docker_copy_in(name, payload, "/config.json")
                subprocess.run(["docker", "start", name], check=True, capture_output=True, text=True)
                yield
            finally:
                subprocess.run(["docker", "rm", "-f", name], capture_output=True, check=False)


def route_lists(node: Any):
    """Every `routes` list in an adapted config, at any depth."""
    if isinstance(node, dict):
        for key, value in node.items():
            if key == "routes" and isinstance(value, list):
                yield value
            yield from route_lists(value)
    elif isinstance(node, list):
        for item in node:
            yield from route_lists(item)


def route_paths(route: Mapping[str, Any]) -> list[str]:
    return [p for matcher in route.get("match", []) for p in matcher.get("path", [])]


def is_federation(route: Mapping[str, Any]) -> bool:
    return any(path.startswith(("/.ghost/activitypub", "/.well-known/webfinger", "/.well-known/nodeinfo"))
               for path in route_paths(route))


def static_status(route: Mapping[str, Any]) -> str | None:
    """The status of the first `static_response` anywhere in one route's handler
    tree. A matched route ends in one: Caddy's adapter sets no `terminal` flag."""
    stack: list[Any] = [route.get("handle", [])]
    while stack:
        node = stack.pop()
        if isinstance(node, dict):
            if node.get("handler") == "static_response":
                return str(node.get("status_code"))
            stack.extend(node.values())
        elif isinstance(node, list):
            stack.extend(node)
    return None


class FederationCaddyTests(unittest.TestCase):
    """The refusal on real Caddy: the adapted route order, and what a running
    Caddy answers. Needs CADDY_BIN or Docker with the Caddy image; it fails
    rather than skips."""

    @classmethod
    def setUpClass(cls):
        cls.host = rds._slot_host(EDGE, BASE)
        cls.config = caddy_adapt(caddyfile())

    def test_the_refusal_is_a_terminal_404_route_before_the_gate(self):
        lists = [routes for routes in route_lists(self.config)
                 if any(is_federation(route) for route in routes)]
        self.assertEqual(len(lists), 1, "the federation refusal must sit in one slot's route list")
        routes = lists[0]
        fed = next(i for i, route in enumerate(routes) if is_federation(route))
        gate = next(i for i, route in enumerate(routes) if "/__gate/login" in route_paths(route))
        self.assertLess(fed, gate, "the refusal must come before the gate's own route")
        self.assertEqual(static_status(routes[fed]), "404")

    def test_no_federation_route_is_served_by_the_adapted_config(self):
        federation = [route for routes in route_lists(self.config) for route in routes if is_federation(route)]
        self.assertTrue(federation)
        for route in federation:
            with self.subTest(paths=route_paths(route)):
                self.assertEqual(static_status(route), "404")

    def test_a_running_caddy_answers_every_federation_path_with_404(self):
        config = copy.deepcopy(self.config)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        listen = f":{port}" if CADDY_BIN else f":{CONTAINER_PORT}"
        for server in config["apps"]["http"]["servers"].values():
            # The gate's upstream is 127.0.0.1:8080: Caddy must not listen there.
            server["listen"] = [listen]
            server["automatic_https"] = {"disable": True}
        with caddy_serving(config, port):
            self._wait_for(port)
            for path in FEDERATION_SAMPLES:
                with self.subTest(path=path):
                    self.assertEqual(self._status(port, path), 404)
            # Control: a path that is not federation is forwarded, not refused as 404.
            self.assertNotEqual(self._status(port, "/ghost/"), 404)

    def _status(self, port: int, path: str) -> int:
        request = urllib.request.Request(f"http://127.0.0.1:{port}{path}", headers={"Host": self.host})
        try:
            with urllib.request.urlopen(request, timeout=10) as response:
                return response.status
        except urllib.error.HTTPError as error:
            return error.code

    def _wait_for(self, port: int) -> None:
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            try:
                self._status(port, "/")
                return
            except OSError:
                time.sleep(0.5)
        raise AssertionError("the Caddy did not start listening")


def _dial_addresses(node: Any) -> set[str]:
    """Every `dial` address in an adapted config, at any depth."""
    found: set[str] = set()
    if isinstance(node, dict):
        for key, value in node.items():
            if key == "dial" and isinstance(value, str):
                found.add(value)
            else:
                found |= _dial_addresses(value)
    elif isinstance(node, list):
        for item in node:
            found |= _dial_addresses(item)
    return found


def _health_addresses(node: Any) -> set[str]:
    """Every address an active health check in an adapted config asks: the host of
    each upstream with the check's own `port`, which no `dial` names."""
    found: set[str] = set()
    if isinstance(node, dict):
        port = node.get("health_checks", {}).get("active", {}).get("port")
        if port:
            for upstream in node.get("upstreams", []):
                found.add(f"{upstream['dial'].rpartition(':')[0]}:{port}")
        for value in node.values():
            found |= _health_addresses(value)
    elif isinstance(node, list):
        for item in node:
            found |= _health_addresses(item)
    return found


def _body_limits(node: Any) -> list[int]:
    """The byte count of every request-body limit in an adapted config."""
    if isinstance(node, list):
        return [limit for item in node for limit in _body_limits(item)]
    if not isinstance(node, dict):
        return []
    # The handler that only puts a matched body back (`set`) carries no limit of its own.
    limits = node.get("handler") == "request_body" and "set" not in node
    own = [node.get("max_size", 0)] if limits else []
    return own + [limit for value in node.values() for limit in _body_limits(value)]


def _stub_server(listen: str, body: str) -> dict[str, Any]:
    """A server that answers 200 with `body` to every request. It stands in for the
    gate's verify address or the Ghost upstream, in the same container as Caddy."""
    return {
        "listen": [listen],
        "automatic_https": {"disable": True},
        "routes": [{"handle": [{"handler": "static_response", "status_code": "200", "body": body}]}],
    }


class AdminRefusalCaddyTests(unittest.TestCase):
    """The Admin API refusals on a running Caddy. The gate and the Ghost upstream
    are answered by stubs in the same Caddy config: the gate with GATE-OK, the
    upstream with REACHED-GHOST. A refused request is answered 403 and its body is
    never REACHED-GHOST. Requests go out raw (http.client), so nothing is tidied
    before Caddy sees it. Needs CADDY_BIN or Docker with the Caddy image; it fails
    rather than skips."""

    REACHED = "REACHED-GHOST"
    SPELLINGS = (
        ("DELETE", "/GHOST/API/ADMIN/DB/", "upper case"),
        ("DELETE", "/ghost/api/admin//db/", "doubled slash"),
        ("DELETE", "//ghost/api/admin/db/", "doubled slash before the prefix"),
        ("DELETE", "/ghost/api/admin/%64b/", "percent-encoded letter"),
        ("DELETE", "/ghost/api/admin/x/../db/", "dot segment"),
        ("POST", "/GHOST/API/ADMIN/INTEGRATIONS/", "upper case"),
        ("POST", "/ghost/api/admin//integrations/", "doubled slash"),
        ("POST", "//ghost/api/admin/integrations/", "doubled slash before the prefix"),
        ("POST", "/ghost/api/admin/%69ntegrations/", "percent-encoded letter"),
        ("POST", "/ghost/api/admin/x/../integrations/", "dot segment"),
    )
    PASSED_ON = (
        ("GET", "/ghost/api/admin/integrations/"),
        ("GET", "/ghost/api/admin/integrations/abc"),
        ("GET", "/ghost/api/admin/webhooks"),
        ("GET", "/ghost/api/admin/posts/export/"),
        ("GET", "/ghost/api/admin/members/upload/"),
        ("GET", "/ghost/api/admin/settings/"),
        ("GET", "/ghost/api/admin/oembed"),
        ("POST", "/ghost/api/admin/posts/"),
        ("POST", "/ghost/api/admin/images/upload/"),
        ("POST", "/ghost/api/admin/session/"),
        ("PUT", "/ghost/api/admin/db/"),
        ("GET", "/ghost/api/admin/posts/upload"),
    )

    @classmethod
    def setUpClass(cls):
        cls.host = rds._slot_host(EDGE, BASE)
        cls._serving = contextlib.ExitStack()
        cls._serve(caddyfile())

    @classmethod
    def _serve(cls, text: str) -> None:
        """Runs `text` on a real Caddy until the class is torn down, its gate and
        its slot answered by stubs. The class's requests go to the latest one."""
        config = copy.deepcopy(caddy_adapt(text))
        cls.body_limits = _body_limits(config)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            cls.port = sock.getsockname()[1]
        listen = f":{cls.port}" if CADDY_BIN else f":{CONTAINER_PORT}"
        servers = config["apps"]["http"]["servers"]
        for server in servers.values():
            server["listen"] = [listen]
            server["automatic_https"] = {"disable": True}
        for index, address in enumerate(sorted(_dial_addresses(config))):
            body = "GATE-OK" if address == rds.GATE_UPSTREAM else cls.REACHED
            servers[f"stub{index}"] = _stub_server(address, body)
        # Without an answer here Caddy takes the slot for down and answers 503.
        for index, address in enumerate(sorted(_health_addresses(config))):
            servers[f"health{index}"] = _stub_server(address, "HEALTHY")
        cls._serving.enter_context(caddy_serving(config, cls.port))
        cls._wait_until_forwarding()

    @classmethod
    def tearDownClass(cls):
        cls._serving.close()

    @classmethod
    def _wait_until_forwarding(cls) -> None:
        """Until an ordinary request reaches the stub, so past the first health check."""
        deadline = time.monotonic() + 30
        last: object = None
        while time.monotonic() < deadline:
            try:
                last = cls._send("GET", "/ghost/api/admin/settings/")
                if last == (200, cls.REACHED):
                    return
            except OSError as error:
                last = error
            time.sleep(0.5)
        raise AssertionError(f"the Caddy did not start forwarding: {last}")

    @classmethod
    def _send(cls, method: str, raw_path: str) -> tuple[int, str]:
        connection = http.client.HTTPConnection("127.0.0.1", cls.port, timeout=10)
        try:
            connection.putrequest(method, raw_path, skip_host=True, skip_accept_encoding=True)
            connection.putheader("Host", cls.host)
            connection.endheaders()
            response = connection.getresponse()
            return response.status, response.read().decode("utf-8", "replace")
        finally:
            connection.close()

    def test_caddy_reads_every_body_limit_as_ten_mebibytes_or_less(self):
        self.assertIn(10 * 1024 * 1024, self.body_limits)
        for limit in self.body_limits:
            self.assertGreater(limit, 0)
            self.assertLessEqual(limit, 10 * 1024 * 1024)

    def test_every_listed_row_and_method_is_refused_and_never_reaches_ghost(self):
        for row in rds.DEMO_ADMIN_REFUSALS:
            for method in expected_methods(row):
                for root in ("/ghost/api/admin", "/ghost/api/v4/admin"):
                    for tail in ("", "/"):
                        path = root + row.path.replace("*", "abc") + tail
                        with self.subTest(row=row.name, method=method, path=path):
                            status, body = self._send(method, path)
                            self.assertEqual(status, 403)
                            self.assertNotIn(self.REACHED, body)

    def test_spellings_of_the_db_and_integrations_addresses_are_refused(self):
        for method, path, reason in self.SPELLINGS:
            with self.subTest(spelling=reason, method=method, path=path):
                status, body = self._send(method, path)
                self.assertEqual(status, 403)
                self.assertNotIn(self.REACHED, body)

    # A body as it goes over the wire, and why a browser still reads a picture in it.
    PICTURE_BODIES = (
        (r'{"posts":[{"codeinjection_head":"<img src=\"data:image/png;base64,AAAA\">"}]}', "plain"),
        (r'{"posts":[{"lexical":"{\"html\":\"<img src=\\\"data:image/png;base64,AAAA\\\">\"}"}]}', "html card"),
        (r'{"settings":[{"key":"logo","value":"data:image/png;base64,AAAA"}]}', "picture field"),
        (r'{"users":[{"profile_image":"DATA:IMAGE/PNG;BASE64,AAAA"}]}', "upper case"),
        (r'{"a":"<img src=\"data:image\/png;base64,AAAA\">"}', "escaped slash"),
        (r'{"a":"<img src=\"data:;base64,AAAA\">"}', "no media type"),
        (r'{"a":"<img src=\"data:,AAAA\">"}', "nothing before the comma"),
        (r'{"a":"<img src=\"data: text/plain ;base64,AAAA\">"}', "spaces and another type"),
        (r'{"a":"<img src=\"da\nta:image/png;base64,AAAA\">"}', "line break in the scheme"),
        (r'{"a":"<img src=\"da&Tab;ta:image/png;base64,AAAA\">"}', "named tab in the scheme"),
        (r'{"a":"<img src=\"&#100;ata:image/png;base64,AAAA\">"}', "decimal reference"),
        (r'{"a":"<img src=\"&#x64;ata&colon;image/png;base64,AAAA\">"}', "hex and named references"),
        (r'{"a":"<p style=\"background:url(\\64 ata:image/png;base64,AAAA)\">"}', "css escape"),
        (r'{"a":"<img src=\"\u0064ata:image/png;base64,AAAA\">"}', "json escape"),
        (r'{"lexical":"{\"src\":\"\\u0064ata:image/png;base64,AAAA\"}"}', "json escape inside lexical"),
    )
    ORDINARY_BODIES = (
        r'{"posts":[{"title":"Open data: what the council holds"}]}',
        r'{"posts":[{"title":"The data:"}]}',
        r'{"posts":[{"lexical":"{\"text\":\"See the data:\",\"html\":\"<b>data:&nbsp;4, 5; 6</b>\"}"}]}',
        r'{"posts":[{"lexical":"{\"html\":\"<script>draw({data:rows,type:1})</script>\"}"}]}',
        r'{"posts":[{"lexical":"{\"src\":\"<base64String>\",\"text\":\"\\\\u0041 typed\"}"}]}',
        '{"posts":[{"title":"Caf\\u00e9 \u2019 \u2014"}]}',
        r'{"posts":[{"feature_image":"https://example.test/content/images/a.png"}]}',
    )
    JSON_TYPE = ("Content-Type", "application/json; charset=UTF-8")

    @classmethod
    def _write(cls, body: bytes, *headers: tuple[str, str], method: str = "POST",
               path: str = "/ghost/api/admin/posts/") -> int:
        connection = http.client.HTTPConnection("127.0.0.1", cls.port, timeout=30)
        try:
            connection.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
            for name, value in (("Host", cls.host), ("Content-Length", str(len(body))), *headers):
                connection.putheader(name, value)
            connection.endheaders(body)
            return connection.getresponse().status
        finally:
            connection.close()

    def test_a_write_that_carries_a_data_picture_never_reaches_ghost(self):
        for text, reason in self.PICTURE_BODIES:
            for method in ("POST", "PUT"):
                with self.subTest(spelling=reason, method=method):
                    self.assertEqual(self._write(text.encode(), self.JSON_TYPE, method=method), 422)

    def test_the_picture_is_found_on_any_path_and_with_no_content_type(self):
        body = self.PICTURE_BODIES[0][0].encode()
        for path in ("/ghost/api/admin/settings/", "/ghost/api/v4/admin/tags/", "/members/api/member/"):
            with self.subTest(path=path):
                self.assertEqual(self._write(body, path=path), 422)

    def test_the_picture_is_found_at_the_end_of_a_large_body(self):
        body = b'{"a":"' + b"x" * (1536 * 1024) + b'data:image/png;base64,AAAA"}'
        self.assertEqual(self._write(body, self.JSON_TYPE), 422)

    def test_written_text_over_its_limit_is_refused_and_an_upload_of_that_size_is_not(self):
        body = b'{"a":"' + b"x" * (3 * 1024 * 1024) + b'"}'
        self.assertEqual(self._write(body, self.JSON_TYPE), 413)
        self.assertEqual(self._write(body, ("Content-Type", "multipart/form-data; boundary=x")), 200)

    def test_an_ordinary_write_reaches_ghost(self):
        for text in self.ORDINARY_BODIES:
            with self.subTest(body=text):
                self.assertEqual(self._write(text.encode(), self.JSON_TYPE), 200)

    def test_a_body_this_edge_cannot_read_is_refused(self):
        body = self.ORDINARY_BODIES[0].encode()
        json_type = ("Content-Type", "application/json")
        self.assertEqual(self._write(body, json_type, ("Content-Encoding", "gzip")), 415)
        for value in ("application/json; charset=utf-16le", "application/json; charset=utf-16; charset=utf-8"):
            with self.subTest(content_type=value):
                self.assertEqual(self._write(body, ("Content-Type", value)), 415)

    def test_an_upload_form_passes_and_a_second_type_does_not_borrow_that(self):
        body = self.PICTURE_BODIES[0][0].encode()
        form = ("Content-Type", "multipart/form-data; boundary=x")
        self.assertEqual(self._write(body, form, path="/ghost/api/admin/images/upload/"), 200)
        self.assertEqual(self._write(body, self.JSON_TYPE, form), 415)
        self.assertEqual(self._write(body, ("Content-Type", "application/json"), form), 422)
        self.assertEqual(self._write(body, form, ("Content-Type", "application/json")), 422)

    def _enforced(self, path: str) -> list[str]:
        """The policies a browser enforces on `path`, in the order they arrive."""
        request = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", headers={"Host": self.host})
        with urllib.request.urlopen(request, timeout=10) as response:
            return response.headers.get_all("Content-Security-Policy") or []

    def test_a_public_page_forbids_data_pictures_and_the_admin_does_not(self):
        self.assertEqual(self._enforced("/a-post/"), ["img-src 'self' https:"])
        self.assertEqual(self._enforced("/ghost/"), [])

    def test_the_picture_policy_stands_beside_an_enforcing_rendered_policy(self):
        report_only_port = self.port
        try:
            self._serve(caddyfile([("0", edge_for(self.host, contentSecurityPolicyMode="enforcing"))]))
            rendered = EDGE["contentSecurityPolicy"]
            self.assertCountEqual(self._enforced("/a-post/"), [rendered, rds.PUBLIC_PICTURE_POLICY])
            self.assertEqual(self._enforced("/ghost/"), [rendered])
        finally:
            type(self).port = report_only_port

    def test_kept_open_and_ordinary_admin_work_reaches_ghost(self):
        for method, path in self.PASSED_ON:
            with self.subTest(method=method, path=path):
                status, body = self._send(method, path)
                self.assertEqual(status, 200)
                self.assertEqual(body, self.REACHED)


# The front door: one static site for every trial. Its text names no trial, so
# the tests below read it as text, then run it on a real Caddy against a stub
# gate and stub colours.
FRONT_SLOTS = ("0", "3")
VISITOR_HOST = f"k7m-vale-bright.{BASE}"
SLOT_HEADER = "X-Demo-Slot"


def front_door(slots: tuple[str, ...] | list[str] = FRONT_SLOTS, policy: dict[str, Any] | None = None) -> str:
    return rds.render_front_door_caddyfile(BASE, list(slots), EDGE if policy is None else policy, tls=LOCAL_TLS, trial_form_url=TRIAL_FORM)


def front_door_site(text: str) -> list[str]:
    """The lines of the one site block, from its opening line to the end."""
    lines = text.splitlines()
    return lines[lines.index(f"*.{BASE} {{"):]


class FrontDoorTests(unittest.TestCase):
    """The front door as text: each rule, and the order Caddy runs it in."""

    def setUp(self) -> None:
        self.text = front_door()
        self.lines = self.text.splitlines()

    def index(self, line: str) -> int:
        self.assertIn(line, self.lines, f"missing line: {line!r}")
        return self.lines.index(line)

    def test_the_site_is_the_wildcard_and_names_no_slot_host(self):
        self.assertIn(f"*.{BASE} {{", self.lines)
        self.assertNotIn(EDGE["displayHostname"], self.text)
        for line in self.lines:
            self.assertNotRegex(line, r"^\s*@\w+ host ", "a per-host matcher is back")

    def test_the_output_does_not_depend_on_the_policy_hostname(self):
        other = edge_for(f"someone-else.{BASE}")
        self.assertEqual(front_door(policy=other), self.text)

    def test_the_visitors_slot_header_is_removed_before_the_gate_is_asked(self):
        # Both spellings: the hyphen form the gate sends, and the underscore form.
        self.assertLess(self.index(f"\t\t\t\trequest_header -{SLOT_HEADER}"),
                        self.index(f"\t\t\t\tforward_auth {rds.GATE_UPSTREAM} {{"))
        self.index("\t\t\t\trequest_header -X_Demo_Slot")

    def test_the_slot_header_is_copied_only_from_the_gates_answer(self):
        start = self.index(f"\t\t\t\tforward_auth {rds.GATE_UPSTREAM} {{")
        self.assertEqual(self.lines[start:start + 4], [
            f"\t\t\t\tforward_auth {rds.GATE_UPSTREAM} {{",
            f"\t\t\t\t\turi {rds.GATE_VERIFY_URI}",
            f"\t\t\t\t\tcopy_headers {SLOT_HEADER}",
            "\t\t\t\t}",
        ])

    def test_each_listed_slot_is_matched_on_the_gates_header_and_nothing_else_is(self):
        for slot in FRONT_SLOTS:
            self.index(f"\t\t\t\t@frontSlot{slot} header {SLOT_HEADER} {slot}")
            self.index(f"\t\t\t\t\timport {rde.snippet_name(slot)}")
        self.assertEqual(self.text.count("header X-Demo-Slot "), len(FRONT_SLOTS))
        self.assertNotIn("(slot1-upstream)", self.text)
        self.assertNotIn("(slot2-upstream)", self.text)

    def test_an_unlisted_slot_or_no_header_is_refused_by_the_catch_all(self):
        last_match = self.index(f"\t\t\t\t\timport {rde.snippet_name(FRONT_SLOTS[-1])}")
        catch_all = self.index("\t\t\t\thandle {")
        self.assertLess(last_match, catch_all)
        self.assertEqual(self.lines[catch_all:catch_all + 3], [
            "\t\t\t\thandle {", "\t\t\t\t\trespond 403", "\t\t\t\t}"])

    def test_there_is_no_abort_so_an_unknown_name_is_the_gates_to_answer(self):
        self.assertNotIn("abort", self.text)

    def test_every_request_is_asked_of_the_gate_except_the_gates_own_paths_and_the_start_page(self):
        forward = self.index(f"\t\t\t\tforward_auth {rds.GATE_UPSTREAM} {{")
        self.assertLess(self.index("\t\t@landing {"), forward)
        self.assertLess(self.index(f"\t\t@gateOwn path {' '.join(rds.GATE_OWN_PATHS)}"), forward)
        self.assertLess(self.index(f"\t\t@federationPaths path {' '.join(rds.FEDERATION_PATHS)}"), forward)

    def test_the_refusals_run_after_the_gate_and_before_any_slot(self):
        forward = self.index(f"\t\t\t\tforward_auth {rds.GATE_UPSTREAM} {{")
        slot = self.index(f"\t\t\t\t@frontSlot{FRONT_SLOTS[0]} header {SLOT_HEADER} {FRONT_SLOTS[0]}")
        for line in ("\t\t\t\t@membersImportByPath {", "\t\t\t\t@themeInstall {",
                     "\t\t\t\t@adminRefusal1ByPath {", "\t\t\t\t@activeUploadByPattern {"):
            with self.subTest(refusal=line):
                self.assertGreater(self.index(line), forward)
                self.assertLess(self.index(line), slot)

    def test_the_policy_headers_and_upload_limit_are_the_per_slot_ones(self):
        policy = "\n".join(f"\t{line}" if line else line for line in rds.render_policy(EDGE))
        self.assertIn(policy, self.text)
        self.assertIn("\t\t\t>X-Robots-Tag \"noindex, nofollow\"", self.text)

    def test_the_error_response_header_is_the_same_at_the_site_level(self):
        self.assertIn("\n".join(rds.render_error_headers()), self.text)

    def test_the_slot_snippets_are_only_the_listed_ones(self):
        self.assertIn("(slot0-upstream)", self.text)
        self.assertIn("(slot3-upstream)", self.text)
        self.assertNotIn("(slot5-upstream)", self.text)
        self.assertNotIn("(slot6-upstream)", self.text)

    def test_every_listed_slot_order_is_accepted_and_each_is_a_full_site(self):
        for slots in (("0",), ("6",), ("1", "2", "3", "4", "5", "6", "0"), ("5", "0")):
            with self.subTest(slots=slots):
                text = front_door(slots)
                self.assertEqual(front_door_site(text)[0], f"*.{BASE} {{")
                for slot in slots:
                    self.assertIn(f"\t\t\t\t@frontSlot{slot} header {SLOT_HEADER} {slot}", text)


class FrontDoorEmptyTests(unittest.TestCase):
    """The front door before any slot is listed: no trial can name a slot, and
    the gate is not asked about a trial request."""

    def setUp(self) -> None:
        self.text = front_door([])

    def test_no_slot_is_named_and_the_gate_is_not_asked_about_a_trial(self):
        self.assertNotIn(f"forward_auth {rds.GATE_UPSTREAM}", self.text)
        self.assertNotIn("copy_headers", self.text)
        self.assertNotIn("header X-Demo-Slot", self.text)
        self.assertNotIn("import slot", self.text)
        self.assertNotIn("(slot", self.text)
        self.assertIn("\t\t\t\thandle {\n\t\t\t\t\trespond 403\n\t\t\t\t}\n", self.text)

    def test_the_policy_and_the_gates_own_paths_still_render(self):
        policy = "\n".join(f"\t{line}" if line else line for line in rds.render_policy(EDGE))
        self.assertIn(policy, self.text)
        self.assertIn(f"\t\t@gateOwn path {' '.join(rds.GATE_OWN_PATHS)}", self.text)


class FrontDoorSlotListTests(unittest.TestCase):
    REFUSED = {
        "a duplicate": ["0", "0"],
        "a slot after a duplicate": ["3", "1", "3"],
        "the slot table's last-plus-one": ["7"],
        "a negative slot": ["-1"],
        "a word": ["x"],
        "a padded slot": ["03"],
        "a space": [" 3"],
        "an empty entry": ["3", ""],
    }

    def test_an_empty_duplicate_or_unknown_slot_is_refused(self):
        for reason, slots in self.REFUSED.items():
            with self.subTest(slots=reason):
                with self.assertRaises(rds.InvalidFrontDoor):
                    rds.render_front_door_caddyfile(BASE, slots, EDGE, tls=LOCAL_TLS, trial_form_url=TRIAL_FORM)

    def test_an_empty_slot_text_is_an_empty_list(self):
        self.assertEqual(rds.parse_front_door_slots(""), [])
        self.assertEqual(rds.parse_front_door_slots("0,3"), ["0", "3"])

    def test_an_empty_list_is_accepted(self):
        self.assertEqual(rds.validate_front_door_slots([]), [])

    def test_a_bad_policy_is_refused(self):
        with self.assertRaises(rds.InvalidEdgeBlock):
            rds.render_front_door_caddyfile(BASE, ["3"], edge_for(f"x.{BASE}", gate={"kind": "basic"}),
                                            tls=LOCAL_TLS, trial_form_url=TRIAL_FORM)
        with self.assertRaises(rds.InvalidTlsSource):
            rds.render_front_door_caddyfile(BASE, ["3"], EDGE, trial_form_url=TRIAL_FORM)

    def test_a_bad_base_is_refused(self):
        with self.assertRaises(rds.InvalidBaseDomain):
            rds.render_front_door_caddyfile("Demo.test", ["3"], EDGE, tls=LOCAL_TLS, trial_form_url=TRIAL_FORM)


class FrontDoorCommandLineTests(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = pathlib.Path(self.directory.name)
        self.policy = self.root / "policy.json"
        self.policy.write_text(json.dumps(EDGE), encoding="utf-8")
        self.out = self.root / "Caddyfile"

    def test_an_empty_slot_list_is_accepted_on_the_command_line(self):
        code = rds.main(["--front-door", "--base", BASE, "--trial-form", TRIAL_FORM, "--slots", "", "--policy", str(self.policy),
                         "--tls", LOCAL_TLS, "--out", str(self.out)])
        self.assertEqual(code, 0)
        self.assertEqual(self.out.read_text(encoding="utf-8"), front_door([]))

    def test_main_writes_the_front_door_for_its_slots(self):
        code = rds.main(["--front-door", "--base", BASE, "--trial-form", TRIAL_FORM, "--slots", "0,3", "--policy", str(self.policy),
                         "--tls", LOCAL_TLS, "--out", str(self.out)])
        self.assertEqual(code, 0)
        self.assertEqual(self.out.read_text(encoding="utf-8"), front_door())

    def test_the_front_door_refuses_a_site_or_a_gate_environment_beside_it(self):
        base = ["--front-door", "--base", BASE, "--trial-form", TRIAL_FORM, "--slots", "3", "--policy", str(self.policy), "--tls", LOCAL_TLS]
        with self.assertRaises(SystemExit):
            rds.main([*base, "--site", f"3={self.policy}"])
        with self.assertRaises(SystemExit):
            rds.main([*base, "--gate-env-out", str(self.root / "gate.env")])
        with self.assertRaises(SystemExit):
            rds.main(["--front-door", "--base", BASE, "--trial-form", TRIAL_FORM, "--policy", str(self.policy), "--tls", LOCAL_TLS])

    def test_a_policy_that_is_not_an_object_is_refused(self):
        self.policy.write_text("[]", encoding="utf-8")
        with self.assertRaises(rds.InvalidEdgeBlock):
            rds.main(["--front-door", "--base", BASE, "--trial-form", TRIAL_FORM, "--slots", "3", "--policy", str(self.policy),
                      "--tls", LOCAL_TLS, "--out", str(self.out)])
        self.assertFalse(self.out.exists())

    def test_the_per_slot_form_still_renders_unchanged(self):
        self.assertIn("\thandle @slot0 {", caddyfile())


# ---- real Caddy: the front door against a stub gate and stub colours ----

class _Stand:
    """What the stub gate answers next, and what the stub gate and colours saw."""

    def __init__(self) -> None:
        self.mode = "slot3"
        self.gate_slot_headers: list[str] = []
        self.gate_paths: list[str] = []
        self.hits: list[str] = []


GATE_ANSWERS = {"slot0": ("0", 200), "slot3": ("3", 200), "none": (None, 200),
                "slot1": ("1", 200), "unlisted5": ("5", 200), "unlisted6": ("6", 200), "denied": (None, 401),
                "error": (None, 503), "dead": (None, None)}


def _stub_handler(stand: _Stand, role: str, slot: str = "", colour: str = "") -> type:
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args: Any) -> None:
            pass

        def _answer(self) -> None:
            if role == "gate":
                stand.gate_slot_headers += self.headers.get_all(SLOT_HEADER) or []
                stand.gate_paths.append(self.path)
                if self.path.startswith(rds.GATE_VERIFY_URI):
                    value, status = GATE_ANSWERS[stand.mode]
                    if status is None:
                        return  # the gate drops the connection without an answer
                    self.send_response(status)
                    if value is not None:
                        self.send_header(SLOT_HEADER, value)
                    self.end_headers()
                    return
                self.send_response(200)
                self.end_headers()
                return
            if self.path == "/healthz":
                self.send_response(200)
                self.end_headers()
                return
            stand.hits.append(f"slot{slot}:{colour}")
            body = f"slot{slot} colour-{colour} {self.path}\n".encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _answer_any(self) -> None:
            self._answer()

    for verb in ("GET", "POST", "PUT", "DELETE", "HEAD"):
        setattr(Handler, f"do_{verb}", Handler._answer_any)
    return Handler


@contextlib.contextmanager
def _stub_servers(stand: _Stand) -> Iterator[None]:
    """The gate on its port and each listed slot's colours and health port, on loopback."""
    servers: list[http.server.ThreadingHTTPServer] = []
    try:
        servers.append(_listen(rds.GATE_PORT, _stub_handler(stand, "gate")))
        for slot in FRONT_SLOTS:
            servers.append(_listen(rde.slot_health_port(slot), _stub_handler(stand, "health", slot, "a")))
            servers.append(_listen(rde.slot_app_port(slot, "a"), _stub_handler(stand, "colour", slot, "a")))
            servers.append(_listen(rde.slot_app_port(slot, "b"), _stub_handler(stand, "colour", slot, "b")))
        yield
    finally:
        for server in servers:
            server.shutdown()
            server.server_close()


def _listen(port: int, handler: type) -> http.server.ThreadingHTTPServer:
    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


@contextlib.contextmanager
def front_door_serving(config: dict[str, Any], port: int) -> Iterator[None]:
    """A running Caddy with the front door's config on 127.0.0.1:`port`, over
    plain HTTP. Docker runs it on the host network, so its upstreams are the stubs
    on loopback, as on the demo host."""
    with tempfile.TemporaryDirectory() as tmp:
        payload = pathlib.Path(tmp, "config.json")
        payload.write_text(json.dumps(config), encoding="utf-8")
        if CADDY_BIN:
            process = subprocess.Popen([CADDY_BIN, "run", "--config", str(payload)],
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                yield
            finally:
                process.terminate()
                process.wait(timeout=10)
        else:
            name = f"front-door-proof-{port}"
            try:
                _docker_create(["--network", "host", "--entrypoint", "caddy", CADDY_IMAGE,
                                "run", "--config", "/config.json"], name)
                _docker_copy_in(name, payload, "/config.json")
                subprocess.run(["docker", "start", name], check=True, capture_output=True, text=True)
                yield
            finally:
                subprocess.run(["docker", "rm", "-f", name], capture_output=True, check=False)


class _LiveFrontDoor:
    """Starts the front door for SLOTS on real Caddy, against a stub gate and
    stub colours, and sends visitor requests to it. Needs CADDY_BIN or Docker
    with the Caddy image; it fails rather than skips, as FederationCaddyTests does."""

    SLOTS: tuple[str, ...] = FRONT_SLOTS
    port: int
    stand: _Stand

    @classmethod
    def setUpClass(cls: Any) -> None:
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            cls.port = sock.getsockname()[1]
        cls.stand = _Stand()
        stack = contextlib.ExitStack()
        cls.addClassCleanup(stack.close)
        stack.enter_context(_stub_servers(cls.stand))
        config = caddy_adapt(front_door(cls.SLOTS))
        for server in config["apps"]["http"]["servers"].values():
            server["listen"] = [f":{cls.port}"]
            server["automatic_https"] = {"disable": True}
        stack.enter_context(front_door_serving(config, cls.port))
        deadline = time.monotonic() + 60
        while True:
            try:
                if cls._send("GET", "/start")[0] == 302:
                    return
            except OSError:
                pass
            if time.monotonic() > deadline:
                raise AssertionError("the front door did not start listening")
            time.sleep(0.5)

    @classmethod
    def _send(cls, method: str, path: str, headers: tuple[tuple[str, str], ...] = ()) -> tuple[int, str]:
        connection = http.client.HTTPConnection("127.0.0.1", cls.port, timeout=10)
        try:
            connection.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
            connection.putheader("Host", VISITOR_HOST)
            for name, value in headers:
                connection.putheader(name, value)
            connection.endheaders()
            response = connection.getresponse()
            return response.status, response.read().decode("utf-8", "replace")
        finally:
            connection.close()

    def setUp(self) -> None:
        self.stand.hits.clear()
        self.stand.gate_slot_headers.clear()
        self.stand.gate_paths.clear()

    def _visit(self, mode: str, headers: tuple[tuple[str, str], ...] = (), method: str = "GET",
               path: str = "/") -> tuple[int, str]:
        self.stand.mode = mode
        return self._send(method, path, headers)

class FrontDoorCaddyTests(_LiveFrontDoor, unittest.TestCase):
    """The listed slots on real Caddy: the gate names the slot, and nothing else reaches one."""

    def test_slot_3_reaches_only_slot_3(self):
        status, body = self._visit("slot3")
        self.assertEqual(status, 200)
        self.assertTrue(body.startswith("slot3 colour-a"), body)
        self.assertEqual(set(self.stand.hits), {"slot3:a"})

    def test_the_gate_chooses_the_slot_and_the_other_listed_slot_is_reachable_only_by_it(self):
        status, body = self._visit("slot0")
        self.assertTrue(body.startswith("slot0 colour-a"), body)
        self.assertEqual(set(self.stand.hits), {"slot0:a"})

    def test_the_visitors_header_is_ignored_when_the_gate_sends_none(self):
        status, body = self._visit("none", ((SLOT_HEADER, "3"),))
        self.assertEqual(status, 403)
        self.assertEqual(self.stand.hits, [])

    def test_the_visitors_header_never_reaches_the_gate(self):
        self._visit("slot3", ((SLOT_HEADER, "0"),))
        self.assertEqual(self.stand.gate_slot_headers, [])

    def test_a_slot_outside_the_list_is_refused(self):
        for mode in ("unlisted5", "unlisted6"):
            with self.subTest(mode=mode):
                status, _ = self._visit(mode)
                self.assertEqual(status, 403)
        self.assertEqual(self.stand.hits, [])

    def test_the_odd_spellings_of_the_visitors_header_are_removed(self):
        spellings = (
            (("x-demo-slot", "3"),),
            (("X_DEMO_SLOT", "3"),),
            (("X-Demo-Slot", "3"), ("X-Demo-Slot", "3")),
        )
        for headers in spellings:
            with self.subTest(headers=headers):
                self.stand.hits.clear()
                status, body = self._visit("slot0", headers)
                self.assertTrue(body.startswith("slot0 colour-a"), body)
                self.assertEqual(set(self.stand.hits), {"slot0:a"})
                status, _ = self._visit("none", headers)
                self.assertEqual(status, 403)

    def test_the_gate_being_down_refuses_and_never_proxies(self):
        for mode, expected in (("error", 503), ("dead", 502)):
            with self.subTest(mode=mode):
                status, _ = self._visit(mode, ((SLOT_HEADER, "3"),))
                self.assertNotEqual(status, 200)
                self.assertEqual(status, expected)
        self.assertEqual(self.stand.hits, [])

    def test_a_visitor_with_no_passphrase_gets_the_gates_401(self):
        status, _ = self._visit("denied")
        self.assertEqual(status, 401)
        self.assertEqual(self.stand.hits, [])

    def test_the_start_page_is_public_and_needs_no_gate(self):
        status, _ = self._visit("error", path="/start")
        self.assertEqual(status, 302)

    def test_the_policy_headers_are_on_a_routed_response(self):
        self.stand.mode = "slot3"
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            connection.putrequest("GET", "/", skip_host=True, skip_accept_encoding=True)
            connection.putheader("Host", VISITOR_HOST)
            connection.endheaders()
            response = connection.getresponse()
            response.read()
            self.assertEqual(response.getheader("X-Robots-Tag"), "noindex, nofollow")
            self.assertEqual(response.getheader("X-Content-Type-Options"), "nosniff")
            self.assertIsNotNone(response.getheader("Content-Security-Policy-Report-Only"))
        finally:
            connection.close()

    def test_federation_is_refused_before_the_gate(self):
        status, _ = self._visit("error", path="/.well-known/webfinger")
        self.assertEqual(status, 404)

    def test_the_members_import_and_active_uploads_are_refused_after_the_gate(self):
        status, _ = self._visit("slot3", method="POST", path="/ghost/api/admin/members/upload/")
        self.assertEqual(status, 403)
        status, _ = self._visit("slot3", path="/content/files/2026/11/x.js")
        self.assertEqual(status, 403)
        status, _ = self._visit("denied", method="POST", path="/ghost/api/admin/members/upload/")
        self.assertEqual(status, 401)
        self.assertEqual(self.stand.hits, [])


class FrontDoorEmptyCaddyTests(_LiveFrontDoor, unittest.TestCase):
    """The front door with no slot listed, on real Caddy: it refuses every trial
    request, and the gate is not asked about one. A sabotage that lists all seven
    slots answers the valid-cookie request from slot 3 and turns this red."""

    SLOTS: tuple[str, ...] = ()

    def test_a_valid_cookie_is_refused_and_the_gate_is_not_asked(self):
        status, _ = self._visit("slot3", (("Cookie", "passphrase=valid"),))
        self.assertEqual(status, 403)
        self.assertEqual(self.stand.gate_paths, [])
        self.assertEqual(self.stand.hits, [])

    def test_a_forged_slot_header_is_refused_with_a_valid_cookie(self):
        status, _ = self._visit("slot3", ((SLOT_HEADER, "1"), ("Cookie", "passphrase=valid")))
        self.assertEqual(status, 403)
        self.assertEqual(self.stand.hits, [])

    def test_a_forged_slot_header_with_no_cookie_is_refused(self):
        status, _ = self._visit("none", ((SLOT_HEADER, "1"),))
        self.assertEqual(status, 403)
        self.assertEqual(self.stand.hits, [])

    def test_the_start_page_and_the_federation_refusal_still_answer(self):
        status, _ = self._visit("error", path="/start")
        self.assertEqual(status, 302)
        status, _ = self._visit("error", path="/.well-known/webfinger")
        self.assertEqual(status, 404)


class JudgedWordTests(unittest.TestCase):
    """The rendered text, read as the server's judge reads raw text. A comment
    holds no word the judge looks for: its refusal names the whole file, and a
    comment is the one place a row's name is written."""

    # The judge's word rules (judge_caddy_config.py, judge_text). Kept out of the
    # comments because the judge reads the raw text, comments included.
    COMMENT_WORDS = (
        r"\{\$",
        r"\{env\.",
        r"\{file\.",
        r"ph\s*\(",
        r"(?<![\w.-])(?:expression|file_server|templates|root)(?![\w.-])",
    )
    IMPORT_LINE = re.compile(r"import[ \t]+([A-Za-z0-9_-]+)[ \t]*(?:\r?\n|\Z)")

    def rendered(self):
        # Each text is a whole file: an import names a snippet the file defines, and the
        # judge reads the file, never a single block.
        return {
            "occupied slot": caddyfile(),
            "free slot": rds.render_caddyfile(BASE, [], tls=LOCAL_TLS, trial_form_url=TRIAL_FORM),
            "whole file": two_slots(),
        }

    def test_import_appears_only_as_a_defined_snippet_import(self):
        for label, text in self.rendered().items():
            with self.subTest(text=label):
                for found in re.finditer(r"\bimport\b", text):
                    line = self.IMPORT_LINE.match(text, found.start())
                    self.assertIsNotNone(line, "a bare import word, not an import line")
                    defined = rf"^[ \t]*\({re.escape(line.group(1))}\)[ \t]*\{{"
                    self.assertIsNotNone(re.search(defined, text, re.MULTILINE))

    def test_no_judged_word_is_in_a_comment(self):
        for label, text in self.rendered().items():
            with self.subTest(text=label):
                comments = [line for line in text.splitlines() if line.lstrip().startswith("#")]
                for word in self.COMMENT_WORDS:
                    for line in comments:
                        self.assertIsNone(re.search(word, line), f"{word!r} in {line!r}")


if __name__ == "__main__":
    unittest.main()

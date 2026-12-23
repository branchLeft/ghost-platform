#!/usr/bin/env python3
"""Unit tests for render_demo_site.

Each gate has a test that names it, so a sabotage of one directive turns
exactly that test red (see render_demo_site.md, "Sabotage").
"""

from __future__ import annotations

import contextlib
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
    return "\n".join(rds.render_slot_handle("0", edge, BASE)) + "\n"


def caddyfile(
    sites: list[tuple[str, dict[str, Any]]] | None = None,
    tls: str | None = LOCAL_TLS,
    dns_directive: str | None = None,
) -> str:
    chosen = [("0", EDGE)] if sites is None else sites
    return rds.render_caddyfile(BASE, chosen, tls=tls, dns_directive=dns_directive)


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
        self.assertIn("respond ", landing)
        matcher = before_catch_all.split("@landing {", 1)[1].split("}", 1)[0]
        self.assertEqual(
            [line.strip() for line in matcher.strip().splitlines()],
            ["method GET HEAD", f"path {rds.LANDING_PATH}"],
        )
        self.assertEqual(rds.LANDING_PATH, "/start")

    def test_the_start_page_is_quoted_safely_in_the_caddyfile(self):
        for character in ('"', "\\", "{", "}"):
            with self.subTest(character=character):
                self.assertNotIn(character, rds.LANDING_HTML)
        self.assertIn(f"href='{rds.FRONT_DOOR_PATH}'", rds.LANDING_HTML)

    def test_only_the_gates_own_paths_skip_forward_auth(self):
        own = block().split("handle @gateOwn {", 1)[1].split("}", 1)[0]
        self.assertNotIn("forward_auth", own)
        self.assertNotIn("slot0-upstream", own)
        self.assertIn(f"reverse_proxy {rds.GATE_UPSTREAM}", own)

    def test_exactly_the_login_arrival_and_font_paths_are_the_gates_own(self):
        matchers = [line.strip() for line in block().splitlines() if line.strip().startswith("@gateOwn ")]
        self.assertEqual(matchers, ["@gateOwn path /__gate/login /__gate/enter /__gate/jost.woff2"])
        self.assertEqual(rds.GATE_OWN_PATHS, ("/__gate/login", "/__gate/enter", "/__gate/jost.woff2"))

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
                self.assertNotIn("https://", text)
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
        self.assertIn(f"*.{BASE} {{\n\ttls {{\n\t\t{DNS_DIRECTIVE}\n\t}}\n\t@slot0 host", text)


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
    A("posts-csv-import", ("POST",), "/posts/upload"),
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

    def test_the_print_flag_prints_the_guard_alone(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = rds.main(["--print-upload-guard"])
        self.assertEqual(code, 0)
        self.assertEqual(out.getvalue(), "\n".join(rds.render_upload_guard()) + "\n")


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
                "--base", BASE, "--site", f"0={edge_json}", "--tls", LOCAL_TLS,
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
                        base, [("0", edge_for(f"k7m-vale-bright.{base}"))], tls=LOCAL_TLS)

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
            rds.render_caddyfile(BASE, [("0", EDGE)])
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
                self.assertIn(f"\ttls {{\n\t\t{directive}\n\t}}\n", caddyfile(tls=None, dns_directive=directive))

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
            "--base", BASE, "--site", f"0={self.first}", "--site", f"1={self.second}",
            "--dns-directive", DNS_DIRECTIVE, "--out", str(self.out),
        ])
        self.assertEqual(code, 0)
        expected = caddyfile([("0", EDGE), ("1", SECOND_EDGE)], tls=None, dns_directive=DNS_DIRECTIVE)
        self.assertEqual(self.out.read_text(encoding="utf-8"), expected)

    def test_main_without_a_tls_source_writes_nothing(self):
        with self.assertRaises(rds.InvalidTlsSource):
            rds.main(["--base", BASE, "--site", f"0={self.first}", "--out", str(self.out)])
        self.assertFalse(self.out.exists())

    def test_main_refuses_a_site_without_a_slot_and_a_file(self):
        for site in ("0", "=file.json", "0="):
            with self.subTest(site=site):
                with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as raised:
                    rds.main(["--base", BASE, "--site", site, "--tls", LOCAL_TLS])
                self.assertEqual(raised.exception.code, 2)

    def test_main_requires_a_base_and_a_site(self):
        for argv in (["--site", f"0={self.first}", "--tls", LOCAL_TLS], ["--base", BASE, "--tls", LOCAL_TLS]):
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
                                lines.index("@gateOwn path /__gate/login /__gate/enter /__gate/jost.woff2"))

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
        body = rds.render_slot_body("0", EDGE)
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
    own = [node.get("max_size", 0)] if node.get("handler") == "request_body" else []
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
        config = copy.deepcopy(caddy_adapt(caddyfile()))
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
        cls._serving = contextlib.ExitStack()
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

    def test_kept_open_and_ordinary_admin_work_reaches_ghost(self):
        for method, path in self.PASSED_ON:
            with self.subTest(method=method, path=path):
                status, body = self._send(method, path)
                self.assertEqual(status, 200)
                self.assertEqual(body, self.REACHED)


if __name__ == "__main__":
    unittest.main()

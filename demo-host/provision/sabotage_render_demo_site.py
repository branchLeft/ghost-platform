#!/usr/bin/env python3
"""Sabotage proof for render_demo_site: break each gate in a scratch copy and
require the suite to go red, then require the untouched copy green.

Usage: sabotage_render_demo_site.py

Prints one line per gate: `RED` when the sabotaged copy fails the suite (the
gate is proven), `NOT RED` and exit 1 when it still passes (the gate is not).
"""

from __future__ import annotations

import pathlib
import re
import shutil
import subprocess
import sys
import tempfile

from sabotage_parallel import run_in_parallel, suite_passed

HERE = pathlib.Path(__file__).parent
GOLDEN = HERE.parents[1] / "render-core" / "test" / "golden" / "demo.edge.json"
TEST_MODULE = "test_render_demo_site"

# (name, old text, new text) -- each edits render_demo_site.py only.
SABOTAGES = [
    ("exempt /ghost/* from forward_auth",
     '        "\\t# refusal, then the slot.",\n        "\\thandle {",\n',
     '        "\\t# refusal, then the slot.",\n        "\\thandle /ghost/* {",\n        "\\t\\treverse_proxy 127.0.0.1:1",\n        "\\t}",\n        "\\thandle {",\n'),
    ("drop forward_auth from the catch-all",
     '        f"\\t\\t\\tforward_auth {GATE_UPSTREAM} {{",\n        f"\\t\\t\\t\\turi {GATE_VERIFY_URI}",\n        "\\t\\t\\t}",\n',
     ""),
    ("wildcard site: drop the final abort catch-all",
     '        "\\thandle {",\n        "\\t\\tabort",\n        "\\t}",\n',
     ""),
    ("wildcard site: widen a slot's matcher so it answers any name",
     'f"\\t@slot{slot} host {host}",',
     'f"\\t@slot{slot} host *",'),
    ("wildcard site: render a slot outside its host matcher",
     'f"\\thandle @slot{slot} {{",',
     '"\\thandle {",'),
    ("wildcard site: replace the wildcard address with per-host addresses",
     'f"*.{base} {{",\n        *tls_lines,\n        *_render_slot_handles(base, sites, trial_form_url),\n',
     '", ".join(f"https://{edge[\'displayHostname\']}" for _slot, edge in sites) + " {",\n        *tls_lines,\n        *_render_slot_handles(base, sites, trial_form_url),\n'),
    ("wildcard site: drop the tls block's DNS directive",
     '        f"\\t\\t{_checked_dns_directive(dns_directive)}",\n',
     ''),
    ("wildcard site: ask for validation without waiting for the name servers",
     '        f"\\t\\tpropagation_delay {DNS_PROPAGATION_DELAY}",\n',
     ''),
    ("wildcard site: accept a host two labels below the base",
     '_require(parent == base,',
     '_require(parent.endswith(base),'),
    ("wildcard site: accept a host used by two slots",
     '_require(host not in seen_hosts,',
     '_require(True,'),
    ("wildcard site: accept a slot used twice",
     '_require(slot not in seen_slots,',
     '_require(True,'),
    ("wildcard site: accept a base that is not a plain domain",
     '_require(BASE_PATTERN.match(base) is not None,',
     '_require(True,'),
    ("admitted hostname accepted",
     '_require(edge.get("admittedHostname") is None,',
     '_require(True,'),
    ("tls source: both given is accepted",
     '    if tls is not None:\n        raise InvalidTlsSource("two',
     '    if False:\n        raise InvalidTlsSource("two'),
    ("tls source: neither given falls back to a local CA",
     '        if tls is None:\n            raise InvalidTlsSource(\n',
     '        if tls is None:\n            tls = "tls internal"\n        if tls is False:\n            raise InvalidTlsSource(\n'),
    ("tls option: a newline or brace is accepted",
     'TLS_PATTERN = re.compile(r"\\Atls [A-Za-z0-9 ./_:-]+\\Z")',
     'TLS_PATTERN = re.compile(r"\\Atls [A-Za-z0-9 ./_:{}\\n\\t-]+\\Z")'),
    ("dns directive: pattern has no end anchor (a second directive follows)",
     '\\}\\Z"\n)',
     '\\}"\n)'),
    ("dns directive: a .. path segment accepted",
     'if path is not None and {".", ".."} & set(path.split("/")):',
     'if False:'),
    ("dns directive: refusal message echoes the directive",
     '            "the DNS directive is not one provider',
     '            directive + "the DNS directive is not one provider'),
    ("members upload: only the narrow literal path is refused (the reviewed bypass)",
     'MEMBERS_UPLOAD_PATH_GLOBS = (\n    "/ghost/api/admin/members/upload",\n    "/ghost/api/admin/members/upload/",\n    "/ghost/api/*/admin/members/upload",\n    "/ghost/api/*/admin/members/upload/",\n)\n',
     'MEMBERS_UPLOAD_PATH_GLOBS = ("/ghost/api/admin/members/upload/",)\n'),
    ("members upload: version prefix not covered by the pattern",
     "(?:(?:v[0-9]+|canary)/)?admin/members/upload",
     "admin/members/upload"),
    ("admin refusals: version prefix not covered by the pattern",
     '(?:(?:v[0-9]+|canary)/)?admin" + body',
     'admin" + body'),
    ("members upload: pattern needs the trailing slash",
     "upload/?$",
     "upload/$"),
    ("members upload: pattern case-sensitive",
     'MEMBERS_UPLOAD_PATH_REGEXP = r"(?i)^/ghost',
     'MEMBERS_UPLOAD_PATH_REGEXP = r"^/ghost'),
    ("admin refusals: pattern case-sensitive",
     'return r"(?i)^/ghost',
     'return r"^/ghost'),
    ("members upload POST not refused (path matcher)",
     '        "\\t\\t\\trespond @membersImportByPath 403",\n',
     ""),
    ("members upload POST not refused (pattern matcher)",
     '        "\\t\\t\\trespond @membersImportByPattern 403",\n',
     ""),
    ("members upload refusal also hits GET",
     '        "\\t\\t\\t@membersImportByPath {",\n        "\\t\\t\\t\\tmethod POST",',
     '        "\\t\\t\\t@membersImportByPath {",\n        "\\t\\t\\t\\tmethod GET POST",'),
    ("theme install: POST not refused (matcher)",
     '        "\\t\\t\\trespond @themeInstall 403",\n',
     ""),
    ("theme install: matcher widened to GET",
     '        "\\t\\t\\t@themeInstall {",\n        "\\t\\t\\t\\tmethod POST",',
     '        "\\t\\t\\t@themeInstall {",\n        "\\t\\t\\t\\tmethod GET POST",'),
    ("admin refusals: dropped from the slot's routing",
     '        *render_admin_refusals(),\n',
     ""),
    ("admin refusals: one row's DELETE dropped (the integration row)",
     'AdminRefusal("integration", ("POST", "PUT", "DELETE"), "/integrations/*"),',
     'AdminRefusal("integration", ("POST", "PUT"), "/integrations/*"),'),
    ("admin refusals: HEAD let through where a row lists GET",
     'extra = ("HEAD",) if "GET" in refusal.methods else ()',
     'extra: tuple[str, ...] = ()'),
    ("admin refusals: moved after the upstream import",
     '        *render_refusals(),\n        f"\\t\\t\\timport {rde.snippet_name(slot)}",\n',
     '        f"\\t\\t\\timport {rde.snippet_name(slot)}",\n        *render_refusals(),\n'),
    ("upload guard: the path matcher's 403 dropped",
     '        "\\t\\t\\t\\trespond @activeUploadByPath 403",\n',
     ""),
    ("upload guard: the pattern matcher's 403 dropped",
     '        "\\t\\t\\trespond @activeUploadByPattern 403",\n',
     ""),
    ("upload guard: only .js refused",
     'ACTIVE_CONTENT_EXTENSIONS = (\n    "js", "mjs", "cjs",\n    "html", "htm", "shtml", "xhtml", "xht",\n    "xml", "xsl", "xslt",\n    "css",\n    "svg", "svgz",\n    "kml", "gpx",\n)\n',
     'ACTIVE_CONTENT_EXTENSIONS = ("js",)\n'),
    ("upload guard: .svg left out",
     '    "svg", "svgz",\n    "kml", "gpx",\n)\n',
     '    "svgz",\n    "kml", "gpx",\n)\n'),
    ("upload guard: .kml left out",
     '    "kml", "gpx",\n)\n',
     '    "gpx",\n)\n'),
    ("upload guard: .gpx left out",
     '    "kml", "gpx",\n)\n',
     '    "kml",\n)\n'),
    ("upload guard: the media prefix left out",
     'UPLOAD_PATH_PREFIXES = ("/content/files/", "/content/images/", "/content/media/")',
     'UPLOAD_PATH_PREFIXES = ("/content/files/", "/content/images/")'),
    ("upload guard: pattern case-sensitive",
     'r"(?i)^/+content/+',
     'r"^/+content/+'),
    ("upload guard: pattern stops at the first directory below the prefix",
     '(?:files|images|media)/.*\\.(?:',
     '(?:files|images|media)/[^/]*\\.(?:'),
    ("upload guard: refusal limited to GET",
     '        "\\t\\t\\t@uploadsByPath {",\n',
     '        "\\t\\t\\t@uploadsByPath {",\n        "\\t\\t\\t\\tmethod GET",\n'),
    ("upload guard: runs before forward_auth (an anonymous visitor reaches the refusal)",
     '        "\\t\\troute {",\n',
     '        "\\t\\troute {",\n        *render_upload_guard(),\n'),
    ("upload guard: prefix and extension in one matcher (two path lines are an OR)",
     '        "\\t\\t\\t\\t@activeUploadByPath {",\n        f"\\t\\t\\t\\t\\tpath {extensions}",\n',
     '        "\\t\\t\\t\\t@activeUploadByPath {",\n        f"\\t\\t\\t\\t\\tpath {prefixes}",\n        f"\\t\\t\\t\\t\\tpath {extensions}",\n'),
    ("drop nosniff",
     '        \'\\t\\t>X-Content-Type-Options "nosniff"\',\n',
     ""),
    ("drop nosniff from the site's error response",
     '        \'\\t\\t\\t>X-Content-Type-Options "nosniff"\',\n',
     ""),
    ("drop noindex",
     '        f\'\\t\\t>X-Robots-Tag "{NOINDEX}"\',\n',
     ""),
    ("enforcing policy rendered report-only",
     'csp_header = "Content-Security-Policy" if mode == "enforcing" else',
     'csp_header = "Content-Security-Policy-Report-Only" if mode == "enforcing" else'),
    ("accept an ungated descriptor",
     'gate.get("kind") == "passphrase"',
     'gate.get("kind") in ("passphrase", "none")'),
    ("drop the per-colour upstream import",
     '        f"\\t\\t\\timport {rde.snippet_name(slot)}",\n',
     ""),
    ("gate environment: trust every address",
     '        f"GATE_TRUSTED_PROXIES={rde.DEMO_EDGE_ADDR}",\n',
     '        "GATE_TRUSTED_PROXIES=0.0.0.0/0",\n'),
    ("gate environment: trust the whole loopback range",
     '        f"GATE_TRUSTED_PROXIES={rde.DEMO_EDGE_ADDR}",\n',
     '        "GATE_TRUSTED_PROXIES=127.0.0.0/8",\n'),
    ("gate environment: leave the trusted list unset",
     '        f"GATE_TRUSTED_PROXIES={rde.DEMO_EDGE_ADDR}",\n',
     ""),
    ("demo host: no federation refusal (a federation path reaches the gate)",
     '        "\\thandle @federationPaths {",\n        "\\t\\trespond 404",\n        "\\t}",\n',
     ""),
    ("demo host: the federation matcher matches no federation path (the adapted route is absent)",
     """        f"\\t@federationPaths path {' '.join(FEDERATION_PATHS)}",\n""",
     """        "\\t@federationPaths path /never-a-federation-path",\n"""),
    ("front door: an empty slot list falls back to all seven slots",
     "    slot_list = validate_front_door_slots(slots)\n",
     "    slot_list = validate_front_door_slots(slots) or list(SLOT_NAMES)\n"),
    ("front door: the visitor's own slot header is not removed (hyphen form)",
     '        f"\\t\\t\\t\\trequest_header -{FRONT_DOOR_SLOT_HEADER}",\n',
     ""),
    ("front door: the visitor's own slot header is not removed (underscore form)",
     '        "\\t\\t\\t\\trequest_header -X_Demo_Slot",\n',
     ""),
    ("gate environment: listen on every interface",
     '        f"LISTEN_HOST={rde.DEMO_EDGE_ADDR}",\n',
     '        "LISTEN_HOST=0.0.0.0",\n'),
    ("demo upload limit: a limit of zero is kept",
     "    _require(body_limit_bytes(max_size) > 0,",
     "    _require(True,"),
    ("demo upload limit: a demo's site takes the descriptor's limit, not the 10 MiB cap",
     "    if body_limit_bytes(max_size) > body_limit_bytes(DEMO_BODY_LIMIT):\n        max_size = DEMO_BODY_LIMIT\n",
     ""),
    ("no address, no render: the wildcard renders with no trial form address",
     "    validate_trial_form_url(trial_form_url)\n    tls_lines = render_tls_lines(tls, dns_directive)\n    lines = [",
     "    tls_lines = render_tls_lines(tls, dns_directive)\n    lines = ["),
    ("start page: answers 200 instead of 302 to the trial form",
     '        f"\\t\\tredir {trial_form_url} 302",\n',
     '        "\\t\\trespond 200",\n'),
    ("data pictures: the write refusal is dropped from the slot's routing",
     "        *render_data_picture_refusal(),\n",
     ""),
    ("data pictures: only the plain spelling is matched",
     '    named = f"|&{name};" if name else ""\n',
     '    named = f"|&{name};" if name else ""\n    return character\n'),
    ("data pictures: an escaped letter passes",
     '        "\\t\\t\\t\\trespond @escapedText 422",\n',
     ""),
    ("data pictures: a compressed body passes",
     '        "\\t\\t\\t\\trespond @compressedBody 415",\n',
     ""),
    ("data pictures: another character set passes",
     '        "\\t\\t\\t\\trespond @otherCharset 415",\n',
     ""),
    ("data pictures: a second Content-Type borrows the upload form's pass",
     'MULTIPART_REGEXP = r"(?i)^\\s*multipart',
     'MULTIPART_REGEXP = r"(?i)multipart'),
    ("data pictures: an upload form followed by a second Content-Type passes",
     's*;[^,]*$"\n',
     's*;"\n'),
    ("data pictures: the matched body is not put back, so no write reaches the slot",
     '        "\\t\\t\\t\\t\\tset {http.request.body}",\n',
     '        "\\t\\t\\t\\t\\tmax_size 2MiB",\n'),
    ("data pictures: written text takes the upload limit",
     'WRITTEN_BODY_LIMIT = "2MiB"',
     'WRITTEN_BODY_LIMIT = "10MiB"'),
    ("data pictures: public pages lose the picture policy",
     """        f'\\t\\t+Content-Security-Policy "{PUBLIC_PICTURE_POLICY}"',\n""",
     """        '\\t\\t+X-Unused "1"',\n"""),
    ("data pictures: the policy lets the browser draw one",
     "PUBLIC_PICTURE_POLICY = \"img-src 'self' https:\"",
     "PUBLIC_PICTURE_POLICY = \"img-src 'self' data: https:\""),
]


# The two classes that start Docker containers (a real Caddy). Every other class
# is pure Python and runs in well under a second.
DOCKER_CLASSES = ("FederationCaddyTests", "AdminRefusalCaddyTests")


def test_classes(provision: pathlib.Path) -> tuple[str, ...]:
    text = (provision / f"{TEST_MODULE}.py").read_text(encoding="utf-8")
    return tuple(re.findall(r"^class (\w+)\(unittest\.TestCase\):", text, flags=re.MULTILINE))


def run_suite(directory: pathlib.Path, classes: tuple[str, ...] | None = None) -> bool:
    """The whole suite, or only the named test classes of it."""
    targets = [TEST_MODULE] if classes is None else [f"{TEST_MODULE}.{name}" for name in classes]
    result = subprocess.run(
        [sys.executable, "-m", "unittest", *targets],
        cwd=directory, capture_output=True, text=True,
    )
    return suite_passed(result.returncode, TEST_MODULE)


def make_scratch(root: pathlib.Path, old: str | None, new: str) -> tuple[pathlib.Path, int]:
    """A scratch copy of this directory with the one edit applied. The int is how
    many times `old` occurs; the edit is applied only when it occurs exactly once.
    With `old` None the copy is left unedited (the control) and the int is 1."""
    scratch = root / "demo-host" / "provision"
    shutil.copytree(HERE, scratch, ignore=shutil.ignore_patterns("__pycache__"))
    golden = root / "render-core" / "test" / "golden"
    golden.mkdir(parents=True)
    shutil.copy(GOLDEN, golden / "demo.edge.json")
    if old is None:
        return scratch, 1
    target = scratch / "render_demo_site.py"
    source = target.read_text(encoding="utf-8")
    count = source.count(old)
    if count == 1:
        target.write_text(source.replace(old, new), encoding="utf-8")
    return scratch, count


def proof_setup_error(provision: pathlib.Path) -> str | None:
    """Why the quick phase cannot be trusted, or None when it can."""
    classes = test_classes(provision)
    missing = [name for name in DOCKER_CLASSES if name not in classes]
    if missing:
        return f"DOCKER_CLASSES not in the test file: {', '.join(missing)}"
    if not [name for name in classes if name not in DOCKER_CLASSES]:
        return "the test file has no Docker-free test class"
    return None


def quick_verdict(case: tuple[str, str, str]) -> tuple[str, bool] | None:
    """Red on the Docker-free classes is red for the whole suite, so the case is
    proven without a container. None means those classes stay green: the whole
    suite must run for this case."""
    name, old, new = case
    with tempfile.TemporaryDirectory() as tmp:
        scratch, count = make_scratch(pathlib.Path(tmp), old, new)
        if count != 1:
            return f"BROKEN SABOTAGE (pattern found {count} times): {name}", False
        docker_free = tuple(c for c in test_classes(HERE) if c not in DOCKER_CLASSES)
        if run_suite(scratch, docker_free):
            return None
    return f"RED: {name}", True


def full_verdict(case: tuple[str, str, str]) -> tuple[str, bool]:
    """The whole suite on one scratch copy, run alone (it may start containers)."""
    name, old, new = case
    with tempfile.TemporaryDirectory() as tmp:
        scratch, count = make_scratch(pathlib.Path(tmp), old, new)
        if count != 1:
            return f"BROKEN SABOTAGE (pattern found {count} times): {name}", False
        red = not run_suite(scratch)
    return f"{'RED' if red else 'NOT RED'}: {name}", red


def main() -> int:
    problem = proof_setup_error(HERE)
    if problem is not None:
        print(f"CONTROL: {problem}")
        return 1
    docker_free = tuple(name for name in test_classes(HERE) if name not in DOCKER_CLASSES)
    with tempfile.TemporaryDirectory() as tmp:
        scratch, _ = make_scratch(pathlib.Path(tmp), None, "")
        if not run_suite(scratch, docker_free):
            print("CONTROL: the untouched scratch copy is not green on the Docker-free classes")
            return 1
    failures = 0
    quick = list(run_in_parallel(SABOTAGES, quick_verdict))
    for case, verdict in quick:
        if verdict is None:
            verdict = full_verdict(case)
        line, proven = verdict
        print(line)
        failures += 0 if proven else 1
    green = run_suite(HERE)
    print(f"{'GREEN' if green else 'NOT GREEN'}: unsabotaged suite")
    return 0 if failures == 0 and green else 1


if __name__ == "__main__":
    raise SystemExit(main())

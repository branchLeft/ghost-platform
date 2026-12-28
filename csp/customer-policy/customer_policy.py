"""The one content policy every customer site is served.

`customer-policy.json` holds the policy header value and the list of fixed
inline scripts it hashes. This tool checks that the value is exactly what the
list gives, and that the image ships no inline script the list does not
allow. Usage: see customer-policy.md.

Stdlib only, so it runs under `python3 -I` in CI with nothing installed.
Exit codes: 0 pass, 1 a check failed, 2 the input could not be used.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import io
import json
import re
import subprocess
import sys
import tarfile
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Final

HERE: Final = Path(__file__).resolve().parent
DEFAULT_POLICY: Final = HERE / "customer-policy.json"
DEFAULT_MANIFEST: Final = HERE.parents[1] / "themes" / "manifest.json"

HASH_PATTERN: Final = re.compile(r"^sha256-[A-Za-z0-9+/]{43}=$")
# A header value that a browser or proxy would split or end early.
HEADER_BREAKERS: Final = frozenset([chr(c) for c in range(0x20)] + [chr(0x7F), ",", '"'])
STRIPE_ORIGIN: Final = "https://js.stripe.com"
POLICY_TAIL: Final = "object-src 'none'; base-uri 'self'"

# An inline script with one of these types (or none) runs. Any other type is a
# data block (application/ld+json, application/json, text/template) and no
# browser runs it, so it is not hashed.
SCRIPT_PATTERN: Final = re.compile(
    r"<script\b([^>]*)>([\s\S]*?)</script(?=[\t\n\f\r />])[^>]*>", re.IGNORECASE
)
SRC_ATTRIBUTE: Final = re.compile(r"\bsrc\s*=", re.IGNORECASE)
TYPE_ATTRIBUTE: Final = re.compile(r"""(?<![\w-])type\s*=\s*["']?([^"'\s>]*)""", re.IGNORECASE)
RUNNABLE_TYPES: Final = frozenset(
    [
        "",
        "module",
        "text/javascript",
        "application/javascript",
        "application/x-javascript",
        "text/ecmascript",
        "application/ecmascript",
        "text/jscript",
    ]
)
HANDLEBARS: Final = "{{"

# Where the theme directories and Ghost's own frontend templates sit in the image.
IMAGE_THEMES_DIR: Final = "content.orig/themes"
IMAGE_GHOST_FRONTEND: Final = "current/core/frontend"
GHOST_THEME_NAME: Final = "ghost"
SCAN_COMMAND: Final = (
    "cd /var/lib/ghost && tar -h -cf - "
    f"$(find -L {IMAGE_THEMES_DIR} {IMAGE_GHOST_FRONTEND} -name '*.hbs')"
)


class PolicyError(Exception):
    """The policy file is well formed but says something wrong: exit 1."""


class UnusableInput(Exception):
    """An input could not be read or is empty or incomplete: exit 2."""


@dataclass(frozen=True)
class ScriptEntry:
    sha256: str
    source: str
    note: str


@dataclass(frozen=True)
class DynamicEntry:
    theme: str
    file: str
    note: str


@dataclass(frozen=True)
class CustomerPolicy:
    policy: str
    scripts: tuple[ScriptEntry, ...]
    dynamic: tuple[DynamicEntry, ...]


@dataclass(frozen=True)
class Finding:
    theme: str
    file: str
    digest: str
    reason: str

    def describe(self) -> str:
        return f"FAIL theme={self.theme} file={self.file} hash={self.digest}: {self.reason}"


def script_hash(body: str) -> str:
    """The CSP hash-source for one inline script's exact bytes."""
    digest = hashlib.sha256(body.encode("utf-8")).digest()
    return "sha256-" + base64.b64encode(digest).decode("ascii")


def expected_policy(hashes: Iterable[str]) -> str:
    """The header value the script hashes give: hashes quoted and sorted."""
    quoted = [f"'{h}'" for h in sorted(set(hashes))]
    tokens = ["script-src", "'self'", *quoted, STRIPE_ORIGIN]
    return " ".join(tokens) + "; " + POLICY_TAIL


def check_header_safe(value: str) -> None:
    if any(ch in HEADER_BREAKERS for ch in value):
        raise PolicyError("the policy contains a character that could end the header early")


def parse_policy(raw: object) -> CustomerPolicy:
    """Validates the parsed JSON document. Raises PolicyError on any malformed field."""
    if not isinstance(raw, dict):
        raise PolicyError("customer-policy.json must be a JSON object")
    policy = raw.get("policy")
    if not isinstance(policy, str):
        raise PolicyError("`policy` must be a string")
    check_header_safe(policy)
    scripts_raw = raw.get("scripts")
    if not isinstance(scripts_raw, list):
        raise PolicyError("`scripts` must be a list")
    scripts: list[ScriptEntry] = []
    seen: set[str] = set()
    for entry in scripts_raw:
        if not isinstance(entry, dict):
            raise PolicyError("each `scripts` entry must be an object")
        digest = entry.get("sha256")
        source = entry.get("from")
        note = entry.get("note")
        if not isinstance(digest, str) or HASH_PATTERN.fullmatch(digest) is None:
            raise PolicyError(f"refused hash {digest!r}: it must be sha256- followed by 43 base64 characters and =")
        if not isinstance(source, str) or not isinstance(note, str):
            raise PolicyError(f"the entry for {digest} needs string `from` and `note` fields")
        if digest in seen:
            raise PolicyError(f"the hash {digest} is listed twice")
        seen.add(digest)
        scripts.append(ScriptEntry(sha256=digest, source=source, note=note))
    dynamic_raw = raw.get("dynamic", [])
    if not isinstance(dynamic_raw, list):
        raise PolicyError("`dynamic` must be a list")
    dynamic: list[DynamicEntry] = []
    for entry in dynamic_raw:
        if not isinstance(entry, dict):
            raise PolicyError("each `dynamic` entry must be an object")
        theme, file, note = entry.get("theme"), entry.get("file"), entry.get("note")
        if not all(isinstance(v, str) for v in (theme, file, note)):
            raise PolicyError("each `dynamic` entry needs string `theme`, `file` and `note`")
        dynamic.append(DynamicEntry(theme=str(theme), file=str(file), note=str(note)))
    return CustomerPolicy(policy=policy, scripts=tuple(scripts), dynamic=tuple(dynamic))


def load_policy(path: Path) -> CustomerPolicy:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise UnusableInput(f"cannot read {path}: {exc}") from exc
    return parse_policy(raw)


def render_check(policy: CustomerPolicy) -> None:
    """Raises PolicyError unless `policy` is exactly what its script list gives."""
    want = expected_policy(s.sha256 for s in policy.scripts)
    if policy.policy != want:
        raise PolicyError(f"the policy is out of step with scripts: it should read\n  {want}")


def inline_scripts(html: str) -> list[str]:
    """The raw text of every inline script that a browser runs, in page order."""
    bodies: list[str] = []
    for match in SCRIPT_PATTERN.finditer(html):
        attrs, body = match.group(1), match.group(2)
        if SRC_ATTRIBUTE.search(attrs):
            continue
        type_match = TYPE_ATTRIBUTE.search(attrs)
        if type_match is not None and type_match.group(1).lower() not in RUNNABLE_TYPES:
            continue
        bodies.append(body)
    return bodies


def audit(templates: Mapping[str, Mapping[str, str]], policy: CustomerPolicy) -> list[Finding]:
    """Every inline script the shipped templates hold that the policy does not allow."""
    listed = {s.sha256 for s in policy.scripts}
    dynamic = {(d.theme, d.file) for d in policy.dynamic}
    findings: list[Finding] = []
    for theme in sorted(templates):
        for file in sorted(templates[theme]):
            for body in inline_scripts(templates[theme][file]):
                digest = script_hash(body)
                if HANDLEBARS in body:
                    if (theme, file) not in dynamic:
                        findings.append(
                            Finding(theme, file, digest, "a handlebars expression in an inline script, and it is not in `dynamic`")
                        )
                    continue
                if digest not in listed:
                    findings.append(Finding(theme, file, digest, "a fixed inline script whose hash is not in customer-policy.json"))
    return findings


def require_themes(templates: Mapping[str, Mapping[str, str]], shipped: frozenset[str]) -> None:
    """Unusable input: no theme at all, or a theme the manifest pins that the image lacks."""
    themes = [t for t in templates if t != GHOST_THEME_NAME]
    if not themes:
        raise UnusableInput("no themes found in the image")
    if GHOST_THEME_NAME not in templates:
        raise UnusableInput("no Ghost frontend templates found in the image")
    missing = sorted(shipped - set(themes))
    if missing:
        raise UnusableInput(f"themes pinned in themes/manifest.json are missing from the image: {', '.join(missing)}")


def shipped_themes(manifest: Path) -> frozenset[str]:
    try:
        raw = json.loads(manifest.read_text(encoding="utf-8"))
        names = [t["name"] for t in raw["themes"]]
    except (OSError, UnicodeDecodeError, json.JSONDecodeError, KeyError, TypeError) as exc:
        raise UnusableInput(f"cannot read the theme pins from {manifest}: {exc}") from exc
    return frozenset(str(n) for n in names)


def templates_from_archive(data: bytes) -> dict[str, dict[str, str]]:
    """Groups the archive's .hbs files by theme. Ghost's own frontend is the 'ghost' group."""
    result: dict[str, dict[str, str]] = {}
    try:
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as tar:
            for member in tar.getmembers():
                if not member.isfile() or not member.name.endswith(".hbs"):
                    continue
                name = member.name
                if name.startswith(IMAGE_THEMES_DIR + "/"):
                    theme, _, rel = name[len(IMAGE_THEMES_DIR) + 1 :].partition("/")
                    if not theme or not rel:
                        continue
                elif name.startswith(IMAGE_GHOST_FRONTEND + "/"):
                    theme, rel = GHOST_THEME_NAME, name[len(IMAGE_GHOST_FRONTEND) + 1 :]
                else:
                    continue
                handle = tar.extractfile(member)
                if handle is None:
                    continue
                text = handle.read().decode("utf-8")
                result.setdefault(theme, {})[rel] = text
    except (tarfile.TarError, UnicodeDecodeError) as exc:
        raise UnusableInput(f"the image's templates could not be read: {exc}") from exc
    return result


def read_image(image: str) -> bytes:
    """The image's theme and Ghost frontend templates, as a tar stream, from one container run."""
    try:
        proc = subprocess.run(
            ["docker", "run", "--rm", "--entrypoint", "/bin/sh", image, "-c", SCAN_COMMAND],
            capture_output=True,
            check=False,
        )
    except OSError as exc:
        raise UnusableInput(f"cannot run docker: {exc}") from exc
    if proc.returncode != 0:
        stderr = proc.stderr.decode("utf-8", errors="replace").strip()
        raise UnusableInput(f"docker run of {image} failed with exit {proc.returncode}: {stderr}")
    return proc.stdout


def run_check(image: str, policy_path: Path, manifest_path: Path) -> int:
    policy = load_policy(policy_path)
    render_check(policy)
    shipped = shipped_themes(manifest_path)
    templates = templates_from_archive(read_image(image))
    require_themes(templates, shipped)
    findings = audit(templates, policy)
    for finding in findings:
        print(finding.describe(), file=sys.stderr)
    if findings:
        print(f"customer policy check failed: {len(findings)} finding(s) in {image}", file=sys.stderr)
        return 1
    files = sum(len(files) for files in templates.values())
    print(f"customer policy check passed: {len(templates)} groups, {files} templates, {len(policy.scripts)} hashes")
    return 0


def run_render(policy_path: Path, check: bool) -> int:
    policy = load_policy(policy_path)
    if not check:
        print(policy.policy)
        return 0
    try:
        render_check(policy)
    except PolicyError as exc:
        print(f"FAIL {exc}", file=sys.stderr)
        return 1
    print("policy matches scripts")
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0] if __doc__ else None)
    sub = parser.add_subparsers(dest="command", required=True)

    check_p = sub.add_parser("check", help="check the image's inline scripts against the policy")
    check_p.add_argument("--image", required=True)
    check_p.add_argument("--policy", type=Path, default=DEFAULT_POLICY)
    check_p.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)

    render_p = sub.add_parser("render", help="print the policy, or check it with --check")
    render_p.add_argument("--check", action="store_true")
    render_p.add_argument("--policy", type=Path, default=DEFAULT_POLICY)

    args = parser.parse_args(argv)
    try:
        if args.command == "check":
            return run_check(args.image, args.policy, args.manifest)
        return run_render(args.policy, args.check)
    except PolicyError as exc:
        print(f"FAIL {exc}", file=sys.stderr)
        return 1
    except UnusableInput as exc:
        print(f"unusable input: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())

"""Proves a portal database migration does not break the portal release that is live.

The check (standards clause DB-7, "CI proves the previous release still works"):

1. Finds the previous release: the portal image that is live today. The live
   image is named by its digest (the control plane's pin). The image is pushed
   tagged with the git commit it was built from, so the previous release is the
   commit whose tag sits on that digest in the registry.
2. Reads that commit's migrations (portal/data/drizzle) from git.
3. Red only on a BREAKING migration. Additive migrations (new tables, indexes,
   functions, nullable or defaulted columns, new check and unique constraints,
   inserts) pass. Breaking ones (dropping, renaming or retyping anything, a NOT
   NULL column with no default, a NOT NULL on an existing column, a foreign key,
   an update or delete of rows, a replaced function, any statement the classifier
   does not know) fail, naming each statement. Editing or removing a migration the
   live release already ran is red too.

Why not run the previous release's database tests: its fixture refuses any schema
that differs from its own manifest, so an additive migration turns most of its
suites red. A check that cannot tell an additive migration from a breaking one
proves nothing. The verdict here is the classifier's; `test_previous_release.py`
proves it on additive and breaking examples.

Known limit: a CHECK or UNIQUE constraint added to an existing column is treated as
additive, though it can refuse rows the live release writes. Only a foreign key is
refused as breaking. Such a constraint needs a reviewer's eye until the classifier
learns more.

Only the standard library is used.
"""

from __future__ import annotations

import argparse
import io
import json
import re
import subprocess
import sys
import tarfile
import urllib.request
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

DIGEST_PATTERN = re.compile(r"\A[a-z0-9][^\s@]*@sha256:[0-9a-f]{64}\Z")
DIGEST_NAME_PATTERN = re.compile(r"\Asha256:[0-9a-f]{64}\Z")
COMMIT_TAG_PATTERN = re.compile(r"\A[0-9a-f]{40}\Z")
DRIZZLE_PATH = "portal/data/drizzle"
BREAKPOINT = "--> statement-breakpoint"
DOLLAR_TAG = re.compile(r"\$[A-Za-z_]*\$")

# Exit codes: 0 green, 1 a breaking migration (or an edited applied one), 2 the check could not run.
EXIT_GREEN = 0
EXIT_RED = 1
EXIT_ERROR = 2


class CheckError(Exception):
    """The check could not reach a verdict. Not a red: nothing was proven either way."""


def digest_of(pinned_reference: str) -> str:
    """The `sha256:...` part of a digest-qualified image reference."""
    if DIGEST_PATTERN.match(pinned_reference) is None:
        raise CheckError("the pinned image is not NAME@sha256:<64 hex> (got a reference of another shape)")
    return pinned_reference.split("@", 1)[1]


def resolve_previous_sha(pinned_digest: str, versions: Sequence[Mapping[str, Any]]) -> str:
    """The one commit the live digest was built from.

    `versions` is the registry's list of package versions as the GitHub API
    returns it: each has `name` (the digest) and `metadata.container.tags`. The
    rule: exactly one tag on the digest must be a full git commit SHA. No such
    tag, or more than one, is refused rather than guessed.
    """
    if DIGEST_NAME_PATTERN.match(pinned_digest) is None:
        raise CheckError("the pinned digest is not sha256:<64 lower-case hex>")
    matches = [v for v in versions if v.get("name") == pinned_digest]
    if len(matches) != 1:
        raise CheckError(f"the registry lists {len(matches)} versions for the pinned digest, expected 1")
    container = (matches[0].get("metadata") or {}).get("container") or {}
    tags = [tag for tag in container.get("tags") or [] if isinstance(tag, str)]
    shas = [tag for tag in tags if COMMIT_TAG_PATTERN.match(tag) is not None]
    if len(shas) != 1:
        raise CheckError(
            f"the pinned digest carries {len(shas)} commit-SHA tags, expected 1; "
            "the previous release cannot be named honestly"
        )
    return shas[0]


OWNER_VARS_URL = "https://raw.githubusercontent.com/branchLeft/shared-infra/main/ansible/owner_vars/ops1.yml"
LIVE_PIN_LINE = re.compile(r"^control_plane_app_image:[ \t]*['\"]?([^'\"\s#]+)['\"]?[ \t]*(?:#.*)?$", re.MULTILINE)


def live_pin_from_owner_vars(text: str) -> str:
    """The live image reference from the owner's vars file: exactly one `control_plane_app_image:` line."""
    found = LIVE_PIN_LINE.findall(text)
    if len(found) != 1:
        raise CheckError(f"the owner's vars name control_plane_app_image {len(found)} times, expected exactly 1")
    return str(found[0])


def fetch_live_pin(url: str) -> str:
    """Reads the live pin at run time from shared-infra main (public, unauthenticated). Fails closed."""
    try:
        with urllib.request.urlopen(url, timeout=30) as response:  # noqa: S310 - fixed https URL
            text = response.read().decode("utf-8")
    except (OSError, ValueError) as error:
        raise CheckError(f"could not read the owner's vars at {url}: {error}") from error
    return live_pin_from_owner_vars(text)


def split_statements(sql: str) -> list[str]:
    """The SQL statements of a migration file, comments removed.

    Drizzle separates statements with `--> statement-breakpoint`; hand-written files use
    `;`. Semicolons inside quotes, dollar-quoted bodies and comments do not end a statement.
    """
    text = sql.replace(BREAKPOINT, ";")
    statements: list[str] = []
    buffer: list[str] = []
    quote: str | None = None
    dollar: str | None = None
    index = 0
    while index < len(text):
        char = text[index]
        if quote is not None:
            buffer.append(char)
            if char == quote:
                quote = None
            index += 1
        elif dollar is not None:
            if text.startswith(dollar, index):
                buffer.append(dollar)
                index += len(dollar)
                dollar = None
            else:
                buffer.append(char)
                index += 1
        elif text.startswith("--", index):
            end = text.find("\n", index)
            index = len(text) if end == -1 else end
            buffer.append("\n")
        elif char in "'\"":
            quote = char
            buffer.append(char)
            index += 1
        elif char == "$" and DOLLAR_TAG.match(text, index) is not None:
            tag = DOLLAR_TAG.match(text, index)
            assert tag is not None  # narrowed by the test above
            dollar = tag.group(0)
            buffer.append(dollar)
            index += len(dollar)
        elif char == ";":
            statement = "".join(buffer).strip()
            if statement:
                statements.append(statement)
            buffer = []
            index += 1
        else:
            buffer.append(char)
            index += 1
    tail = "".join(buffer).strip()
    if tail:
        statements.append(tail)
    return statements


ALTER_TABLE_HEAD = re.compile(r'ALTER TABLE (?:IF EXISTS )?(?:ONLY )?(?:"[^"]+"|\w+)(?:\.(?:"[^"]+"|\w+))?\s+(.*)')
CLAUSE_SPLIT = re.compile(r",\s*(?=(?:ADD|DROP|ALTER|RENAME|SET|ENABLE|DISABLE|VALIDATE)\b)")
ADDITIVE_STARTS = (
    "CREATE TABLE ",
    "CREATE TYPE ",
    "CREATE SEQUENCE ",
    "CREATE SCHEMA ",
    "CREATE FUNCTION ",
    "CREATE INDEX ",
    "CREATE UNIQUE INDEX ",
    "COMMENT ON ",
    "GRANT ",
    "INSERT ",
)


def _clause_reason(clause: str) -> str | None:
    """Why one ALTER TABLE clause breaks the live release, or None if it is additive."""
    if re.search(r"\bRENAME\b", clause):
        return "renames a table, column or constraint"
    if re.match(r"ALTER COLUMN \S+ (DROP NOT NULL|SET DEFAULT)\b", clause):
        return None
    if re.search(r"\bDROP\b", clause):
        return "drops a column, constraint, default or not-null rule"
    if re.match(r"ALTER COLUMN \S+ (SET DATA )?TYPE\b", clause) or re.search(r"\bSET DATA TYPE\b", clause):
        return "changes a column's type"
    if re.search(r"\bSET NOT NULL\b", clause):
        return "makes an existing column NOT NULL"
    if re.match(r"ADD CONSTRAINT\b", clause):
        if re.search(r"\bFOREIGN KEY\b", clause):
            return "adds a foreign key the live release's writes can fail"
        return None
    if re.match(r"(ADD COLUMN |ADD )", clause):
        if re.search(r"\bNOT NULL\b", clause) and not re.search(r"\bDEFAULT\b", clause):
            return "adds a NOT NULL column with no default"
        return None
    return "is an ALTER the classifier does not know"


CREATED_FUNCTION = re.compile(r"CREATE FUNCTION (?:\"?\w+\"?\.)?\"?(\w+)\"?\(")
REVOKE_FROM_PUBLIC = re.compile(r"REVOKE .* ON FUNCTION (?:\"?\w+\"?\.)?\"?(\w+)\"?\(.*\) FROM PUBLIC")


def created_functions(statements: Sequence[str]) -> frozenset[str]:
    """Names of the functions these statements create (not replace), upper-cased."""
    names: set[str] = set()
    for statement in statements:
        match = CREATED_FUNCTION.search(" ".join(statement.split()).upper())
        if match is not None:
            names.add(match.group(1))
    return frozenset(names)


def classify(statement: str, new_functions: frozenset[str] = frozenset()) -> str | None:
    """None if the statement is additive; otherwise the reason it breaks the live release.

    `new_functions` are functions this same change creates: the live release cannot call
    them, so locking their PUBLIC execute right (REVOKE ... FROM PUBLIC) breaks nothing.
    """
    text = " ".join(statement.split()).upper()
    revoke = REVOKE_FROM_PUBLIC.match(text)
    if revoke is not None and revoke.group(1) in new_functions:
        return None
    if text.startswith(ADDITIVE_STARTS):
        return None
    if re.match(r"CREATE (UNIQUE )?INDEX\b", text) and not text.startswith("CREATE INDEX "):
        return None
    if text.startswith("ALTER TABLE "):
        match = ALTER_TABLE_HEAD.match(text)
        if match is None:
            return "is an ALTER TABLE the classifier cannot read"
        for clause in CLAUSE_SPLIT.split(match.group(1)):
            reason = _clause_reason(clause.strip())
            if reason is not None:
                return reason
        return None
    if text.startswith("DROP "):
        return "drops an object"
    if text.startswith("TRUNCATE ") or text.startswith("DELETE "):
        return "removes rows the live release may read"
    if text.startswith("UPDATE "):
        return "rewrites rows the live release may read"
    if text.startswith("CREATE OR REPLACE "):
        return "replaces an object the live release may use"
    if text.startswith("REVOKE "):
        return "revokes access the live release relies on"
    return "is a statement the classifier does not know"


def breaking_findings(tag: str, sql: str, new_functions: frozenset[str] = frozenset()) -> list[str]:
    """One line per breaking statement in a migration; empty if every statement is additive."""
    findings: list[str] = []
    for statement in split_statements(sql):
        reason = classify(statement, new_functions)
        if reason is not None:
            shown = " ".join(statement.split())[:90]
            findings.append(f"{tag}: {reason}: {shown}")
    return findings


def journal_tags(journal_text: str) -> list[str]:
    """The migration tags of a drizzle journal, in order."""
    try:
        journal = json.loads(journal_text)
    except json.JSONDecodeError as error:
        raise CheckError(f"the migrations journal is not JSON: {error}") from error
    entries = journal.get("entries") if isinstance(journal, dict) else None
    if not isinstance(entries, list):
        raise CheckError("the migrations journal has no entries list")
    tags: list[str] = []
    for entry in entries:
        tag = entry.get("tag") if isinstance(entry, dict) else None
        if not isinstance(tag, str):
            raise CheckError("a migrations journal entry has no tag")
        tags.append(tag)
    return tags


def read_release_drizzle(repo: Path, sha: str) -> dict[str, bytes]:
    """The previous release's drizzle folder as it was at `sha`: relative path -> bytes."""
    result = subprocess.run(
        ["git", "-C", str(repo), "archive", "--format=tar", sha, DRIZZLE_PATH],
        capture_output=True,
        check=False,
    )
    if result.returncode != 0:
        raise CheckError(f"git archive of {sha} failed: {result.stderr.decode(errors='replace').strip()}")
    files: dict[str, bytes] = {}
    prefix = DRIZZLE_PATH + "/"
    with tarfile.open(fileobj=io.BytesIO(result.stdout)) as archive:
        for member in archive.getmembers():
            if member.isfile() and member.name.startswith(prefix):
                extracted = archive.extractfile(member)
                if extracted is not None:
                    files[member.name[len(prefix) :]] = extracted.read()
    if "meta/_journal.json" not in files:
        raise CheckError(f"commit {sha} has no portal/data migrations journal")
    return files


def read_head_drizzle(head_drizzle: Path) -> dict[str, bytes]:
    """The pull request's drizzle folder: relative path -> bytes."""
    if not (head_drizzle / "meta" / "_journal.json").is_file():
        raise CheckError(f"the head migrations folder {head_drizzle} has no journal")
    return {
        path.relative_to(head_drizzle).as_posix(): path.read_bytes()
        for path in head_drizzle.rglob("*")
        if path.is_file()
    }


def migration_findings(previous: Mapping[str, bytes], head: Mapping[str, bytes]) -> list[str]:
    """Everything that makes the head breaking for the previous release. Empty means green."""
    findings: list[str] = []
    previous_tags = journal_tags(previous["meta/_journal.json"].decode("utf-8"))
    head_tags = journal_tags(head["meta/_journal.json"].decode("utf-8"))

    if head_tags[: len(previous_tags)] != previous_tags:
        missing = [tag for tag in previous_tags if tag not in head_tags]
        if missing:
            findings.append(f"{missing[0]}: an applied migration is removed from the head")
        else:
            findings.append("the head reorders migrations the live release already ran")
        return findings

    for tag in previous_tags:
        key = f"{tag}.sql"
        if previous.get(key) != head.get(key):
            findings.append(f"{tag}: an applied migration is edited in the head")

    new_tags = head_tags[len(previous_tags) :]
    for tag in new_tags:
        if f"{tag}.sql" not in head:
            raise CheckError(f"the head journal names {tag} but {tag}.sql is missing")
    new_sql = {tag: head[f"{tag}.sql"].decode("utf-8") for tag in new_tags}
    new_functions = created_functions(
        [statement for sql in new_sql.values() for statement in split_statements(sql)]
    )
    for tag, sql in new_sql.items():
        findings.extend(breaking_findings(tag, sql, new_functions))
    return findings


def load_versions(path: Path | None, owner: str, package: str) -> list[dict[str, Any]]:
    """The registry's versions, from a file the caller saved or from the GitHub API."""
    if path is not None:
        loaded = json.loads(path.read_text(encoding="utf-8"))
    else:
        result = subprocess.run(
            [
                "gh",
                "api",
                "--paginate",
                f"/orgs/{owner}/packages/container/{package}/versions?per_page=100",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode != 0:
            raise CheckError(f"the registry read failed: {result.stderr.strip()}")
        loaded = json.loads(result.stdout)
    if not isinstance(loaded, list):
        raise CheckError("the registry's version list is not a JSON array")
    return loaded


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument(
        "--owner-vars-url",
        default=OWNER_VARS_URL,
        help="where the live pin is read from at run time (shared-infra ops1 owner vars)",
    )
    parser.add_argument("--owner-vars-file", type=Path, default=None, help="a saved copy of the owner vars (tests)")
    parser.add_argument("--repo", type=Path, default=Path("."), help="a checkout of ghost-platform")
    parser.add_argument("--head-drizzle", type=Path, required=True, help="the pull request's migrations folder")
    parser.add_argument("--versions-file", type=Path, default=None, help="saved registry versions (JSON); else gh api")
    parser.add_argument("--owner", default="branchLeft")
    parser.add_argument("--package", default="portal-apps")
    args = parser.parse_args(argv)

    try:
        if args.owner_vars_file is not None:
            pinned_image = live_pin_from_owner_vars(args.owner_vars_file.read_text(encoding="utf-8"))
        else:
            pinned_image = fetch_live_pin(args.owner_vars_url)
        pinned_digest = digest_of(pinned_image)
        versions = load_versions(args.versions_file, args.owner, args.package)
        sha = resolve_previous_sha(pinned_digest, versions)
        previous = read_release_drizzle(args.repo, sha)
        head = read_head_drizzle(args.head_drizzle)
        findings = migration_findings(previous, head)
    except CheckError as error:
        print(f"ERROR: {error}", file=sys.stderr)
        return EXIT_ERROR

    if not findings:
        print(f"GREEN: the migrations are additive for the live release ({sha})")
        return EXIT_GREEN
    print(f"RED: a migration breaks the portal release that is live (commit {sha}).")
    for finding in findings:
        print(f"  breaking: {finding}")
    return EXIT_RED


if __name__ == "__main__":
    sys.exit(main())

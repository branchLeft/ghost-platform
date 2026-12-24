"""Pass a Ghost base image whose storage request code matches a base image already read.

Usage:
    python3 probe/storage_files_unchanged.py [--dockerfile PATH]

The Dockerfile names one base image: `ARG GHOST_BASE=<ref>@sha256:<digest>`. The
image's versions folder is streamed out of a container as a tar (never written to
disk, never extracted). Only the files that can send a storage request are kept
(`counts`). A base listed in READ_BASES has been read by a person, so it passes once
the reader has seen its files. Any other base is compared with the newest entry of
READ_BASES: the same paths and the same bytes pass; any added, removed or changed
file fails and is named.

Exit 0 when the selected files match, 1 when any differ (each is listed), 2 on
unusable input: a missing, repeated or undigested base line, a docker failure, a
truncated or unexpected tar, a version directory that does not match the tag, or a
file the reader must see but did not.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import re
import subprocess
import sys
import tarfile
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import IO, Protocol

# The bases whose storage requests somebody has read, oldest first.
READ_BASES: tuple[str, ...] = (
    "ghost:6.78.0-alpine@sha256:baa6dbff91a28ba36c526d1f6e761deb2efe3c238c630c3f318b62f258c2d76e",
    "ghost:6.85.0-alpine@sha256:da2b390ea846189117828a85531ce9720ae25823e179815c1e2dbe6241945ceb",
)
END_OF_ARCHIVE = 1024  # a tar ends with two 512-byte zero blocks
DEFAULT_DOCKERFILE = Path(__file__).resolve().parents[3] / "Dockerfile"
VERSIONS_ROOT = "/var/lib/ghost/versions"
BASE_LINE = re.compile(r"^ARG GHOST_BASE=.*$", re.MULTILINE)
BASE_REF = re.compile(r"^ARG GHOST_BASE=(\S+@sha256:[0-9a-f]{64})\s*$")
TAG_VERSION = re.compile(
    r"^[^:@\s]+:(\d+\.\d+\.\d+)(?:-[0-9A-Za-z.]+)?@sha256:[0-9a-f]{64}$"
)
CONTAINER_ID = re.compile(r"^[0-9a-f]{64}$")
# A file that can name a store request: the word storage (any letter case, unless it is
# the tail of localStorage or sessionStorage), or the name of an AWS or Smithy SDK package
# it imports (such a file calls the store without saying storage).
STORE_HINT = re.compile(
    rb"(?<!local)(?<!session)storage|@aws-sdk/|@smithy/|@aws-crypto/|@aws/",
    re.IGNORECASE,
)
SOURCE_SUFFIXES = (".js", ".cjs", ".mjs", ".json")
# Packages whose every file is compared, whatever its type or words.
PACKAGE_PREFIXES = ("@aws-sdk/", "@smithy/", "@aws-crypto/", "@aws/")
TRYGHOST_PREFIX = "@tryghost/"
# Parts of core/ that send no store request: the browser admin and public assets.
CORE_LEFT_OUT = ("core/built/", "core/frontend/public/")
PROOF_FILES = (
    "core/server/adapters/storage/S3Storage.js",
    "core/server/adapters/storage/LocalStorageBase.js",
)
PROOF_PACKAGE = "@aws-sdk/client-s3"
PROOF_PACKAGE_WORD = "storage-base"
EXIT_OK = 0
EXIT_PROBLEM = 1
EXIT_USAGE = 2


class UsageError(Exception):
    """Input the check cannot use: a bad base line, a failed docker command, or a tar it cannot read."""


class Child(Protocol):
    @property
    def stdout(self) -> IO[bytes] | None: ...

    @property
    def stderr(self) -> IO[bytes] | None: ...

    def wait(self) -> int: ...


Runner = Callable[[Sequence[str]], Child]


@dataclass(frozen=True)
class Member:
    """One archive entry: a SHA-256 of its bytes (or of its link target text), and whether its bytes name a store request (STORE_HINT)."""

    digest: str
    names_store: bool
    link: bool


def start_docker(argv: Sequence[str]) -> Child:
    """Starts argv with its output piped back; a missing docker is unusable input."""
    try:
        return subprocess.Popen(
            list(argv), stdout=subprocess.PIPE, stderr=subprocess.PIPE
        )
    except OSError as error:
        raise UsageError(f"cannot run {argv[0]}: {error}") from error


def read_base_image(dockerfile: Path) -> str:
    """The `ARG GHOST_BASE=<ref>@sha256:<digest>` reference in the Dockerfile, read-only."""
    try:
        text = dockerfile.read_text(encoding="utf-8")
    except OSError as error:
        raise UsageError(f"cannot read {dockerfile}: {error}") from error
    lines = [match.group(0) for match in BASE_LINE.finditer(text)]
    if not lines:
        raise UsageError(f"{dockerfile} has no `ARG GHOST_BASE=<image>` line")
    if len(lines) > 1:
        raise UsageError(
            f"{dockerfile} has {len(lines)} `ARG GHOST_BASE=` lines; want exactly one"
        )
    match = BASE_REF.match(lines[0])
    if match is None:
        raise UsageError(f"{dockerfile} has no digest on its `ARG GHOST_BASE=` line")
    return match.group(1)


def version_of(ref: str) -> str:
    """The x.y.z in the reference's tag; a tag without one is unusable input."""
    match = TAG_VERSION.match(ref)
    if match is None:
        raise UsageError(f"{ref} has no x.y.z version in its tag")
    return match.group(1)


def drain(stream: IO[bytes] | None, what: str) -> bytes:
    if stream is None:
        raise UsageError(f"no {what} pipe from docker")
    return stream.read()


def run_small(run: Runner, argv: Sequence[str]) -> str:
    """Runs a short docker command and returns its stdout; a non-zero exit is unusable input."""
    child = run(argv)
    out = drain(child.stdout, "stdout")
    err = drain(child.stderr, "stderr")
    code = child.wait()
    if code != 0:
        detail = err.decode("utf-8", errors="replace").strip()
        raise UsageError(f"{' '.join(argv[:2])} failed (exit {code}): {detail}")
    return out.decode("utf-8", errors="replace")


def create_container(run: Runner, ref: str) -> str:
    """A stopped container of ref (docker pulls it if needed). Its id must be 64 hex characters."""
    container = run_small(run, ["docker", "create", ref]).strip()
    if CONTAINER_ID.fullmatch(container) is None:
        raise UsageError("docker create did not print a 64-hex container id")
    return container


def remove_container(run: Runner, container: str) -> None:
    run_small(run, ["docker", "rm", "-v", container])


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


class Recorder(io.BufferedIOBase):
    """A read-only pass-through that counts the bytes it hands on and keeps the last few."""

    def __init__(self, inner: IO[bytes]) -> None:
        super().__init__()
        self._inner = inner
        self.length = 0
        self.tail = b""

    def readable(self) -> bool:
        return True

    def read(self, size: int | None = -1) -> bytes:
        data = (
            self._inner.read() if size is None or size < 0 else self._inner.read(size)
        )
        self.length += len(data)
        self.tail = (self.tail + data)[-2 * END_OF_ARCHIVE :]
        return data


def read_archive(stream: io.BufferedIOBase) -> tuple[dict[str, Member], set[str], int]:
    """Every entry of the tar, by its full archive path; the version directories seen; and where the last entry ends."""
    members: dict[str, Member] = {}
    versions: set[str] = set()
    with tarfile.open(fileobj=stream, mode="r|") as tar:
        for info in tar:
            parts = info.name.split("/")
            if len(parts) >= 2 and parts[0] == "versions" and parts[1]:
                versions.add(parts[1])
            if info.isdir():
                continue
            if info.isreg():
                handle = tar.extractfile(info)
                if handle is None:
                    raise UsageError(f"no content for {info.name}")
                data = handle.read()
                if len(data) != info.size:
                    raise UsageError(f"truncated content for {info.name}")
                names = STORE_HINT.search(data) is not None
                members[info.name] = Member(sha256_hex(data), names, link=False)
            elif info.issym():
                target = info.linkname.encode("utf-8", errors="surrogateescape")
                members[info.name] = Member(
                    sha256_hex(target), names_store=False, link=True
                )
            elif info.islnk():
                source = members.get(info.linkname)
                if source is None or source.link:
                    raise UsageError(
                        f"hard link {info.name} names no regular file read before it"
                    )
                members[info.name] = Member(
                    source.digest, source.names_store, link=False
                )
            else:
                raise UsageError(f"unexpected tar entry type for {info.name}")
    return members, versions, tar.offset


def read_stream(child: Child) -> tuple[dict[str, Member], set[str]]:
    """Reads docker cp's tar from the child, then checks docker's exit; a failure either way is unusable input."""
    stdout = child.stdout
    if stdout is None:
        raise UsageError("no stdout pipe from docker cp")
    failure: UsageError | None = None
    members: dict[str, Member] = {}
    versions: set[str] = set()
    recorder = Recorder(stdout)
    try:
        members, versions, entries_end = read_archive(recorder)
        while recorder.read(1 << 16):
            pass
        # A cut at an entry boundary reads as a clean end to tarfile; the archive's
        # two zero blocks after the last entry are what say it finished.
        if recorder.length < entries_end + END_OF_ARCHIVE or recorder.tail[
            -END_OF_ARCHIVE:
        ] != bytes(END_OF_ARCHIVE):
            raise UsageError(
                "unreadable or truncated tar stream: no end-of-archive block"
            )
    except UsageError as error:
        failure = error
    except (tarfile.TarError, EOFError, OSError) as error:
        failure = UsageError(f"unreadable or truncated tar stream: {error}")
    stdout.close()
    code = child.wait()
    if failure is not None:
        raise failure
    if code != 0:
        detail = drain(child.stderr, "stderr").decode("utf-8", errors="replace").strip()
        raise UsageError(f"docker cp failed (exit {code}): {detail}")
    return members, versions


def package_of(path: str) -> str | None:
    """The package a path sits in: the part after the last node_modules folder (`@scope/name` or `name`)."""
    parts = path.split("/")
    last = None
    for index, part in enumerate(parts[:-1]):
        if part == "node_modules":
            last = index
    if last is None:
        return None
    rest = parts[last + 1 :]
    if rest[0].startswith("@"):
        return "/".join(rest[:2]) if len(rest) >= 2 else None
    return rest[0]


def is_compared_package(package: str | None) -> bool:
    """Packages whose every file is compared: the AWS and Smithy SDKs, and any storage-base package."""
    return package is not None and (
        package.startswith(PACKAGE_PREFIXES) or PROOF_PACKAGE_WORD in package
    )


def in_core_scope(path: str) -> bool:
    """A path under core/ but not under the two folders that send no store request."""
    return path.startswith("core/") and not path.startswith(CORE_LEFT_OUT)


def counts_by_hit(path: str, names_store: bool) -> bool:
    """`counts` with the bytes already judged: whether they name a store request (see STORE_HINT)."""
    package = package_of(path)
    # Every file of an AWS, Smithy or storage-base package, whatever its type.
    if is_compared_package(package):
        return True
    if not names_store or not path.endswith(SOURCE_SUFFIXES):
        return False
    # Ghost's own packages, by content (a name hint), for the same source types as core.
    if package is not None and package.startswith(TRYGHOST_PREFIX):
        return True
    # Ghost's server and shared code, by content (a name hint); not the browser admin or public assets.
    return in_core_scope(path)


def counts(path: str, data: bytes) -> bool:
    """Whether a regular file at PATH (relative to the version folder) is compared, given its bytes."""
    return counts_by_hit(path, STORE_HINT.search(data) is not None)


def link_counts(path: str) -> bool:
    """Symbolic links are compared by their target text when they sit in core/ (outside the left-out folders) or in a compared package."""
    return in_core_scope(path) or is_compared_package(package_of(path))


def select(members: Mapping[str, Member], version: str) -> dict[str, str]:
    """The compared files of the one version folder: relative path to SHA-256."""
    prefix = f"versions/{version}/"
    chosen: dict[str, str] = {}
    for name, member in members.items():
        if not name.startswith(prefix):
            continue
        path = name[len(prefix) :]
        if member.link:
            if link_counts(path):
                chosen[path] = member.digest
        elif counts_by_hit(path, member.names_store):
            chosen[path] = member.digest
    return chosen


def missing_proof(chosen: Mapping[str, str]) -> list[str]:
    """What the reader must have seen and did not. Empty means the reader saw what it should."""
    paths = list(chosen)
    packages = {package_of(path) for path in paths}
    missing = [
        suffix for suffix in PROOF_FILES if not any(p.endswith(suffix) for p in paths)
    ]
    if PROOF_PACKAGE not in packages:
        missing.append(f"a file of {PROOF_PACKAGE}")
    if not any(
        package is not None and PROOF_PACKAGE_WORD in package for package in packages
    ):
        missing.append(f"a file of a package whose name contains {PROOF_PACKAGE_WORD}")
    return missing


def read_storage(ref: str, run: Runner) -> dict[str, str]:
    """The compared files of the image ref, read from one container that is always removed."""
    version = version_of(ref)
    container = create_container(run, ref)
    try:
        child = run(["docker", "cp", f"{container}:{VERSIONS_ROOT}", "-"])
        members, versions = read_stream(child)
    finally:
        remove_container(run, container)
    if len(versions) != 1:
        raise UsageError(
            f"{ref} must hold exactly one version directory, found {sorted(versions)}"
        )
    (found,) = versions
    if found != version:
        raise UsageError(f"{ref} holds version {found}, its tag says {version}")
    if not members:
        raise UsageError(f"{ref} has no regular files under {VERSIONS_ROOT}")
    chosen = select(members, version)
    gaps = missing_proof(chosen)
    if gaps:
        raise UsageError(f"the read of {ref} does not see: {'; '.join(gaps)}")
    return chosen


def differences(new: Mapping[str, str], old: Mapping[str, str]) -> list[str]:
    """One line per file that differs between the two reads, sorted."""
    lines: list[str] = []
    for path in set(new) | set(old):
        if path not in old:
            lines.append(f"added: {path}")
        elif path not in new:
            lines.append(f"removed: {path}")
        elif new[path] != old[path]:
            lines.append(f"changed: {path}")
    return sorted(lines)


def main(argv: Sequence[str] | None = None, run: Runner = start_docker) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--dockerfile", type=Path, default=DEFAULT_DOCKERFILE)
    args = parser.parse_args(argv)
    try:
        ref = read_base_image(args.dockerfile)
        if ref in READ_BASES:
            chosen = read_storage(ref, run)
            print(f"storage files of {ref}: {len(chosen)} read, a base already read")
            return EXIT_OK
        newest = READ_BASES[-1]
        new_files = read_storage(ref, run)
        old_files = read_storage(newest, run)
    except UsageError as error:
        print(f"unusable input: {error}", file=sys.stderr)
        return EXIT_USAGE
    problems = differences(new_files, old_files)
    if problems:
        for problem in problems:
            print(problem)
        print(
            f"read the shape tests' result on {ref}; if they pass, add this base to READ_BASES"
        )
        return EXIT_PROBLEM
    print(f"storage files of {ref} match {newest}: {len(new_files)} files")
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())

"""Seals every stored version of one matched picture into one encrypted record,
then proves the record by reading it back from disk. A library: no command
line, no timer, no network code of its own. The record is one age file with
two recipients, the evidence key and a key made for the run. The run's
identity and the plain bytes stay in memory. delete_proven is the only
deletion here; it does not decide which versions may go.
"""

from __future__ import annotations

import dataclasses
import datetime
import hashlib
import io
import json
import os
import re
import secrets
import stat
import subprocess
import tarfile
import types
from collections.abc import Callable, Mapping, Sequence
from typing import Final

from erase_tenant_media import (
    NULL_VERSION_ID,
    MediaStore,
    ObjectVersion,
    Refusal,
    RegisteredTenant,
    VersionedStore,
    check_object_name,
    folder_prefix,
    resolve_tenant,
)

FORMAT_NUMBER: Final = 1
# Bounded by memory: the plain bytes and their working copies are held at once.
MAX_HELD_BYTES: Final = 128 * 1024 * 1024
TOOL_SECONDS: Final = 300
# The storage adapter keeps the copies of an upload under this folder of the tenant.
IMAGES_ROOT: Final = "content/images/"
# age's X25519 public key: `age1` and 58 characters of its bech32 alphabet.
EVIDENCE_RECIPIENT_PATTERN: Final = re.compile(r"age1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58}")
MANIFEST_NAME: Final = "manifest.json"
RECORD_SUFFIX: Final = ".age"
UNPROVEN_SUFFIX: Final = ".unproven"
TIME_FORMAT: Final = "%Y-%m-%dT%H:%M:%SZ"
STAMP_FORMAT: Final = "%Y%m%dT%H%M%SZ"
PUBLIC_KEY_PREFIX: Final = b"# public key: "
SECRET_KEY_MARKER: Final = b"AGE-SECRET-KEY-1"
MISMATCH: Final = "the record does not match what was read from the store"

Runner = Callable[[Sequence[str], bytes], bytes]
ProofKey = tuple[str, str, str]
_PROOF_TOKEN: Final = object()


class RecordNotProven(Refusal):
    """The record on disk does not hold what was read from the store. The file
    is kept under a name that cannot pass as proven."""


@dataclasses.dataclass(frozen=True)
class SealedProof:
    """Proof that the record at `path`, with the SHA-256 `sha256`, holds every
    version in `covered`. Made only by seal(), after the read-back. `digests`
    holds the SHA-256 of each sealed version's bytes; a delete marker has none."""

    path: str
    sha256: str
    covered: frozenset[ProofKey]
    digests: Mapping[ProofKey, str] = dataclasses.field(repr=False, compare=False)
    token: dataclasses.InitVar[object]

    def __post_init__(self, token: object) -> None:
        if token is not _PROOF_TOKEN:
            raise TypeError("a SealedProof is made only by seal()")

    def covers(self, version: ObjectVersion) -> bool:
        return _key(version) in self.covered


def _key(version: ObjectVersion) -> ProofKey:
    return (version.key, version.version_id, version.kind)


def run_command(argv: Sequence[str], stdin: bytes) -> bytes:
    """Runs one tool with `stdin` on its standard input and returns its standard
    output. Nothing of the tool's arguments or its errors is put in a refusal."""
    try:
        done = subprocess.run(
            list(argv), input=stdin, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False, timeout=TOOL_SECONDS
        )
    except (OSError, subprocess.TimeoutExpired):
        raise Refusal("a tool for the record could not be started or did not end; nothing changed") from None
    if done.returncode != 0:
        raise Refusal("a tool for the record failed; nothing changed")
    return done.stdout


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _strip_directory(path: str, name: str) -> str:
    """Drops a leading `<name>/<one segment>/`, as the storage adapter does."""
    head, _, rest = path.partition("/")
    segment, slash, below = rest.partition("/")
    if head == name and segment != "" and slash == "/":
        return below
    return path


def _extension(path: str) -> str:
    """The extension as Node's path.posix.extname gives it: from the last dot of
    the last segment; none for a name that starts with a dot."""
    name = path.rsplit("/", 1)[-1]
    dot = name.rfind(".")
    return name[dot:] if dot > 0 else ""


def family_key(relative: str) -> str:
    """The name a copy belongs to, from its path below the images root. The size
    and format directories and the `_o` of an original are taken off, so the
    processed picture, its original and every resized copy share one key. This
    is the storage adapter's familyKeyOf, matched exactly."""
    path = _strip_directory(_strip_directory(relative, "size"), "format")
    ext = _extension(path)
    stem = path[: len(path) - len(ext)]
    stem = stem.removesuffix("_o")
    return stem + ext


def family_versions(listed: Sequence[ObjectVersion], folder: str, object_key: str) -> list[ObjectVersion]:
    """The listed versions and delete markers of the picture at `object_key`:
    its family under the folder's images. A name that only starts like the
    picture's name is not in the family."""
    images = folder_prefix(folder) + IMAGES_ROOT
    if not object_key.startswith(images):
        raise Refusal("the picture is not under the folder's images; nothing changed")
    wanted = family_key(object_key[len(images) :])
    found = [
        version
        for version in listed
        if version.key.startswith(images) and family_key(version.key[len(images) :]) == wanted
    ]
    return sorted(found)


@dataclasses.dataclass(frozen=True)
class _Picture:
    bucket: str
    folder: str
    object_key: str
    when: datetime.datetime
    context: Mapping[str, object]
    family: tuple[ObjectVersion, ...]
    reads: Mapping[ObjectVersion, bytes] = dataclasses.field(repr=False)


def _check_directory(directory: str) -> None:
    try:
        info = os.lstat(directory)
    except OSError:
        raise Refusal("the record directory does not exist or cannot be read; nothing changed") from None
    if not stat.S_ISDIR(info.st_mode):
        raise Refusal("the record directory is not a real directory; nothing changed")
    if info.st_uid != os.geteuid():
        raise Refusal("the record directory is not owned by the running user; nothing changed")
    if stat.S_IMODE(info.st_mode) & 0o077:
        raise Refusal("the record directory gives group or other access; nothing changed")


def _check_recipient(recipient: str) -> None:
    if not EVIDENCE_RECIPIENT_PATTERN.fullmatch(recipient):
        raise Refusal("the evidence recipient is not one age public key; nothing changed")


def _check_context(context: Mapping[str, object]) -> None:
    try:
        json.dumps(context, sort_keys=True, allow_nan=False)
    except (TypeError, ValueError):
        raise Refusal("the context cannot be written as JSON; nothing changed") from None


def _utc(value: datetime.datetime) -> datetime.datetime:
    if value.utcoffset() is None:
        raise Refusal("the clock must give a time with a zone; nothing changed")
    return value.astimezone(datetime.UTC)


def _build_family(listed: Sequence[ObjectVersion], folder: str, object_key: str) -> list[ObjectVersion]:
    family = family_versions(listed, folder, object_key)
    if not any(version.key == object_key for version in family):
        raise Refusal("the picture has no versions in the listing; nothing changed")
    for version in family:
        if version.version_id in ("", NULL_VERSION_ID):
            raise Refusal("a version of the picture has no version id or the null version id; nothing changed")
    if len({(v.key, v.version_id, v.kind) for v in family}) != len(family):
        raise Refusal("the listing repeats a version of the picture; nothing changed")
    return family


def _read_family(store: VersionedStore, family: Sequence[ObjectVersion]) -> dict[ObjectVersion, bytes]:
    """Reads the bytes of every version, in order. A failed read raises, so no
    record is claimed from a partial set."""
    reads: dict[ObjectVersion, bytes] = {}
    total = 0
    for version in family:
        if version.kind != "version":
            continue
        data = store.read_version(version)
        total += len(data)
        if total > MAX_HELD_BYTES:
            raise Refusal("the picture's versions are too large to hold in memory; nothing changed")
        reads[version] = data
    return reads


def _member_name(number: int) -> str:
    return f"item-{number:04d}"


def _item_rows(picture: _Picture) -> list[tuple[ObjectVersion, str | None]]:
    """Each family version with its member name; delete markers have none."""
    rows: list[tuple[ObjectVersion, str | None]] = []
    count = 0
    for version in picture.family:
        if version.kind == "version":
            count += 1
            rows.append((version, _member_name(count)))
        else:
            rows.append((version, None))
    return rows


def _manifest_bytes(picture: _Picture) -> bytes:
    items: list[dict[str, object]] = []
    for version, member in _item_rows(picture):
        if member is None:
            items.append(_item(version, None, None, None))
        else:
            data = picture.reads[version]
            items.append(_item(version, member, len(data), _sha256(data)))
    document: dict[str, object] = {
        "format": FORMAT_NUMBER,
        "bucket": picture.bucket,
        "folder": picture.folder,
        "object_key": picture.object_key,
        "time": picture.when.strftime(TIME_FORMAT),
        "context": dict(picture.context),
        "items": items,
    }
    return json.dumps(document, sort_keys=True).encode("ascii")


def _item(version: ObjectVersion, member: str | None, size: int | None, digest: str | None) -> dict[str, object]:
    return {
        "stored_name": version.key,
        "version_id": version.version_id,
        "kind": version.kind,
        "is_latest": version.is_latest,
        "size": size,
        "sha256": digest,
        "member": member,
    }


def _members(picture: _Picture, manifest: bytes) -> list[tuple[str, bytes]]:
    members: list[tuple[str, bytes]] = [(MANIFEST_NAME, manifest)]
    for version, member in _item_rows(picture):
        if member is not None:
            members.append((member, picture.reads[version]))
    return members


def _tar_bytes(members: Sequence[tuple[str, bytes]]) -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as archive:
        for name, data in members:
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = 0o600
            archive.addfile(info, io.BytesIO(data))
    return buffer.getvalue()


def _read_members(plain: bytes) -> dict[str, bytes]:
    members: dict[str, bytes] = {}
    try:
        with tarfile.open(fileobj=io.BytesIO(plain), mode="r:") as archive:
            for info in archive.getmembers():
                handle = archive.extractfile(info)
                if not info.isfile() or handle is None or info.name in members:
                    raise RecordNotProven(MISMATCH)
                members[info.name] = handle.read()
    except tarfile.TarError:
        raise RecordNotProven(MISMATCH) from None
    return members


def _plain(value: object) -> object:
    return json.loads(json.dumps(value, sort_keys=True))


def _check_record(members: Mapping[str, bytes], picture: _Picture) -> None:
    """Compares the record's manifest and member bytes with what was read from
    the store, and that the set of items is the whole family."""
    if MANIFEST_NAME not in members:
        raise RecordNotProven(MISMATCH)
    try:
        manifest: object = json.loads(members[MANIFEST_NAME])
    except ValueError:
        raise RecordNotProven(MISMATCH) from None
    if not isinstance(manifest, dict):
        raise RecordNotProven(MISMATCH)
    if (
        manifest.get("format") != FORMAT_NUMBER
        or manifest.get("bucket") != picture.bucket
        or manifest.get("folder") != picture.folder
        or manifest.get("object_key") != picture.object_key
        or manifest.get("time") != picture.when.strftime(TIME_FORMAT)
        or manifest.get("context") != _plain(picture.context)
    ):
        raise RecordNotProven(MISMATCH)
    items = manifest.get("items")
    if not isinstance(items, list) or len(items) != len(picture.family):
        raise RecordNotProven(MISMATCH)
    by_key: dict[tuple[object, object, object], ObjectVersion] = {
        (v.key, v.version_id, v.kind): v for v in picture.family
    }
    matched: set[ObjectVersion] = set()
    wanted = {MANIFEST_NAME}
    for item in items:
        if not isinstance(item, dict):
            raise RecordNotProven(MISMATCH)
        version = by_key.get((item.get("stored_name"), item.get("version_id"), item.get("kind")))
        if version is None or version in matched or item.get("is_latest") != version.is_latest:
            raise RecordNotProven(MISMATCH)
        matched.add(version)
        if version.kind != "version":
            if item.get("size") is not None or item.get("sha256") is not None or item.get("member") is not None:
                raise RecordNotProven(MISMATCH)
            continue
        _check_member(item, version, picture, members, wanted)
    if len(matched) != len(picture.family) or set(members) != wanted:
        raise RecordNotProven(MISMATCH)


def _check_member(
    item: dict[object, object],
    version: ObjectVersion,
    picture: _Picture,
    members: Mapping[str, bytes],
    wanted: set[str],
) -> None:
    data = picture.reads[version]
    name = item.get("member")
    if not isinstance(name, str) or name in wanted or members.get(name) != data:
        raise RecordNotProven(MISMATCH)
    if item.get("size") != len(data) or item.get("sha256") != _sha256(data):
        raise RecordNotProven(MISMATCH)
    wanted.add(name)


def _read_file(path: str) -> bytes:
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as handle:
        return handle.read()


def _run_key(keygen: str, run: Runner) -> tuple[str, bytes]:
    """A key made for this run. Its identity is returned in memory only."""
    identity = run([keygen], b"")
    public = next((line[len(PUBLIC_KEY_PREFIX) :] for line in identity.splitlines() if line.startswith(PUBLIC_KEY_PREFIX)), None)
    if public is None or SECRET_KEY_MARKER not in identity:
        raise Refusal("the run's key could not be made; nothing changed")
    public_text = public.decode("ascii", "replace")
    if not EVIDENCE_RECIPIENT_PATTERN.fullmatch(public_text):
        raise Refusal("the run's key could not be made; nothing changed")
    return public_text, identity


def _record_name(when: datetime.datetime) -> str:
    """The time and a random part only: no site and no picture name."""
    return f"{when.strftime(STAMP_FORMAT)}-{secrets.token_hex(8)}{RECORD_SUFFIX}"


def _write_unproven(path: str, data: bytes) -> None:
    """Writes the record under its unproven name: made exclusively, and never
    through a link. The file gets its final name only from _name_as_proven."""
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    except OSError:
        raise Refusal("the record could not be written; nothing changed") from None
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
    except OSError:
        _remove_quietly(path)
        raise Refusal("the record could not be written; nothing changed") from None


def _name_as_proven(unproven: str, final: str, directory: str) -> None:
    """Gives a record that was read back its final name, never over another file."""
    try:
        os.link(unproven, final)
        os.unlink(unproven)
    except OSError:
        raise Refusal("the record could not be given its final name; no proof was made") from None
    _fsync_directory(directory)


def _remove_quietly(path: str) -> None:
    try:
        os.unlink(path)
    except OSError:
        return


def _fsync_directory(directory: str) -> None:
    try:
        fd = os.open(directory, os.O_RDONLY)
    except OSError:
        raise Refusal("the record directory could not be flushed; no proof was made") from None
    try:
        os.fsync(fd)
    except OSError:
        raise Refusal("the record directory could not be flushed; no proof was made") from None
    finally:
        os.close(fd)


def _read_back(*, age: str, path: str, written: str, identity: bytes, picture: _Picture, run: Runner) -> None:
    """Opens the record file from disk with the run's key and checks what it
    holds, then that the file still is the one written (SHA-256 `written`)."""
    try:
        plain = run([age, "-d", "-i", "-", path], identity)
    except Refusal:
        raise RecordNotProven("the record cannot be opened with the run's key") from None
    members = _read_members(plain)
    del plain
    _check_record(members, picture)
    del members
    try:
        on_disk = _sha256(_read_file(path))
    except OSError:
        raise RecordNotProven("the record cannot be read back") from None
    if on_disk != written:
        raise RecordNotProven(MISMATCH)


def seal(
    *,
    store: VersionedStore,
    register: Sequence[RegisteredTenant],
    folder: str,
    bucket: str,
    object_key: str,
    context: Mapping[str, object],
    evidence_recipient: str,
    directory: str,
    clock: Callable[[], datetime.datetime],
    age_binary: str = "age",
    age_keygen_binary: str = "age-keygen",
    run: Runner = run_command,
) -> SealedProof:
    """Seals every stored version of one picture into a record in `directory`
    and returns the proof only after the record is read back. A failure
    raises, makes no proof, and leaves at most an unproven file."""
    _check_recipient(evidence_recipient)
    _check_directory(directory)
    _check_context(context)
    resolve_tenant(register, folder, bucket)
    check_object_name(folder, object_key)
    when = _utc(clock())
    family = _build_family(store.list_versions(folder_prefix(folder)), folder, object_key)
    reads = _read_family(store, family)
    picture = _Picture(bucket, folder, object_key, when, context, tuple(family), reads)
    public, identity = _run_key(age_keygen_binary, run)
    plain = _tar_bytes(_members(picture, _manifest_bytes(picture)))
    ciphertext = run([age_binary, "-r", evidence_recipient, "-r", public], plain)
    del plain
    digest = _sha256(ciphertext)
    final = os.path.join(directory, _record_name(when))
    unproven = final + UNPROVEN_SUFFIX
    _write_unproven(unproven, ciphertext)
    del ciphertext
    _read_back(age=age_binary, path=unproven, written=digest, identity=identity, picture=picture, run=run)
    _name_as_proven(unproven, final, directory)
    return SealedProof(
        path=final,
        sha256=digest,
        covered=frozenset(_key(version) for version in family),
        digests=types.MappingProxyType({_key(version): _sha256(data) for version, data in reads.items()}),
        token=_PROOF_TOKEN,
    )


def write_sealed_versions(proof: SealedProof, object_key: str, path: str) -> None:
    """Writes the list of the versions of `object_key` that the proof covers, as
    the sealing listed them, with the record's path and SHA-256, for the
    older-copies mode of erase_tenant_media.py.
    A new file, readable by its owner only; an existing one is never replaced."""
    rows = [
        {"version_id": version_id, "kind": kind}
        for key, version_id, kind in sorted(proof.covered)
        if key == object_key
    ]
    if not rows:
        raise Refusal("the proof covers no version of the object; no list written")
    document = {
        "object": object_key,
        "versions": rows,
        "record": os.path.abspath(proof.path),
        "record_sha256": proof.sha256,
    }
    try:
        handle = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(handle, "wb") as out:
            out.write(json.dumps(document).encode())
            out.flush()
            os.fsync(out.fileno())
    except OSError:
        raise Refusal("the list of sealed versions could not be written") from None


def _still_older(store: MediaStore, version: ObjectVersion) -> ObjectVersion:
    """The version as the store lists it now, which must not be the newest of its
    object: with the newest gone, the store serves the one before it."""
    listed = [found for found in store.list_versions(version.key) if found.key == version.key]
    if sum(found.is_latest for found in listed) != 1:
        raise Refusal("the store does not say which version is the newest; nothing deleted")
    now = [found for found in listed if _key(found) == _key(version)]
    if len(now) != 1:
        raise Refusal("the store does not list this version once; nothing deleted")
    if now[0].is_latest:
        raise Refusal("this is the newest version, and the one before it would be served; nothing deleted")
    return now[0]


def delete_proven(store: MediaStore, proof: SealedProof, version: ObjectVersion) -> None:
    """The only call of delete_version in this module: deletes one version the
    proof covers, while the record is still the proven file and the store, asked
    again, says the version is not the newest. It does not decide which versions
    may go."""
    if not proof.covers(version):
        raise Refusal("the proof does not cover this version; nothing deleted")
    older = _still_older(store, version)
    try:
        current = _sha256(_read_file(proof.path))
    except OSError:
        raise Refusal("the proven record is not readable; nothing deleted") from None
    if current != proof.sha256:
        raise Refusal("the proven record has changed; nothing deleted")
    store.delete_version(older)

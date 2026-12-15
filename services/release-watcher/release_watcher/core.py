"""Pure decision logic for the Ghost release watcher. No network, no git."""

import re
from dataclasses import dataclass
from typing import Callable, Dict, List, Optional, Tuple

Version = Tuple[int, int, int]

# ASCII digits only, bounded length. fullmatch, so no trailing newline passes.
STABLE_ALPINE = re.compile(r"([0-9]{1,3})\.([0-9]{1,4})\.([0-9]{1,4})-alpine")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")

# Every line that starts with the FROM keyword, whatever its case or indentation.
# Each one must then parse as FROM_LINE, or the file is refused: a FROM the
# watcher cannot read is never skipped.
FROM_CANDIDATE = re.compile(r"^[ \t]*FROM(?:[ \t].*)?$", re.IGNORECASE | re.MULTILINE)
# [--flag=value ...] image [AS alias]
FROM_LINE = re.compile(r"[ \t]*FROM[ \t]+(?:--[^ \t]+[ \t]+)*([^ \t]+)(?:[ \t]+AS[ \t]+([^ \t]+))?[ \t]*", re.IGNORECASE)
PINNED_IMAGE = re.compile(
    r"ghost:([0-9]{1,3}\.[0-9]{1,4}\.[0-9]{1,4})-alpine@(sha256:[0-9a-f]{64})"
)


@dataclass(frozen=True)
class Pin:
    tag: str
    digest: str
    version: Version


@dataclass(frozen=True)
class Decision:
    notify_major: Optional[int]
    pr_tag: Optional[str]
    pr_digest: Optional[str]
    reason: str


def parse_version(tag: str) -> Optional[Version]:
    match = STABLE_ALPINE.fullmatch(tag)
    if match is None:
        return None
    major, minor, patch = (int(part) for part in match.groups())
    return (major, minor, patch)


def stable_versions(tags) -> Dict[str, Version]:
    found = {}
    for tag in tags:
        version = parse_version(tag)
        if version is not None:
            found[tag] = version
    return found


class _From:
    def __init__(self, start: int, end: int, image: str, alias: Optional[str]) -> None:
        self.start = start
        self.end = end
        self.image = image
        self.alias = alias


def _froms(dockerfile_text: str) -> List[_From]:
    found = []
    for candidate in FROM_CANDIDATE.finditer(dockerfile_text):
        parsed = FROM_LINE.fullmatch(candidate.group(0))
        if parsed is None:
            raise ValueError(f"a FROM line the watcher cannot read: {candidate.group(0)!r}")
        image, alias = parsed.groups()
        found.append(_From(candidate.start(), candidate.end(), image, alias))
    return found


def _is_ghost(image: str) -> bool:
    return "ghost" in image.lower()


def _shipped_pin(dockerfile_text: str) -> Tuple[str, str]:
    """The pin of the final stage, which is what ships. Other stages that name
    the managed image must be aliased build stages carrying that same pin, so a
    drifting copy cannot hide. Stages on other images are ignored."""
    if len(FROM_CANDIDATE.findall(dockerfile_text)) != 1:
        raise ValueError("expected exactly one FROM instruction; multi-stage Dockerfiles are refused")
    froms = _froms(dockerfile_text)
    if not froms:
        raise ValueError("no FROM instruction in the Dockerfile")
    final = froms[-1]
    if not _is_ghost(final.image):
        raise ValueError("the final stage is not the managed ghost image")
    pinned = PINNED_IMAGE.fullmatch(final.image)
    if pinned is None:
        raise ValueError("the final FROM is not ghost:<x.y.z>-alpine@sha256:<digest>")
    for stage in froms[:-1]:
        if not _is_ghost(stage.image):
            continue
        if stage.alias is None:
            raise ValueError("a ghost FROM before the final stage has no AS alias")
        if stage.image != final.image:
            raise ValueError("a ghost build stage carries a different pin from the shipped one")
    return pinned.group(1), pinned.group(2)


def read_pin(dockerfile_text: str) -> Pin:
    tag_version, digest = _shipped_pin(dockerfile_text)
    tag = f"{tag_version}-alpine"
    return Pin(tag=tag, digest=digest, version=parse_version(tag))


def _rewrite_ghost_images(dockerfile_text: str, new_image: str) -> str:
    out = []
    last = 0
    for stage in _froms(dockerfile_text):
        out.append(dockerfile_text[last : stage.start])
        line = dockerfile_text[stage.start : stage.end]
        if _is_ghost(stage.image):
            line = line.replace(stage.image, new_image, 1)
        out.append(line)
        last = stage.end
    out.append(dockerfile_text[last:])
    return "".join(out)


def apply_pin(dockerfile_text: str, tag: str, digest: str) -> str:
    """Rewrite only the managed FROM lines. Anything else in the file is untouched."""
    if parse_version(tag) is None:
        raise ValueError(f"refusing to write a non-stable tag: {tag!r}")
    if DIGEST.fullmatch(digest) is None:
        raise ValueError(f"refusing to write a malformed digest: {digest!r}")
    _shipped_pin(dockerfile_text)
    return _rewrite_ghost_images(dockerfile_text, f"ghost:{tag[: -len('-alpine')]}-alpine@{digest}")


def without_from_line(dockerfile_text: str) -> str:
    """Everything except the managed pins, so a branch can be checked against main."""
    return _rewrite_ghost_images(dockerfile_text, "<pin>")


def decide(
    pin: Pin,
    tags,
    resolve_digest: Callable[[str], str],
) -> Decision:
    versions = stable_versions(tags)
    if not versions:
        raise ValueError("registry returned no stable Alpine tags")

    pinned_major = pin.version[0]
    newest_major = max(version[0] for version in versions.values())
    notify = newest_major if newest_major > pinned_major else None

    # The gate set only ever moves within the pinned major line. A newer
    # major is noticed, never followed.
    line = {tag: v for tag, v in versions.items() if v[0] == pinned_major}
    newest_tag = max(line, key=lambda tag: line[tag])
    if line[newest_tag] < pin.version:
        return Decision(notify, None, None, "pinned tag is newer than the registry line")

    digest = resolve_digest(newest_tag)
    if DIGEST.fullmatch(digest) is None:
        raise ValueError(f"registry returned a malformed digest for {newest_tag}: {digest!r}")
    if newest_tag == pin.tag and digest == pin.digest:
        return Decision(notify, None, None, "pin matches the newest registry digest")
    return Decision(notify, newest_tag, digest, "pin is behind the registry line")


def render_age_metric(last_success_epoch: float, pr_writes_enabled: bool) -> str:
    # The second series lets a healthy-looking age hide nothing: 0 means runs
    # succeed but cannot open PRs (no RELEASE_WATCHER_TOKEN).
    return (
        "# HELP ghost_release_watcher_last_success_timestamp_seconds "
        "Unix time of the last successful poll of the Ghost registry.\n"
        "# TYPE ghost_release_watcher_last_success_timestamp_seconds gauge\n"
        f"ghost_release_watcher_last_success_timestamp_seconds {int(last_success_epoch)}\n"
        "# HELP ghost_release_watcher_pr_writes_enabled "
        "1 when a token is configured to open PRs, 0 when runs cannot open PRs.\n"
        "# TYPE ghost_release_watcher_pr_writes_enabled gauge\n"
        f"ghost_release_watcher_pr_writes_enabled {1 if pr_writes_enabled else 0}\n"
    )

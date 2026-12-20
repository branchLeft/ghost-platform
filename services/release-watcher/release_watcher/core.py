"""Pure decision logic for the Ghost release watcher. No network, no git."""

import re
from dataclasses import dataclass
from typing import Callable, Dict, List, Optional, Set, Tuple

Version = Tuple[int, int, int]

# ASCII digits only, bounded length. fullmatch, so no trailing newline passes.
STABLE_ALPINE = re.compile(r"([0-9]{1,3})\.([0-9]{1,4})\.([0-9]{1,4})-alpine")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
# A tag is only pinned once its image index lists both platforms the tenant
# images are built for. Docker Hub can list a tag before its manifests exist.
REQUIRED_PLATFORMS = frozenset({"linux/amd64", "linux/arm64"})

# Every line that starts with the FROM keyword, whatever its case or indentation.
# Each one must then parse as FROM_LINE, or the file is refused: a FROM the
# watcher cannot read is never skipped.
FROM_CANDIDATE = re.compile(r"^[ \t]*FROM(?:[ \t].*)?$", re.IGNORECASE | re.MULTILINE)
# [--flag=value ...] image [AS alias]
FROM_LINE = re.compile(r"[ \t]*FROM[ \t]+(?:--[^ \t]+[ \t]+)*([^ \t]+)(?:[ \t]+AS[ \t]+([^ \t]+))?[ \t]*", re.IGNORECASE)
PINNED_IMAGE = re.compile(
    r"ghost:([0-9]{1,3}\.[0-9]{1,4}\.[0-9]{1,4})-alpine@(sha256:[0-9a-f]{64})"
)
# The one line that sets the Ghost base. Every managed FROM names ${GHOST_BASE},
# so a version bump rewrites this line and nothing else.
BASE_REF = "${GHOST_BASE}"
GHOST_BASE_ARG = re.compile(r"^ARG[ \t]+GHOST_BASE=([^ \t\r\n]+)[ \t]*$", re.MULTILINE)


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


def _base_arg(dockerfile_text: str) -> Optional[str]:
    """The value of the one ARG GHOST_BASE line, or None when there is none.
    More than one is refused: which one a build uses would be ambiguous."""
    found = GHOST_BASE_ARG.findall(dockerfile_text)
    if len(found) > 1:
        raise ValueError("more than one ARG GHOST_BASE line")
    return found[0] if found else None


def _resolved_stages(dockerfile_text: str) -> List[Tuple[_From, str]]:
    """Each FROM with the image it names, a ${GHOST_BASE} reference resolved
    through the ARG line."""
    base = _base_arg(dockerfile_text)
    resolved = []
    for stage in _froms(dockerfile_text):
        if stage.image == BASE_REF:
            if base is None:
                raise ValueError("a FROM names ${GHOST_BASE} but there is no ARG GHOST_BASE line")
            resolved.append((stage, base))
        else:
            resolved.append((stage, stage.image))
    return resolved


def _shipped_pin(dockerfile_text: str) -> Tuple[str, str]:
    """The pin of the final stage, which is what ships. Other stages that name
    the managed image must be aliased build stages carrying that same pin, so a
    drifting copy cannot hide. Stages on other images are ignored."""
    stages = _resolved_stages(dockerfile_text)
    if not stages:
        raise ValueError("no FROM instruction in the Dockerfile")
    final, final_image = stages[-1]
    if not _is_ghost(final_image):
        raise ValueError("the final stage is not the managed ghost image")
    pinned = PINNED_IMAGE.fullmatch(final_image)
    if pinned is None:
        raise ValueError("the final FROM is not ghost:<x.y.z>-alpine@sha256:<digest>")
    for stage, image in stages[:-1]:
        if not _is_ghost(image):
            continue
        if stage.alias is None:
            raise ValueError("a ghost FROM before the final stage has no AS alias")
        if image != final_image:
            raise ValueError("a ghost build stage carries a different pin from the shipped one")
    return pinned.group(1), pinned.group(2)


def read_pin(dockerfile_text: str) -> Pin:
    tag_version, digest = _shipped_pin(dockerfile_text)
    tag = f"{tag_version}-alpine"
    return Pin(tag=tag, digest=digest, version=parse_version(tag))


def _rewrite_ghost_images(dockerfile_text: str, new_image: str) -> str:
    """Rewrite literal ghost FROM lines and the ARG GHOST_BASE value. FROM lines
    that name ${GHOST_BASE} are left alone: the ARG line is their only pin."""
    out = []
    last = 0
    for stage in _froms(dockerfile_text):
        out.append(dockerfile_text[last : stage.start])
        line = dockerfile_text[stage.start : stage.end]
        if stage.image != BASE_REF and _is_ghost(stage.image):
            line = line.replace(stage.image, new_image, 1)
        out.append(line)
        last = stage.end
    out.append(dockerfile_text[last:])
    text = "".join(out)
    return GHOST_BASE_ARG.sub(lambda _m: f"ARG GHOST_BASE={new_image}", text)


def apply_pin(dockerfile_text: str, tag: str, digest: str) -> str:
    """Rewrite only the ARG GHOST_BASE line. Refuses a file that does not have
    exactly one such line, or that still carries a literal ghost FROM (the
    two-line form a base bump used to change, and which no longer merges)."""
    if parse_version(tag) is None:
        raise ValueError(f"refusing to write a non-stable tag: {tag!r}")
    if DIGEST.fullmatch(digest) is None:
        raise ValueError(f"refusing to write a malformed digest: {digest!r}")
    _shipped_pin(dockerfile_text)
    if len(GHOST_BASE_ARG.findall(dockerfile_text)) != 1:
        raise ValueError("expected exactly one ARG GHOST_BASE line")
    for stage in _froms(dockerfile_text):
        if stage.image != BASE_REF and _is_ghost(stage.image):
            raise ValueError("a ghost FROM names its own pin; only ARG GHOST_BASE may carry it")
    new_image = f"ghost:{tag[: -len('-alpine')]}-alpine@{digest}"
    return GHOST_BASE_ARG.sub(lambda _m: f"ARG GHOST_BASE={new_image}", dockerfile_text, count=1)


def without_from_line(dockerfile_text: str) -> str:
    """Everything except the managed pins, so a branch can be checked against main."""
    return _rewrite_ghost_images(dockerfile_text, "<pin>")


def decide(
    pin: Pin,
    tags,
    resolve_digest: Callable[[str], str],
    platforms: Callable[[str], Set[str]],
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
    # The newest tag on the line whose index lists both platforms. A newer tag
    # without them is not yet published: skipped, and a later run retries it.
    skipped = []
    newest_tag = None
    for tag in sorted(line, key=lambda tag: line[tag], reverse=True):
        if REQUIRED_PLATFORMS <= platforms(tag):
            newest_tag = tag
            break
        skipped.append(tag)
    not_yet = (
        f"; not yet published for both platforms, skipped: {', '.join(skipped)}" if skipped else ""
    )
    if newest_tag is None:
        return Decision(notify, None, None, "no tag on the line is published for both platforms yet" + not_yet)
    if line[newest_tag] < pin.version:
        return Decision(notify, None, None, "pinned tag is newer than the registry line" + not_yet)

    digest = resolve_digest(newest_tag)
    if DIGEST.fullmatch(digest) is None:
        raise ValueError(f"registry returned a malformed digest for {newest_tag}: {digest!r}")
    if newest_tag == pin.tag and digest == pin.digest:
        return Decision(notify, None, None, "pin matches the newest registry digest" + not_yet)
    return Decision(notify, newest_tag, digest, "pin is behind the registry line" + not_yet)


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

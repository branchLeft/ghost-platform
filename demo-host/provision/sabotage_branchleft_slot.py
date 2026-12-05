#!/usr/bin/env python3
"""Sabotage proof for branchleft_slot: loosen one control at a time (the mount-point
refusal, the reset's stopped-unit ruling, the volumes `start` creates, the tag `load` gives a loaded image, the sidecar and gate pins it reads) in a scratch copy and require the suite red, then the untouched copy green.

Usage: sabotage_branchleft_slot.py

Prints `RED` and the newly failing tests when the sabotaged copy fails the suite
beyond what an untouched scratch copy already fails (the control is proven),
`NOT RED` and exit 1 when it does not, then `GREEN` for the untouched copy.
"""

from __future__ import annotations

import pathlib
import shutil
import subprocess
import sys
import tempfile

HERE = pathlib.Path(__file__).parent

# (name, old text, new text) -- each edits branchleft_slot.py only.
SABOTAGES = [
    ("drop the mount-point device check (the walk crosses a mount)",
     "if os.fstat(child_fd).st_dev != dev:",
     "if False:"),
    ('drop the not-loaded tolerance on a reset stop (a missing unit aborts the reset)',
     '        if ops.unit_is_stopped(unit):\n            return\n',
     '        if False:\n            return\n'),
    ('tolerate every stop failure (the state is no longer consulted)',
     '        if ops.unit_is_stopped(unit):\n            return\n',
     '        if True:\n            return\n'),
    ('tolerate ActiveState=failed as stopped',
     '            or properties.get("ActiveState") == "inactive"\n',
     '            or properties.get("ActiveState") in ("inactive", "failed")\n'),
    ('tolerate ActiveState=activating as stopped',
     '            or properties.get("ActiveState") == "inactive"\n',
     '            or properties.get("ActiveState") in ("inactive", "activating")\n'),
    ('tolerate ActiveState=deactivating as stopped',
     '            or properties.get("ActiveState") == "inactive"\n',
     '            or properties.get("ActiveState") in ("inactive", "deactivating")\n'),
    ('tolerate ActiveState=active as stopped',
     '            or properties.get("ActiveState") == "inactive"\n',
     '            or properties.get("ActiveState") in ("inactive", "active")\n'),
    ('drop the inactive branch (only a not-found unit counts as stopped)',
     '            or properties.get("ActiveState") == "inactive"\n',
     '            or False\n'),
    ('drop the not-found branch (only an inactive unit counts as stopped)',
     '            properties.get("LoadState") == "not-found"\n',
     '            False\n'),
    ('a missing ActiveState is taken as inactive',
     'properties.get("ActiveState") == "inactive"',
     'properties.get("ActiveState", "inactive") == "inactive"'),
    ('a missing LoadState is taken as not-found',
     'properties.get("LoadState") == "not-found"',
     'properties.get("LoadState", "not-found") == "not-found"'),
    ('systemctl show failing is no longer an error (check=True dropped)',
     '            check=True,\n            capture_output=True,\n',
     '            capture_output=True,\n'),
    ('a stop error that is not a failed exit is swallowed too',
     '    except subprocess.CalledProcessError:\n        if ops.unit_is_stopped',
     '    except Exception:\n        if ops.unit_is_stopped'),
    ('start no longer creates the slot volumes',
     '                ops.ensure_slot_volumes(SLOT_DIR.format(slot=invocation.slot), invocation.slot)\n',
     '                pass\n'),
    ('stop and read verbs create the slot volumes too',
     '            if invocation.verb == "start":\n',
     '            if True:\n'),
    ("another slot's data volume is named for creation",
     '        if line.rstrip() in data_keys:\n            data.add(data_key)\n',
     '        if re.fullmatch(r"  \'?ghost-demo-[0-9]+-data\'?:", line.rstrip()):\n'
     '            data.add(line.strip().strip("\':"))\n'),
    ('two content or adapters volumes are no longer refused',
     '        if len(found) > 1:\n',
     '        if False:\n'),
    ('a failed docker volume create is no longer an error (check=True dropped)',
     '                    ["docker", "volume", "create", name],\n                    check=True,\n',
     '                    ["docker", "volume", "create", name],\n'),
    ('docker volume create has no timeout',
     '                    timeout=_VOLUME_CREATE_TIMEOUT_SECONDS,\n',
     ''),
    ('docker volume create timeout is None (waits for ever)',
     '                    timeout=_VOLUME_CREATE_TIMEOUT_SECONDS,\n',
     '                    timeout=None,\n'),
    ('the volume create timeout is back to 60 s (outlasts the broker budget)',
     '_VOLUME_CREATE_TIMEOUT_SECONDS = 5\n',
     '_VOLUME_CREATE_TIMEOUT_SECONDS = 60\n'),
    ("a failed create drops docker's stderr from the message",
     'name, f"exited {exc.returncode}", exc.stderr',
     'name, f"exited {exc.returncode}", None'),
    ("a timed-out create drops docker's stderr from the message",
     'f"timed out after {_VOLUME_CREATE_TIMEOUT_SECONDS}s", exc.stderr',
     'f"timed out after {_VOLUME_CREATE_TIMEOUT_SECONDS}s", None'),
    ("docker's stderr keeps its line breaks in the message",
     '" ".join(text.split())',
     'text'),
    ("docker's stderr is not cut short",
     '    if len(flat) > _DOCKER_STDERR_MAX_CHARS:\n',
     '    if False:\n'),
    ("start no longer gives the data volume directory to the slot (no chown)",
     '            self._own_data_directory(data_name, _slot_uid(slot))\n',
     '            pass\n'),
    ("the data volume directory is given to root instead of the slot",
     '                        os.fchown(data_fd, uid, uid)\n',
     '                        os.fchown(data_fd, 0, 0)\n'),
    ("the chown leaves the group alone (uid only)",
     '                        os.fchown(data_fd, uid, uid)\n',
     '                        os.fchown(data_fd, uid, -1)\n'),
    ("the chown follows a symlinked volume or data directory",
     '        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY\n        missing =',
     '        flags = os.O_RDONLY | os.O_DIRECTORY\n        missing ='),
    ("a repeat start chowns again although the slot already owns the directory",
     '                    if (info.st_uid, info.st_gid) != (uid, uid):\n',
     '                    if True:\n'),
    ("the chown runs for a compose file that names no data volume",
     '        if data_name in names:\n',
     '        if True:\n'),
    ("a missing data directory is skipped instead of refused",
     '                if data_fd is None:\n                    raise missing\n',
     '                if data_fd is None:\n                    return\n'),
    ("load no longer tags the loaded image (name@digest does not resolve)",
     '        tag = _tag_loaded_image(image_id)\n',
     '        tag = SLOT_IMAGE_NAME + ":"\n'),
    ("load tags an image whose own id is another value",
     '    if shown != image_id:\n',
     '    if False:\n'),
    ("load tags the first image of an archive that holds several",
     '    if len(lines) != 1 or matches[0] is None:\n',
     '    if not lines or matches[0] is None:\n'),
    ("load tags one shared name, so a later load takes it from the earlier image",
     "    tag = f\"{_name_for_loaded_image(image_id)}:{image_id.replace(':', '-')}\"\n",
     "    tag = f\"{SLOT_IMAGE_NAME}:carried\"\n"),
    ("load stops passing docker's output to the caller",
     '        sys.stdout.write(printed.decode("utf-8", errors="replace"))\n',
     ''),
    ("load ignores the sidecar pin (the sidecar reference stays unresolved)",
     '    if _pinned_sidecar_id(SIDECAR_IMAGE_ENV_PATH) == image_id:\n',
     '    if False:\n'),
    ("load names every image after the sidecar once any pin exists",
     '    if _pinned_sidecar_id(SIDECAR_IMAGE_ENV_PATH) == image_id:\n',
     '    if _pinned_sidecar_id(SIDECAR_IMAGE_ENV_PATH) is not None:\n'),
    ("load names every image after the sidecar",
     '    return SLOT_IMAGE_NAME\n\n\ndef _tag_loaded_image',
     '    return SIDECAR_IMAGE_NAME\n\n\ndef _tag_loaded_image'),
    ("a pin file owned by anyone is believed",
     '            or info.st_uid != SIDECAR_IMAGE_ENV_OWNER_UID\n',
     ''),
    ("a group or world writable pin file is believed",
     '            or info.st_mode & 0o022\n',
     ''),
    ("a symlinked pin file is followed",
     '        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)\n    except OSError:\n        return None',
     '        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)\n    except OSError:\n        return None'),
    ("a pin naming any repository is believed",
     'rf"{SIDECAR_IMAGE_VARIABLE}={re.escape(SIDECAR_IMAGE_NAME)}@',
     'rf"{SIDECAR_IMAGE_VARIABLE}=[a-z0-9./-]+@'),
    ("a pin file of several lines is believed on its first",
     '_SIDECAR_PIN_LINE.fullmatch(text.removesuffix("\\n"))',
     '_SIDECAR_PIN_LINE.fullmatch(text.splitlines()[0] if text else "")'),
    ("load never names an image after the spool (the spool reference stays unresolved)",
     '    if spool is not None and spool.digest == image_id:\n',
     '    if False:\n'),
    ("load names every image after the spool once a Compose pin exists",
     '    if spool is not None and spool.digest == image_id:\n',
     '    if spool is not None:\n'),
    ("a loaded spool image is named but the pin file is not pointed at it",
     '            _adopt_pinned_spool_image(image_id)\n',
     '            pass\n'),
    ("the spool's unit is not restarted on the new pin",
     '            ["systemctl", "restart", SPOOL_UNIT],\n',
     '            ["true", "restart", SPOOL_UNIT],\n'),
    ("a failed restart leaves the new pin in place",
     '        _restore_spool_pin(previous)\n        raise SpoolRestartFailed(',
     '        raise SpoolRestartFailed('),
    ("a failed restart is not an error",
     '            check=True,\n            timeout=SPOOL_RESTART_TIMEOUT_SECONDS,\n',
     '            check=False,\n            timeout=SPOOL_RESTART_TIMEOUT_SECONDS,\n'),
    ("the pin file moves although the pinned reference does not resolve",
     '    if shown.returncode != 0 or shown.stdout.strip() != image_id:\n',
     '    if False:\n'),
    ("a Compose file of several image lines is believed on its first",
     '    if len(lines) != 1:\n        return None\n    quoted = _QUOTED.fullmatch(lines[0])',
     '    if not lines:\n        return None\n    quoted = _QUOTED.fullmatch(lines[0])'),
    ("a Compose pin naming any repository is believed",
     'rf"{re.escape(SPOOL_IMAGE_NAME)}(?::',
     'rf"[a-z0-9./-]+(?::'),
    ("a Compose image line with trailing text is believed",
     '_SPOOL_IMAGE_REFERENCE.fullmatch(reference)',
     '_SPOOL_IMAGE_REFERENCE.match(reference)'),
    ("the spool's pin file is created readable by others",
     'os.O_NOFOLLOW, 0o600)\n    try:\n        _write_all(fd, line',
     'os.O_NOFOLLOW, 0o666)\n    try:\n        _write_all(fd, line'),
    ("a pin line with trailing text is believed",
     '_SIDECAR_PIN_LINE.fullmatch(',
     '_SIDECAR_PIN_LINE.match('),
    ("load ignores the gate pin (the gate reference stays unresolved)",
     '    if _pinned_gate_id(GATE_IMAGE_ENV_PATH) == image_id:\n',
     '    if False:\n'),
    ("load names every image after the gate once a gate pin exists",
     '    if _pinned_gate_id(GATE_IMAGE_ENV_PATH) == image_id:\n',
     '    if _pinned_gate_id(GATE_IMAGE_ENV_PATH) is not None:\n'),
    ("the gate pin is read before the sidecar's, so a shared digest becomes the gate",
     '    if _pinned_sidecar_id(SIDECAR_IMAGE_ENV_PATH) == image_id:\n        return SIDECAR_IMAGE_NAME\n'
     '    if _pinned_gate_id(GATE_IMAGE_ENV_PATH) == image_id:\n        return GATE_IMAGE_NAME\n',
     '    if _pinned_gate_id(GATE_IMAGE_ENV_PATH) == image_id:\n        return GATE_IMAGE_NAME\n'
     '    if _pinned_sidecar_id(SIDECAR_IMAGE_ENV_PATH) == image_id:\n        return SIDECAR_IMAGE_NAME\n'),
    ("a gate pin naming any repository is believed",
     'rf"{GATE_IMAGE_VARIABLE}={re.escape(GATE_IMAGE_NAME)}@',
     'rf"{GATE_IMAGE_VARIABLE}=[a-z0-9./-]+@'),
    ("a gate pin file of several lines is believed on its first",
     '_GATE_PIN_LINE.fullmatch(text.removesuffix("\\n"))',
     '_GATE_PIN_LINE.fullmatch(text.splitlines()[0] if text else "")'),
    ("a gate pin line with trailing text is believed",
     '_GATE_PIN_LINE.fullmatch(',
     '_GATE_PIN_LINE.match('),
    ("the gate pin is read without the root-owned file checks",
     '    text = _read_root_owned_text(path, _SIDECAR_IMAGE_ENV_READ_BYTES)\n    if text is None:\n        return None\n    match = _GATE_PIN_LINE',
     '    try:\n        text = open(path, encoding="utf-8").read()\n    except OSError:\n        return None\n    match = _GATE_PIN_LINE'),
    ("purge-lease: the slot is not checked against the enumerated table",
     'if slot in SLOT_NAMES and LEASE_ID_PATTERN.fullmatch(lease) is not None:',
     'if LEASE_ID_PATTERN.fullmatch(lease) is not None:'),
    ("purge-lease: the lease id is not checked against the broker's form",
     'if slot in SLOT_NAMES and LEASE_ID_PATTERN.fullmatch(lease) is not None:',
     'if slot in SLOT_NAMES:'),
    ("purge-lease: the lease id is matched with a bare $, which takes a trailing newline",
     'if slot in SLOT_NAMES and LEASE_ID_PATTERN.fullmatch(lease) is not None:',
     'if slot in SLOT_NAMES and re.match(r"[0-7][0-9A-HJKMNP-TV-Z]{25}$", lease) is not None:'),
    ("purge-lease: an extra argument is taken and ignored",
     'if len(argv) == 3 and argv[0] == PURGE_LEASE:\n        _, slot, lease = argv',
     'if len(argv) >= 3 and argv[0] == PURGE_LEASE:\n        _, slot, lease = argv[0], argv[1], argv[2]'),
    ("purge-lease: the spool command runs through a shell",
     '                PURGE_LEASE,\n                lease,\n            ],\n            check=True,',
     '                PURGE_LEASE,\n                lease,\n            ],\n            check=True, shell=True,'),
]


def run_suite(directory: pathlib.Path) -> tuple[bool, list[str]]:
    """(passed, the `FAIL:`/`ERROR:` lines of the run, one per failing test)."""
    result = subprocess.run(
        [sys.executable, "-m", "unittest", "test_branchleft_slot"],
        cwd=directory, capture_output=True, text=True,
    )
    failing = [
        line.split(": ", 1)[1].split(" (")[0] + (" (" + line.split(" (", 1)[1] if " (" in line else "")
        for line in result.stderr.splitlines()
        if line.startswith(("FAIL: ", "ERROR: "))
    ]
    return result.returncode == 0, failing


def scratch_copy(tmp: str) -> pathlib.Path:
    scratch = pathlib.Path(tmp) / "provision"
    shutil.copytree(HERE, scratch, ignore=shutil.ignore_patterns("__pycache__"))
    return scratch


def main() -> int:
    # A scratch copy sits outside the repo, so a few tests that read files by a
    # relative path fail there with nothing sabotaged. A row is red only when it
    # fails tests beyond that baseline; otherwise every row would be red for free.
    with tempfile.TemporaryDirectory() as tmp:
        _, baseline = run_suite(scratch_copy(tmp))
    failures = 0
    for name, old, new in SABOTAGES:
        with tempfile.TemporaryDirectory() as tmp:
            scratch = scratch_copy(tmp)
            target = scratch / "branchleft_slot.py"
            source = target.read_text(encoding="utf-8")
            if source.count(old) != 1:
                print(f"BROKEN SABOTAGE (pattern found {source.count(old)} times): {name}")
                failures += 1
                continue
            target.write_text(source.replace(old, new), encoding="utf-8")
            _, failing = run_suite(scratch)
        newly_red = [test for test in failing if test not in baseline]
        red = bool(newly_red)
        print(f"{'RED' if red else 'NOT RED'}: {name}")
        for test in newly_red:
            print(f"    red test: {test}")
        failures += 0 if red else 1
    green, _ = run_suite(HERE)
    print(f"{'GREEN' if green else 'NOT GREEN'}: unsabotaged suite")
    return 0 if failures == 0 and green else 1


if __name__ == "__main__":
    raise SystemExit(main())

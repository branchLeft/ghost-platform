#!/usr/bin/env python3
"""Sabotage proof for branchleft_slot: loosen one control at a time (the mount-point
refusal, the reset's stopped-unit ruling, the reset's held-evidence check, the volumes `start` creates, the tag `load` gives a loaded image, the sidecar, gate and front-door pins it reads) in a scratch copy and require the suite red, then the untouched copy green.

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

HERE = pathlib.Path(__file__).resolve().parent
REPO = pathlib.Path(__file__).resolve().parents[2]
# Sources the contract tests read from the repo root; the scratch copy carries them too.
CONTRACT_SOURCES = (
    "adapters/scanning-storage/src/quarantine.js",
    "render-core/src/brand.ts",
    "render-core/test/golden/demo.compose.yml",
)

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
     '                ops.ensure_slot_volumes(copy_dir, invocation.slot)\n',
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
    ("load names the image the front door's without its pin file (a site image is the edge's)",
     '    if _pinned_edge_id(EDGE_IMAGE_ENV_PATH, _pinned_digests_of_other_names()) == image_id:\n',
     '    if True:\n'),
    ("a front-door pin whose digest another pin holds is believed",
     '    if match is None or match.group(1) in taken:\n',
     '    if match is None:\n'),
    ("the front-door pin is read without the root-owned file checks",
     '    text = _read_root_owned_text(path, _SIDECAR_IMAGE_ENV_READ_BYTES)\n    if text is None:\n        return None\n    match = _EDGE_PIN_LINE',
     '    try:\n        text = open(path, encoding="utf-8").read()\n    except OSError:\n        return None\n    match = _EDGE_PIN_LINE'),
    # The occupancy record: a second start keeps the same key.
    ("a later start mints a new occupancy instead of reading the record",
     '    occupancy = ops.read_occupancy(slot)\n    if occupancy is None:\n        # Read before anything',
     '    occupancy = None\n    if occupancy is None:\n        # Read before anything'),
    ("a later start registers a new credential and rewrites the key files",
     '    if fresh:\n        key = ops.register_mail_credential(',
     '    if True:\n        key = ops.register_mail_credential('),
    ("a record that has a key file for one colour only is started anyway",
     '        if not fresh and not present[colour]:\n',
     '        if False:\n'),
    ("the first start does not record the occupancy id",
     '        ops.write_occupancy(slot, occupancy)\n',
     '        pass\n'),
    ("the key reaches the started colour only, so the other colour cannot start on it",
     '        for each in COLOURS:\n            ops.write_mail_env(slot, each, key)\n',
     '        ops.write_mail_env(slot, colour, key)\n'),
    ("a start with a compose file that is not the demo's own registers anyway",
     '    if domains and domains != {expected}:',
     '    if False:'),
    # Reset purges only that occupancy.
    ("the reset purges the spool by another lease than the occupant's",
     '        _run_spool_cli("purge-lease", occupancy_id)\n',
     '        _run_spool_cli("purge-lease", "0" * 26)\n'),
    ("the reset removes the credential of slot 0, not the slot's own",
     '        domain = _mail_credential_domain(slot)\n        listed = ',
     '        domain = _mail_credential_domain("0")\n        listed = '),
    ("the reset removes every slot's credential",
     '        if any(line.startswith(f"{domain} (") for line in listed):\n            _run_spool_cli("remove", domain, "--confirm", domain)\n',
     '        for line in listed:\n            other = line.split(" ", 1)[0]\n            _run_spool_cli("remove", other, "--confirm", other)\n'),
    ("the reset leaves the credential row behind",
     '        if any(line.startswith(f"{domain} (") for line in listed):\n            _run_spool_cli("remove", domain, "--confirm", domain)\n',
     '        pass\n'),
    ("the reset leaves the record behind",
     '            ops.purge_occupancy_mail(invocation.slot, occupancy)\n            ops.delete_occupancy(invocation.slot)\n',
     '            ops.purge_occupancy_mail(invocation.slot, occupancy)\n'),
    ("the reset deletes the record before the purge, so a failed purge cannot be retried",
     '            ops.purge_occupancy_mail(invocation.slot, occupancy)\n            ops.delete_occupancy(invocation.slot)\n',
     '            ops.delete_occupancy(invocation.slot)\n            ops.purge_occupancy_mail(invocation.slot, occupancy)\n'),
    ("the reset does not read the record, so it purges nothing",
     '        occupancy = ops.read_occupancy(invocation.slot)\n        if occupancy is not None:',
     '        occupancy = None\n        if occupancy is not None:'),
    ("the reset wipes before the occupant's mail is purged",
     '        occupancy = ops.read_occupancy(invocation.slot)\n        if occupancy is not None:\n            ops.purge_occupancy_mail(invocation.slot, occupancy)\n            ops.delete_occupancy(invocation.slot)\n        ops.remove_volume_contents(str(_data_directory(invocation.slot)))\n',
     '        ops.remove_volume_contents(str(_data_directory(invocation.slot)))\n        occupancy = ops.read_occupancy(invocation.slot)\n        if occupancy is not None:\n            ops.purge_occupancy_mail(invocation.slot, occupancy)\n            ops.delete_occupancy(invocation.slot)\n'),
    # A record, directory or key file with the wrong mode, owner or kind is refused.
    ("a record or key file of any mode is believed",
     '    if stat.S_IMODE(info.st_mode) != OCCUPANCY_FILE_MODE:\n',
     '    if False:\n'),
    ("a record or key file owned by anyone is believed",
     '    if info.st_uid != OCCUPANCY_OWNER_UID:\n',
     '    if False:\n'),
    ("a record or key file with several links is believed",
     '    if info.st_nlink != 1:\n',
     '    if False:\n'),
    ("a symlinked record or key file is followed",
     '        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory_fd)\n',
     '        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK, dir_fd=directory_fd)\n'),
    ("a symlinked occupancy directory is followed",
     '        fd = os.open(OCCUPANCY_DIR, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)\n',
     '        fd = os.open(OCCUPANCY_DIR, os.O_RDONLY | os.O_DIRECTORY)\n'),
    ("an occupancy directory writable by others is believed",
     '    if info.st_uid != OCCUPANCY_OWNER_UID or info.st_mode & 0o022:\n',
     '    if info.st_uid != OCCUPANCY_OWNER_UID:\n'),
    ("an occupancy directory owned by anyone is believed",
     '    if info.st_uid != OCCUPANCY_OWNER_UID or info.st_mode & 0o022:\n',
     '    if info.st_mode & 0o022:\n'),
    ("a record that is not an id is believed",
     ' or _OCCUPANCY_ID.fullmatch(text) is None:',
     ':'),
    ("a key file with no key line is believed",
     '        if not any(line.startswith(f"{MAIL_KEY_VARIABLE}=") for line in text.splitlines()):\n',
     '        if False:\n'),
    ("a record is replaced when one exists",
     '                os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,\n                OCCUPANCY_FILE_MODE,\n                dir_fd=dir_fd,\n',
     '                os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW,\n                OCCUPANCY_FILE_MODE,\n                dir_fd=dir_fd,\n'),
    # The credential never appears in a log or argv, and the key files are 0600.
    ("a failed spool call carries what the shim printed, the key included",
     '        raise MailSpoolFailed(f"the spool\'s {command} exited {done.returncode}")\n',
     '        raise MailSpoolFailed(f"the spool\'s {command} exited {done.returncode}: {done.stdout}")\n'),
    ("the key is printed once the spool has issued it",
     '        key = ops.register_mail_credential(slot, occupancy, local_part)\n',
     '        key = ops.register_mail_credential(slot, occupancy, local_part)\n        print(key)\n'),
    ("the key is handed over in a command's argv",
     '        for each in COLOURS:\n            ops.write_mail_env(slot, each, key)\n',
     '        for each in COLOURS:\n            subprocess.run(["true", key])\n            ops.write_mail_env(slot, each, key)\n'),
    ("the key file is written world-readable",
     '            os.fchmod(fd, OCCUPANCY_FILE_MODE)\n            _write_all(fd, f"{MAIL_KEY_VARIABLE}=',
     '            os.fchmod(fd, 0o644)\n            _write_all(fd, f"{MAIL_KEY_VARIABLE}='),
    ("the key is written through a link planted at the key file's name",
     '        os.replace(temporary, path)\n',
     '        with open(path, "w", encoding="ascii") as handle:\n            handle.write(f"{MAIL_KEY_VARIABLE}={key}\\n")\n'),
    ("the key is parsed from the first word the shim prints, which is no key",
     '        key = printed[-1] if printed else ""\n',
     '        key = printed[0] if printed else ""\n'),
    # The reset refuses to wipe a content volume whose quarantine holds a refusal record.
    ("the held-evidence check is not called (a reset wipes a held quarantine)",
     '            ops.refuse_if_evidence_held(str(_content_directory(content_volume)))\n',
     '            pass\n'),
    ("the held-evidence check runs after the wipes (the gap is open again)",
     "        # A refusal record in the content volume's quarantine keeps the refused\n"
     "        # bytes as evidence. Checked after both stops and before any change on\n"
     "        # disk, so an upload refused just now cannot be wiped in the gap.\n"
     "        if content_volume is not None:\n"
     "            ops.refuse_if_evidence_held(str(_content_directory(content_volume)))\n"
     "        # The occupant's mail goes before anything is wiped, and only now that\n"
     "        # both colours are stopped: a running Ghost could queue more under it.\n"
     "        # A bad record refuses here, with the slot untouched. The credential and\n"
     "        # the batches go first, the record after: a retry still finds it.\n"
     "        occupancy = ops.read_occupancy(invocation.slot)\n"
     "        if occupancy is not None:\n"
     "            ops.purge_occupancy_mail(invocation.slot, occupancy)\n"
     "            ops.delete_occupancy(invocation.slot)\n"
     "        ops.remove_volume_contents(str(_data_directory(invocation.slot)))\n"
     "        if content_volume is not None:\n"
     "            ops.remove_volume_contents(str(_content_directory(content_volume)))\n",
     "        # The occupant's mail goes before anything is wiped, and only now that\n"
     "        # both colours are stopped: a running Ghost could queue more under it.\n"
     "        # A bad record refuses here, with the slot untouched. The credential and\n"
     "        # the batches go first, the record after: a retry still finds it.\n"
     "        occupancy = ops.read_occupancy(invocation.slot)\n"
     "        if occupancy is not None:\n"
     "            ops.purge_occupancy_mail(invocation.slot, occupancy)\n"
     "            ops.delete_occupancy(invocation.slot)\n"
     "        ops.remove_volume_contents(str(_data_directory(invocation.slot)))\n"
     "        if content_volume is not None:\n"
     "            ops.remove_volume_contents(str(_content_directory(content_volume)))\n"
     "            ops.refuse_if_evidence_held(str(_content_directory(content_volume)))\n"),
    ("the held-evidence check runs before the stops, so a volume read and check precede them",
     "        for colour in COLOURS:\n"
     "            unit = UNIT_TEMPLATE.format(slot=invocation.slot, colour=colour)\n"
     "            _stop_colour_for_reset(ops, unit)\n"
     "        # Before anything is read or wiped: no container of this slot may be left\n"
     "        # running, whatever the units reported.\n"
     "        ops.stop_slot_ghosts(invocation.slot)\n"
     "\n"
     "        # The tenant's Ghost data lives in two Docker volumes outside the slot\n"
     "        # directory. The content volume's name is only on disk in that\n"
     "        # directory's `compose.yml`, so it is read first, and an ambiguous file\n"
     "        # refuses before anything is wiped. Contents only; the adapters volume is\n"
     "        # never named. See branchleft_slot.md#content-volume-emptying.\n"
     "        slot_dir = SLOT_DIR.format(slot=invocation.slot)\n"
     "        content_volume = ops.read_content_volume_name(slot_dir)\n"
     "        # A refusal record in the content volume's quarantine keeps the refused\n"
     "        # bytes as evidence. Checked after both stops and before any change on\n"
     "        # disk, so an upload refused just now cannot be wiped in the gap.\n"
     "        if content_volume is not None:\n"
     "            ops.refuse_if_evidence_held(str(_content_directory(content_volume)))\n",
     "        slot_dir = SLOT_DIR.format(slot=invocation.slot)\n"
     "        content_volume = ops.read_content_volume_name(slot_dir)\n"
     "        if content_volume is not None:\n"
     "            ops.refuse_if_evidence_held(str(_content_directory(content_volume)))\n"
     "        for colour in COLOURS:\n"
     "            unit = UNIT_TEMPLATE.format(slot=invocation.slot, colour=colour)\n"
     "            _stop_colour_for_reset(ops, unit)\n"),
    ("an unreadable quarantine is taken as holding nothing",
     '        except OSError as exc:\n            raise RefusedQuarantine(_QUARANTINE_UNREADABLE) from exc\n',
     '        except OSError:\n            return\n'),
    ("only a record whose name ends in the suffix is held (a temporary record name is wiped)",
     '        if any(REFUSED_SUFFIX in name or _is_claim_name(name) for name in names):\n',
     '        if any(name.endswith(REFUSED_SUFFIX) or _is_claim_name(name) for name in names):\n'),
    ("a sealed-item claim with no record is not held (a cut-short seal is wiped)",
     '        if any(REFUSED_SUFFIX in name or _is_claim_name(name) for name in names):\n',
     '        if any(REFUSED_SUFFIX in name for name in names):\n'),
    ("the claim suffix is changed (the contract test goes red)",
     'CLAIM_SUFFIX = ".claim"\n',
     'CLAIM_SUFFIX = ".claims"\n'),
    ("the refusal suffix is changed (the contract test goes red)",
     'REFUSED_SUFFIX = ".refused.json"\n',
     'REFUSED_SUFFIX = ".refused.jsn"\n'),
    ("the run directory's owner is not checked",
     "if info.st_uid != os.geteuid() or info.st_mode & 0o077:",
     "if info.st_mode & 0o077:"),
    ("the run directory's group and other bits are not checked (a link or a loose directory passes)",
     "if info.st_uid != os.geteuid() or info.st_mode & 0o077:",
     "if info.st_uid != os.geteuid():"),
    ("the copy's temporary file is not opened O_EXCL (an existing name or a link there is written through)",
     "fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)",
     "fd = os.open(tmp, os.O_WRONLY | os.O_CREAT, 0o600)"),
    ("the occupancy's mail local part is read from the broker's directory, not root's copy",
     "        local_part = ops.mail_local_part(copy_dir, slot)\n        occupancy = _mint_occupancy_id()",
     "        local_part = ops.mail_local_part(SLOT_DIR.format(slot=slot), slot)\n        occupancy = _mint_occupancy_id()"),
    ("a YAML alias in the compose file is believed",
     '            raise RefusedSlotFile("refused: the slot\'s compose.yml uses a YAML alias")',
     "            pass"),
    ("a repeated YAML key in the compose file is believed",
     '                    raise RefusedSlotFile(f"refused: the slot\'s compose.yml repeats the key {key!r}")',
     "                    pass"),
    ("a reset does not look for a running container",
     "        ops.stop_slot_ghosts(invocation.slot)\n",
     "        pass\n"),
    ("a container found running is not stopped",
     '                ["docker", "stop", container],\n',
     '                ["docker", "inspect", container],\n'),
    ("a container still running after the stop is wiped under",
     "        if self._running_slot_containers(slot):\n            raise",
     "        if False:\n            raise"),
    ("a failed container listing reads as nothing running (check=True dropped)",
     '                check=True,\n                capture_output=True,\n                text=True,\n                timeout=_GHOST_LIST_TIMEOUT_SECONDS,\n',
     '                capture_output=True,\n                text=True,\n                timeout=_GHOST_LIST_TIMEOUT_SECONDS,\n'),
    ("a listing that is not container ids is trusted",
     "            if not all(_CONTAINER_ID.fullmatch(each) for each in listed):\n",
     "            if False:\n"),
    ("only the demo-N project is looked at",
     '    return (f"demo-{slot}", f"slot-{slot}")\n',
     '    return (f"demo-{slot}",)\n'),
    ("the quarantine directory name is changed (the contract test goes red)",
     'QUARANTINE_DIR = "quarantine"\n',
     'QUARANTINE_DIR = "quarantines"\n'),
]


def run_suite(directory: pathlib.Path) -> tuple[bool, list[str]]:
    """(passed, the `FAIL:`/`ERROR:` lines of the run, one per failing test)."""
    result = subprocess.run(
        [sys.executable, "-m", "unittest", "test_branchleft_slot", "test_branchleft_slot_files"],
        cwd=directory, capture_output=True, text=True,
    )
    failing = [
        line.split(": ", 1)[1].split(" (")[0] + (" (" + line.split(" (", 1)[1] if " (" in line else "")
        for line in result.stderr.splitlines()
        if line.startswith(("FAIL: ", "ERROR: "))
    ]
    return result.returncode == 0, failing


def scratch_copy(tmp: str) -> pathlib.Path:
    # Placed two levels below the scratch root, as in the repo, so a test that
    # reads a repo source by `parents[2]` finds the copy of that source.
    root = pathlib.Path(tmp) / "repo"
    scratch = root / "demo-host" / "provision"
    shutil.copytree(HERE, scratch, ignore=shutil.ignore_patterns("__pycache__"))
    for relative in CONTRACT_SOURCES:
        (root / relative).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(REPO / relative, root / relative)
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

"""Tests for branchleft-placement-record.py. See branchleft-placement-record.md.

The program reads the placement report the provisioning controller writes, judges the file
(owner, type, mode, link count, size, and the directory it is in), and hands its bytes to the
recorder in the console container with `docker exec -i`. It runs `docker ps` once to find that
container. Here `docker` is a stand-in executable that logs every call, its environment and its
standard input. No Docker, no root and no estate.

Each property is a `check_*` function over a module. The real program must pass all of them. The
sabotage tests then break the real source in one named place, require that the break was applied
exactly once, and require the matching check to go red.
"""

from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
import pathlib
import re
import stat
import sys
import tempfile
import types
import unittest
import unittest.mock
from collections.abc import Callable, Iterator

HERE = pathlib.Path(__file__).resolve().parent
PROGRAM = HERE / 'branchleft-placement-record.py'
SERVICE = HERE / 'branchleft-placement-record.service'
RECORDER_SOURCE = HERE.parent / 'apps' / 'src' / 'placement' / 'recordPlacement.ts'
CONTROLLER_SOURCE = (
    HERE.parent.parent / 'services' / 'provisioning-controller' / 'src' / 'placementReport.ts'
)

CONTAINER = '0123456789ab'
REPORT = {
    'version': 1,
    'tenants': [
        {
            'tenantId': '6f3c9a1e-2b7d-4e58-8a14-9d0c5b7e2f61',
            'slot': 'app-t1-1',
            'port': 40000,
            'uid': 30000,
        }
    ],
}


def ensure(condition: object, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def load_source(source: str, name: str = 'placement_record') -> types.ModuleType:
    module = types.ModuleType(name)
    module.__file__ = str(PROGRAM)
    sys.modules[name] = module
    exec(compile(source, str(PROGRAM), 'exec'), module.__dict__)  # noqa: S102 - the program under test
    return module


def load(path: pathlib.Path = PROGRAM) -> types.ModuleType:
    spec = importlib.util.spec_from_file_location('placement_record', path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules['placement_record'] = module
    spec.loader.exec_module(module)
    return module


FAKE_DOCKER = """#!/usr/bin/python3 -I
import json, os, sys
log = os.environ.get('FAKE_LOG') or os.path.join(os.path.dirname(os.path.abspath(__file__)), 'calls.jsonl')
mode = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'mode')).read().strip()
stdin = b'' if sys.stdin.isatty() else sys.stdin.buffer.read()
with open(log, 'a') as out:
    out.write(json.dumps({'argv': sys.argv[1:], 'env': dict(os.environ), 'stdin': stdin.decode('utf-8', 'replace')}) + '\\n')
if sys.argv[1] == 'ps':
    ids = {'one': ['%s'], 'none': [], 'two': ['%s', 'fedcba987654'], 'bad': ['not-an-id']}[mode.split(':')[0]]
    print('\\n'.join(ids))
    sys.exit(0)
sys.stderr.write('placement: done recorded=1 unchanged=0 refused=0 failed=0\\n')
sys.exit(int(mode.split(':')[1]) if ':' in mode else 0)
""" % (CONTAINER, CONTAINER)


class Rig:
    """A directory laid out as the controller's state directory, and a fake docker beside it."""

    def __init__(self, root: pathlib.Path) -> None:
        self.root = root
        self.state = root / 'state'
        self.state.mkdir(mode=0o700)
        self.report = self.state / 'placement.json'
        self.bin = root / 'bin'
        self.bin.mkdir()
        self.docker = self.bin / 'docker'
        self.docker.write_text(FAKE_DOCKER)
        self.docker.chmod(0o755)
        self.mode('one')

    def mode(self, value: str) -> None:
        (self.bin / 'mode').write_text(value)

    def write(self, data: bytes | None = None, mode: int = 0o600) -> pathlib.Path:
        payload = json.dumps(REPORT).encode() + b'\n' if data is None else data
        self.report.write_bytes(payload)
        self.report.chmod(mode)
        return self.report

    def calls(self) -> list[dict[str, object]]:
        path = self.bin / 'calls.jsonl'
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text().splitlines()]

    def run(
        self, module: types.ModuleType, owner_uid: int | None = None, argv: list[str] | None = None
    ) -> tuple[int, str]:
        cfg = module.Config(
            docker=str(self.docker),
            report=str(self.report),
            owner_uid=os.getuid() if owner_uid is None else owner_uid,
        )
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            code = module.main(argv or [], cfg)
        return code, err.getvalue()


@contextlib.contextmanager
def rig() -> Iterator[Rig]:
    with tempfile.TemporaryDirectory(prefix='placement-record-') as raw:
        yield Rig(pathlib.Path(raw))


def handed(r: Rig) -> list[dict[str, object]]:
    return [c for c in r.calls() if c['argv'][0] == 'exec']  # type: ignore[index]


# --- the properties ---------------------------------------------------------------------------


def check_hands_over_the_bytes_and_only_the_bytes(module: types.ModuleType) -> None:
    with rig() as r, unittest.mock.patch.dict(os.environ, {'DOCKER_HOST': 'tcp://elsewhere:2375'}):
        r.write()
        code, _ = r.run(module)
        ensure(code == 0, f'a fit report was not handed over (exit {code})')
        calls = r.calls()
        ensure([c['argv'][0] for c in calls] == ['ps', 'exec'], f'unexpected calls {calls}')  # type: ignore[index]
        execed = calls[1]
        ensure(
            execed['argv'] == ['exec', '-i', CONTAINER, 'node', 'dist/placement/recordMain.js'],
            f"the recorder's command is not the fixed one: {execed['argv']}",
        )
        ensure(json.loads(str(execed['stdin'])) == REPORT, 'the report was not sent whole on stdin')
        for call in calls:
            ensure(
                'app-t1-1' not in json.dumps(call['argv']) and '40000' not in json.dumps(call['argv']),
                'part of the report reached an argument',
            )
            env = call['env']
            ensure(env['PATH'] == module.CHILD_ENV['PATH'], 'the child had another PATH')  # type: ignore[index]
            ensure('DOCKER_HOST' not in env, 'the child inherited the environment')  # type: ignore[operator]


def as_owned_by(real: Callable[..., os.stat_result], uid: int) -> Callable[..., os.stat_result]:
    """A stat that answers as the real one does, with another owner (a test cannot chown)."""

    def stat_as(*args: object, **kwargs: object) -> os.stat_result:
        info = real(*args, **kwargs)
        fields = list(info)
        fields[stat.ST_UID] = uid
        return os.stat_result(fields)

    return stat_as


def check_refuses_a_file_another_user_owns(module: types.ModuleType) -> None:
    with rig() as r:
        r.write()
        # The directory is the account's; the opened file answers as another user's.
        with unittest.mock.patch.object(module.os, 'fstat', as_owned_by(os.fstat, os.getuid() + 1)):
            code, err = r.run(module)
        ensure(code == 1, f'a report owned by another user was not refused (exit {code})')
        ensure('another user' in err, f'the refusal does not say why: {err!r}')
        ensure(r.calls() == [], 'docker was run for a report that was refused')
        # And the account is whoever the program is told it is: this user's file is not another's.
        code, _ = r.run(module, owner_uid=os.getuid() + 1)
        ensure(code == 1 and r.calls() == [], 'a report was taken as the account\'s by a user who is not')


def check_refuses_a_directory_another_user_owns(module: types.ModuleType) -> None:
    with rig() as r:
        r.write()
        # The file is the account's; the directory it is in answers as another user's.
        with unittest.mock.patch.object(module.os, 'lstat', as_owned_by(os.lstat, os.getuid() + 1)):
            code, err = r.run(module)
        ensure(code == 1 and r.calls() == [], 'a report in a directory of another user was handed over')
        ensure('directory belongs to another user' in err, f'the refusal does not say why: {err!r}')


def check_refuses_a_link_a_pipe_and_a_second_name(module: types.ModuleType) -> None:
    with rig() as r:
        target = r.root / 'elsewhere.json'
        target.write_text(json.dumps(REPORT))
        target.chmod(0o600)
        os.symlink(target, r.report)
        code, _ = r.run(module)
        ensure(code == 1 and r.calls() == [], 'a symbolic link was followed')
        r.report.unlink()

        os.mkfifo(r.report, 0o600)
        code, _ = r.run(module)
        ensure(code == 1 and r.calls() == [], 'a named pipe was read or waited for')
        r.report.unlink()

        r.write()
        os.link(r.report, r.root / 'second-name')
        code, _ = r.run(module)
        ensure(code == 1 and r.calls() == [], 'a file with a second name was handed over')


def check_refuses_a_file_others_can_reach(module: types.ModuleType) -> None:
    for mode in (0o640, 0o604, 0o660, 0o666, 0o644):
        with rig() as r:
            r.write(mode=mode)
            code, _ = r.run(module)
            ensure(code == 1 and r.calls() == [], f'a report of mode {mode:o} was handed over')
    with rig() as r:
        r.write()
        r.state.chmod(0o770)
        code, _ = r.run(module)
        ensure(code == 1 and r.calls() == [], 'a report in a directory others can write was handed over')


def check_refuses_a_report_too_long_or_empty(module: types.ModuleType) -> None:
    with rig() as r:
        r.write(b'x' * (module.MAX_REPORT_BYTES + 1))
        code, _ = r.run(module)
        ensure(code == 1 and r.calls() == [], 'a report past the limit was handed over')
    with rig() as r:
        r.write(b'')
        code, _ = r.run(module)
        ensure(code == 1 and r.calls() == [], 'an empty report was handed over')
    with rig() as r:
        r.write(b'x' * module.MAX_REPORT_BYTES)
        code, _ = r.run(module)
        ensure(code == 0, 'a report exactly at the limit was refused')


def check_a_missing_report_is_not_an_error(module: types.ModuleType) -> None:
    with rig() as r:
        code, err = r.run(module)
        ensure(code == 0 and r.calls() == [], 'no report is a run with nothing to do')
        ensure('no report yet' in err, 'the journal does not say there was none')


def check_sends_nothing_unless_there_is_one_console_container(module: types.ModuleType) -> None:
    for mode in ('none', 'two', 'bad'):
        with rig() as r:
            r.write()
            r.mode(mode)
            code, _ = r.run(module)
            ensure(code == 1, f'{mode}: not a failed run')
            ensure(handed(r) == [], f'{mode}: the report was sent to a container that is not the console')


def check_a_failed_recorder_is_a_failed_run(module: types.ModuleType) -> None:
    with rig() as r:
        r.write()
        r.mode('one:1')
        code, err = r.run(module)
        ensure(code == 1 and 'the recorder exited 1' in err, 'a recorder that exited 1 was taken as done')


def check_takes_no_argument(module: types.ModuleType) -> None:
    with rig() as r:
        r.write()
        code, _ = r.run(module, argv=['/etc/passwd'])
        ensure(code == 2 and r.calls() == [], 'an argument was accepted')


CHECKS: tuple[Callable[[types.ModuleType], None], ...] = (
    check_hands_over_the_bytes_and_only_the_bytes,
    check_refuses_a_file_another_user_owns,
    check_refuses_a_directory_another_user_owns,
    check_refuses_a_link_a_pipe_and_a_second_name,
    check_refuses_a_file_others_can_reach,
    check_refuses_a_report_too_long_or_empty,
    check_a_missing_report_is_not_an_error,
    check_sends_nothing_unless_there_is_one_console_container,
    check_a_failed_recorder_is_a_failed_run,
    check_takes_no_argument,
)


class PlacementRecordTests(unittest.TestCase):
    def test_real_program_passes_every_check(self) -> None:
        module = load()
        for check in CHECKS:
            with self.subTest(check=check.__name__):
                check(module)

    def test_limit_equals_the_recorders_own(self) -> None:
        text = RECORDER_SOURCE.read_text()
        found = re.search(r'MAX_REPORT_BYTES = (\d+) \* 1024', text)
        ensure(found is not None, 'the recorder states no limit')
        assert found is not None
        ensure(load().MAX_REPORT_BYTES == int(found.group(1)) * 1024, 'the two limits differ')

    def test_path_and_account_are_the_controllers_own_state(self) -> None:
        module = load()
        ensure(module.REPORT == '/var/lib/branchleft/provisioning-controller/placement.json', 'path')
        ensure(module.ACCOUNT == 'provisioning-controller', 'account')
        ensure("'placement.json'" in CONTROLLER_SOURCE.read_text(), 'the controller writes another file name')
        service = SERVICE.read_text()
        ensure(
            'ConditionPathExists=' + module.REPORT in service and 'ExecStart=/usr/local/sbin/branchleft-placement-record' in service,
            'the unit does not run this program on this file',
        )
        ensure('User=' not in service or 'User=root' in service, 'the unit does not run as root')

    def test_the_unit_reads_the_report_and_uses_the_docker_socket_and_nothing_wider(self) -> None:
        service = SERVICE.read_text()
        ensure('RestrictAddressFamilies=AF_UNIX\n' in service, 'the unit may open network sockets')
        # The report is the controller account's file in its 0700 directory: root reads it only with
        # CAP_DAC_READ_SEARCH, and with an empty set every run fails closed (seen under systemd).
        # It is the one capability: no write, no change of owner, no signal.
        caps = re.findall(r'^CapabilityBoundingSet=(.*)$', service, re.MULTILINE)
        ensure(caps == ['CAP_DAC_READ_SEARCH'], f'the unit holds {caps}, not the one it needs')
        ensure('ProtectSystem=strict' in service, 'the file system is writable')


class SabotageTests(unittest.TestCase):
    """Break the program in one place; the matching check must notice."""

    def broken(self, old: str, new: str) -> types.ModuleType:
        source = PROGRAM.read_text()
        ensure(source.count(old) == 1, f'the sabotage target is not there exactly once: {old!r}')
        return load_source(source.replace(old, new))

    def red(self, module: types.ModuleType, check: Callable[[types.ModuleType], None]) -> None:
        with self.assertRaises(AssertionError):
            check(module)

    def test_owner_check_removed(self) -> None:
        module = self.broken('if info.st_uid != owner:', 'if False:')
        self.red(module, check_refuses_a_file_another_user_owns)

    def test_directory_owner_check_removed(self) -> None:
        module = self.broken('if parent.st_uid != owner:', 'if False:')
        self.red(module, check_refuses_a_directory_another_user_owns)

    def test_link_followed(self) -> None:
        module = self.broken('os.O_RDONLY | os.O_NOFOLLOW | ', 'os.O_RDONLY | ')
        self.red(module, check_refuses_a_link_a_pipe_and_a_second_name)

    def test_mode_check_removed(self) -> None:
        module = self.broken('if info.st_mode & OTHERS:', 'if False:')
        self.red(module, check_refuses_a_file_others_can_reach)

    def test_size_limit_removed(self) -> None:
        # Two layers (the size read from the descriptor, and the bound on the read itself): both go.
        source = PROGRAM.read_text()
        for old, new in (
            ('if info.st_size > MAX_REPORT_BYTES:', 'if False:'),
            ('if len(data) > MAX_REPORT_BYTES:', 'if False:'),
            ('while len(data) <= MAX_REPORT_BYTES:', 'while True:'),
        ):
            ensure(source.count(old) == 1, f'the sabotage target is not there exactly once: {old!r}')
            source = source.replace(old, new)
        self.red(load_source(source), check_refuses_a_report_too_long_or_empty)

    def test_report_put_in_an_argument(self) -> None:
        module = self.broken(
            "argv = [cfg.docker, 'exec', '-i', container, *RECORDER]",
            "argv = [cfg.docker, 'exec', '-i', container, *RECORDER, report.decode('utf-8', 'replace')]",
        )
        self.red(module, check_hands_over_the_bytes_and_only_the_bytes)

    def test_environment_inherited(self) -> None:
        module = self.broken('env=CHILD_ENV,', 'env=None,')
        self.red(module, check_hands_over_the_bytes_and_only_the_bytes)


if __name__ == '__main__':
    unittest.main()

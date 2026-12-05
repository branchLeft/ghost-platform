#!/usr/bin/python3 -I
# Carries each tenant's drain-sidecar health into the portal, once a minute
# (branchleft-health-collect.timer). Installed root-owned, mode 0700, at
# /usr/local/sbin/branchleft-health-collect, on ops1. See
# branchleft-health-collect.md for why it is a native program, what it runs, how it
# learns its tenants from the portal's own placement record, and the one rule that a
# colour it could not read is never written as healthy.
from __future__ import annotations

import dataclasses
import http.client
import ipaddress
import json
import os
import re
import subprocess
import sys
import time
import urllib.parse

PROG = 'branchleft-health-collect'
DOCKER = '/usr/bin/docker'

# The one container the portal's collector runs in: the owner console's, which
# already holds the database URL the collector writes with.
PROJECT_LABEL = 'com.docker.compose.project'
SERVICE_LABEL = 'com.docker.compose.service'
PROJECT = 'control-plane'
SERVICE = 'console'
PS_FORMAT = '{{.ID}}'
CONTAINER_ID = re.compile(r'[0-9a-f]{12,64}')
COLLECTOR = ('node', 'dist/collector/healthMain.js')
# The step in the same container that prints the tenants the portal places, and where.
PLACEMENT = ('node', 'dist/collector/healthTargetsMain.js')

# What the children get: no inherited environment, so no DOCKER_HOST or the like.
CHILD_ENV = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin'}

METRICS_PATH = '/metrics'
# A sidecar's text is a dozen short lines. The collector refuses a colour longer
# than this (MAX_SCRAPE_CHARS in healthReport.ts), so a longer one is not read.
MAX_BODY_BYTES = 16 * 1024
MAX_COLOURS = 2
MAX_CHILD_LOG_BYTES = 64 * 1024
USAGE_EXIT = 2

# The same shape a tenant name has (TENANT_NAME_PATTERN): a slug and nothing else.
SLUG = re.compile(r'[a-z][a-z0-9-]{1,24}[a-z0-9]')
# The same shape a placement host has (PLACEMENT_HOST_PATTERN): a short name.
HOST = re.compile(r'[a-z][a-z0-9-]{0,61}[a-z0-9]')
# A slot's sidecar for each colour, in the slot's own order: the host's base port, then
# two ports a slot (colour a, colour b), as the broker allocates a slot's colour ports.
PORTS_PER_SLOT = 2
MAX_PLACED_BYTES = 256 * 1024
MAX_PLACED = 500
HOSTS_ENV = 'HEALTH_HOSTS'
PORT_BASE_ENV = 'HEALTH_PORT_BASE'


@dataclasses.dataclass(frozen=True)
class Config:
    docker: str = DOCKER
    # Each tenant host's private address, by the short name the portal places a tenant under.
    # These are facts about hosts, which the estate fixes, not about tenants.
    hosts: tuple[tuple[str, str], ...] = ()
    # The first sidecar port on every tenant host (the slot-0 colour a).
    port_base: int = 0
    # The whole fetch of one colour, connect to last byte, so one slow colour cannot hold the minute.
    fetch_timeout_s: float = 5.0
    list_timeout_s: float = 30.0
    exec_timeout_s: float = 60.0


@dataclasses.dataclass(frozen=True)
class Target:
    host: str
    port: int


@dataclasses.dataclass(frozen=True)
class Tenant:
    slug: str
    # One entry per colour, colour a first; None where the program has no address to dial.
    colours: tuple[Target | None, ...]


@dataclasses.dataclass(frozen=True)
class Placed:
    slug: str
    host: str
    slot: int


class UsageError(Exception):
    """An argument, or a host or port the environment names, that is not usable."""


class NotRead(Exception):
    """A colour that could not be read. The message is fixed text, never what the colour sent."""


def log(message: str) -> None:
    sys.stderr.write(f'{PROG}: {message}\n')


def parse_target(address: str) -> Target:
    """`http://<private IPv4>:<port>/metrics` and nothing else: no name, no login, no query, no other scheme."""
    try:
        parts = urllib.parse.urlsplit(address)
        port = parts.port
        host = parts.hostname
    except ValueError:
        raise UsageError('a sidecar address is not a URL') from None
    if parts.scheme != 'http' or parts.username is not None or parts.password is not None:
        raise UsageError('a sidecar address must be plain http with no login')
    if parts.path != METRICS_PATH or parts.query or parts.fragment:
        raise UsageError(f'a sidecar address must end in {METRICS_PATH}, with nothing after it')
    if host is None or port is None or not 0 < port < 65536:
        raise UsageError('a sidecar address needs an address and a port')
    try:
        ip = ipaddress.IPv4Address(host)
    except ValueError:
        raise UsageError('a sidecar address must be an IPv4 address, not a name') from None
    if not ip.is_private:
        raise UsageError('a sidecar address must be a private address')
    return Target(str(ip), port)


def parse_hosts(text: str) -> tuple[tuple[str, str], ...]:
    """`<host>=<private IPv4>` pairs, separated by spaces: the estate's tenant hosts, never a tenant."""
    pairs: list[tuple[str, str]] = []
    for item in text.split():
        name, separator, address = item.partition('=')
        if not separator or HOST.fullmatch(name) is None:
            raise UsageError(f'{HOSTS_ENV} is <host>=<private IPv4 address> pairs')
        try:
            ip = ipaddress.IPv4Address(address)
        except ValueError:
            raise UsageError(f'{HOSTS_ENV} must give IPv4 addresses') from None
        if not ip.is_private:
            raise UsageError(f'{HOSTS_ENV} must give private addresses')
        pairs.append((name, str(ip)))
    if len({name for name, _ in pairs}) != len(pairs):
        raise UsageError(f'{HOSTS_ENV} names a host twice')
    return tuple(pairs)


def parse_port_base(text: str) -> int:
    if re.fullmatch(r'[0-9]{4,5}', text) is None or not 1024 <= int(text) < 65535:
        raise UsageError(f'{PORT_BASE_ENV} is a port from 1024 to 65534')
    return int(text)


def config_from_environment(environ: dict[str, str]) -> Config:
    return Config(
        hosts=parse_hosts(environ.get(HOSTS_ENV, '')),
        port_base=parse_port_base(environ.get(PORT_BASE_ENV, '')),
    )


def sidecar_address(cfg: Config, placed: Placed, colour: int) -> Target | None:
    """The sidecar of one colour of a placed tenant's slot, or None where its host has no address here.

    The port is the host's base plus two a slot, colour a then colour b. A port off the end of the range
    is a placement that cannot be read, so None, not a wrapped or clipped port."""
    address = dict(cfg.hosts).get(placed.host)
    port = cfg.port_base + placed.slot * PORTS_PER_SLOT + colour
    if address is None or not 0 < port < 65536:
        return None
    return parse_target(f'http://{address}:{port}{METRICS_PATH}')


def parse_placed(text: str) -> list[Placed]:
    """What the console container prints: `{"tenants":[{"tenant","host","slot"}]}` and nothing else."""
    try:
        document = json.loads(text)
    except ValueError:
        raise NotRead('the placement was not JSON') from None
    if not isinstance(document, dict) or set(document) != {'tenants'} or not isinstance(document['tenants'], list):
        raise NotRead('the placement was not the contract')
    entries = document['tenants']
    if len(entries) > MAX_PLACED:
        raise NotRead('the placement had too many tenants')
    placed: list[Placed] = []
    for entry in entries:
        if not isinstance(entry, dict) or set(entry) != {'tenant', 'host', 'slot'}:
            raise NotRead('a placed tenant was not the contract')
        slug, host, slot = entry['tenant'], entry['host'], entry['slot']
        if (
            not isinstance(slug, str) or SLUG.fullmatch(slug) is None
            or not isinstance(host, str) or HOST.fullmatch(host) is None
            or type(slot) is not int or not 0 <= slot < 65536
        ):
            raise NotRead('a placed tenant was not the contract')
        placed.append(Placed(slug, host, slot))
    if len({entry.slug for entry in placed}) != len(placed):
        raise NotRead('the placement named a tenant twice')
    return placed


def run(
    argv: list[str], timeout_s: float, stdin: bytes | None = None
) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(
        argv,
        input=stdin,
        stdin=subprocess.DEVNULL if stdin is None else None,
        capture_output=True,
        timeout=timeout_s,
        check=False,
        env=CHILD_ENV,
    )


def fetch(cfg: Config, target: Target) -> str:
    """One colour's sidecar text, or NotRead. No redirect is followed and no proxy is used."""
    deadline = time.monotonic() + cfg.fetch_timeout_s
    connection = http.client.HTTPConnection(target.host, target.port, timeout=cfg.fetch_timeout_s)
    try:
        connection.request('GET', METRICS_PATH, headers={'Accept': 'text/plain'})
        response = connection.getresponse()
        if response.status != 200:
            raise NotRead(f'the sidecar answered {response.status}')
        body = bytearray()
        while True:
            if time.monotonic() > deadline:
                raise NotRead('the sidecar was too slow')
            chunk = response.read(4096)
            if not chunk:
                break
            body.extend(chunk)
            if len(body) > MAX_BODY_BYTES:
                raise NotRead('the sidecar text is too long')
    except (OSError, http.client.HTTPException) as exc:
        raise NotRead(f'the sidecar could not be read: {type(exc).__name__}') from None
    finally:
        connection.close()
    try:
        return bytes(body).decode('utf-8')
    except UnicodeDecodeError:
        raise NotRead('the sidecar text is not UTF-8') from None


def find_collector_container(cfg: Config) -> str:
    """The id of the one running console container, or NotRead."""
    argv = [
        cfg.docker, 'ps', '--filter', 'status=running',
        '--filter', f'label={PROJECT_LABEL}={PROJECT}',
        '--filter', f'label={SERVICE_LABEL}={SERVICE}',
        '--format', PS_FORMAT,
    ]
    try:
        done = run(argv, cfg.list_timeout_s)
    except (OSError, subprocess.SubprocessError) as exc:
        raise NotRead(f'the console container could not be listed: {type(exc).__name__}') from None
    if done.returncode != 0:
        raise NotRead(f'docker ps exit {done.returncode}')
    ids = done.stdout.decode('utf-8', 'replace').split()
    if len(ids) != 1 or CONTAINER_ID.fullmatch(ids[0]) is None:
        raise NotRead(f'{len(ids)} running console containers, not one')
    return ids[0]


def list_placed(cfg: Config, container: str) -> list[Placed]:
    """The tenants the portal places on a host, read inside the console container; or NotRead."""
    argv = [cfg.docker, 'exec', container, *PLACEMENT]
    try:
        done = run(argv, cfg.exec_timeout_s)
    except (OSError, subprocess.SubprocessError) as exc:
        raise NotRead(f'the placement could not be read: {type(exc).__name__}') from None
    if done.returncode != 0:
        # The step's own line (an error name, never a connection detail) goes to the journal.
        sys.stderr.write(done.stderr[:MAX_CHILD_LOG_BYTES].decode('utf-8', 'replace'))
        raise NotRead(f'the placement step exited {done.returncode}')
    if len(done.stdout) > MAX_PLACED_BYTES:
        raise NotRead('the placement is too long')
    try:
        return parse_placed(done.stdout.decode('utf-8'))
    except UnicodeDecodeError:
        raise NotRead('the placement is not UTF-8') from None


def read_tenant(cfg: Config, tenant: Tenant) -> tuple[list[str | None], bool]:
    """One entry per colour, None where it was not read, and whether every colour was read."""
    scrapes: list[str | None] = []
    complete = True
    for colour, target in zip('ab', tenant.colours):
        try:
            if target is None:
                raise NotRead('no address for its host or slot')
            scrapes.append(fetch(cfg, target))
        except NotRead as exc:
            # The collector writes this tenant as unknown: the colour that did answer is
            # not enough to say which colour serves.
            log(f'{tenant.slug}: colour {colour} not read: {exc}')
            scrapes.append(None)
            complete = False
    return scrapes, complete


def hand_over(cfg: Config, container: str, report: bytes) -> bool:
    """Pipes the report to the collector inside the console container. True when it exited 0."""
    argv = [cfg.docker, 'exec', '-i', container, *COLLECTOR]
    try:
        done = run(argv, cfg.exec_timeout_s, stdin=report)
    except (OSError, subprocess.SubprocessError) as exc:
        log(f'the collector did not run: {type(exc).__name__}')
        return False
    # The collector's own lines (one per tenant, no scrape, version or id) are the run log.
    sys.stderr.write(done.stderr[:MAX_CHILD_LOG_BYTES].decode('utf-8', 'replace'))
    if done.returncode != 0:
        log(f'the collector exited {done.returncode}')
        return False
    return True


def main(argv: list[str], cfg: Config | None = None) -> int:
    if argv:
        # Nothing per tenant is typed: the tenants are the portal's own record.
        log('usage: branchleft-health-collect (no arguments: the tenants are read from the portal)')
        return USAGE_EXIT
    if cfg is None:
        try:
            cfg = config_from_environment(dict(os.environ))
        except UsageError as exc:
            log(str(exc))
            return USAGE_EXIT

    # The console container is found first: the placement is read inside it, and so is the write.
    try:
        container = find_collector_container(cfg)
        placed = list_placed(cfg, container)
    except NotRead as exc:
        log(f'nothing written: {exc}')
        return 1
    if not placed:
        log('the portal places no tenant on a host: nothing to read')
        return 0

    # A colour that cannot be read is still reported, as null, so the portal's old reading
    # of that tenant is replaced with unknown rather than left to read as healthy.
    ok = True
    entries: list[dict[str, object]] = []
    for entry in placed:
        tenant = Tenant(entry.slug, tuple(sidecar_address(cfg, entry, colour) for colour in range(PORTS_PER_SLOT)))
        scrapes, complete = read_tenant(cfg, tenant)
        ok = ok and complete
        entries.append({'tenant': tenant.slug, 'scrapes': scrapes})
    report = json.dumps({'tenants': entries}).encode('utf-8')
    return 0 if hand_over(cfg, container, report) and ok else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))

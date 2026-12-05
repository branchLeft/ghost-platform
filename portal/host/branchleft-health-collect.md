# branchleft-health-collect.py

## Overview

Carries each tenant's colour health into the portal, once a minute.
Installed on ops1 as `/usr/local/sbin/branchleft-health-collect` (root-owned,
mode `0700`) and run by `branchleft-health-collect.timer` through
`branchleft-health-collect.service`. The installed file is this program's
source, run through its shebang `#!/usr/bin/python3 -I`.

It is the native half of the health collector. The other half is the portal's
`dist/collector/healthMain.js` (built from
`portal/apps/src/collector/healthMain.ts`), which checks the report and calls
`OwnerDb.recordReading`. They are two programs for the reason the support-access
pair is (see `branchleft-support-access-collect.md`): ops1's `DOCKER-USER`
policy drops every packet a container forwards to the estate subnet, so only a
host process can fetch from a tenant host, and the control-plane database
publishes no port, so only the container can write to it. This program asks
each colour's health check and hands the answers over with `docker exec -i` to
the console container, where the database URL file already is. No new
credential, route or port.

A health answer names no tenant, so the tenant is the portal's own record of
where it places each one, never something a host said about itself and never
something typed on ops1. Nothing about a tenant is configured here: a tenant the
portal places is read on the next run, and one it stops placing is not.

## What it does

1. Takes no argument: a tenant is never named to it. Any argument stops the run,
   exit `2`. It reads one setting from its environment, about hosts and not about
   a tenant: `HEALTH_HOSTS`, the estate's tenant hosts as `<host>=<private IPv4>`
   pairs separated by spaces (a host's short name is the one the portal places a
   tenant under). A public or non-IPv4 address, a malformed pair or a name twice
   stops the run, exit `2`, before anything is run. No host at all is allowed:
   every tenant then reads as `unknown`.
2. Finds the one running container of the Compose project `control-plane` and
   the service `console`, with `docker ps`. Not exactly one is a failed run with
   nothing written.
3. Reads the placement in that container: `docker exec <id> node
   dist/collector/healthTargetsMain.js`, which prints
   `{"tenants":[{"tenant":"<slug>","host":"<host>","port":<n>}]}` for each real
   tenant that has a name, a host and a claimed port in the portal's register
   (`OwnerDb.listPlacedTenants`), and nothing else. A step that fails, prints more
   than 256 KiB, or prints anything but that shape (an extra or missing key, a
   slug or host that is not one, a port that is not a whole number from 1024 to
   65535, a tenant twice, more than 500 tenants) fails the run with nothing
   written. No tenant placed is a run that has nothing to read and exits `0`.
4. Derives each tenant's two checks from its host and port. `port` is
   `tenant_register.app_host_port`, the first of the three ports the tenant's app
   host claimed for it when it was onboarded: the claim line of
   `tenant_entry` is `port_a=<p> port_b=<p+1> port_health=<p+2>`. Colour `a`
   serves at `p`, colour `b` at `p+1`, and one health router answers for both at
   `p+2`. The router listens on the host's private address (from
   `HEALTH_HOSTS`), answers `GET /healthz` and `GET /metrics` and no other path, and chooses the colour from the
   `X-Colour-Upstream` header, whose value is that colour's own upstream,
   `<host address>:<p>` or `<host address>:<p+1>`. The three offsets are held equal
   to a copy of the claim line by `test_health_collect.py`. A tenant whose host
   has no address here, or whose health port would be past 65535, has no check
   for either colour: it is handed over as unread, never skipped and never
   guessed.
5. Asks each colour with one `GET /healthz`, naming that colour. No redirect is
   followed and no proxy is used. `200` is `serving`, `503` is `not-serving`
   (drained, or not ready: the router does not say which), and any other status,
   a refused or dropped connection, or no answer within 5 seconds is not read.
   The body is never read.
6. When both colours were asked, asks each for its version with one
   `GET /metrics`, naming that colour the same way. The router relays the
   colour's own drain-sidecar text unchanged (see `health_router.md`, "The
   metrics path"), so the one health port carries both and nothing else is
   opened. Only a `200` is a text. It is read whole within 5 seconds in total
   (a router that drips is cut off) and within 16 KiB, the portal's own limit
   (`MAX_SCRAPE_CHARS`, which a test holds equal to this program's): a longer text
   is refused, never cut, and so is one that is not UTF-8. A tenant is handed
   over with its texts only when both colours' texts were read; one colour's text
   is never handed over alone.
7. Builds one report for the whole run and runs `docker exec -i <id> node
   dist/collector/healthMain.js` with it on standard input and an environment of
   `PATH` alone, limited to 60 seconds. The collector's own lines (one per
   tenant: recorded and whether it was read, or left out and why; never an id)
   go to the journal.

The report is JSON, one entry per tenant, with one of two forms. When both texts
were read: `{"tenants":[{"tenant":"<slug>","scrapes":["<text a>","<text b>"]}]}`,
colour a first. Otherwise: `{"tenants":[{"tenant":"<slug>","colours":["serving","not-serving"]}]}`,
one state per colour in order, `null` for a colour that could not be asked.

It runs nothing else: the only calls are `docker ps` and the two `docker exec`.
It reads no file, writes none, and holds no credential. The placement is read
by the console container's own login, which already holds the database URL and
which the collector already writes with, so no credential, route or port is
added; the read is the three columns above and no more.

## What the portal records

The collector (`healthMain.ts`) writes one reading for each tenant, from the
form its report entry has.

With the colours' texts (`OwnerDb.recordReading`): the undrained colour's
`reportedVersion` and `versionMatch` are the tenant's, a drained colour's are
never used, and with none or more than one undrained colour the reading is
`unknown`. The mismatch date, `mismatchSince`, is the first reading of a
continuing mismatch: a matching reading clears it, a mismatching one keeps the
earlier date, and a reading that cannot tell leaves it as it was.

With the states alone (`OwnerDb.recordColours`): exactly one colour `serving`,
with both asked, is `healthy`; anything else is `unknown`, which no page can
mistake for health (no colour serving, both serving, or a colour not asked). That
reading carries no version and no version match, so a tenant read this way shows
healthy with no version, and its mismatch date is left as it was.

The texts are preferred because they carry the version. A tenant whose texts could
not be read, with both colours' health asked, falls back to the states: a router
that does not serve `/metrics` yet (404), a colour whose sidecar is down for the
text alone, or a text that is too long, not UTF-8 or too slow. The run says which
colour's version was not read and why, and it is not a failed run: the health was
read, and the tenant reads as it did before the version existed. A tenant with a
colour whose health was not asked is never asked for texts: it is `unknown`.

## When a colour cannot be asked

A colour that does not answer, answers anything but `200` or `503`, or is too
slow is reported as `null`, and the tenant is still handed over. The collector
then writes the tenant as `unknown`, replacing the last reading. The colour that
did answer is not used alone: with one colour unasked the program cannot say the
other is the only one serving. So a stopped router, a down host or a
half-finished cutover reads as `unknown`, never as the last good reading and
never as healthy. The run says which colour was not read, and exits `1` at the
end.

A run that cannot reach the console container, or cannot read the placement,
writes nothing, and the old readings stay as they were; the unit fails, which is
what shows it.

## Exit status

`0` when every colour was asked and the hand-over exited `0`, or when no tenant is
placed. `1` when any colour was not asked, or the container was not found, or the
placement could not be read, or the collector failed. `2` for an argument, or an
unusable setting, with nothing run.

## Service hardening

The service runs as root, as the Docker socket needs, but with little else. The
program writes no file, so the whole file system is read-only
(`ProtectSystem=strict`, no `ReadWritePaths`) and the capability bounding set is
empty: root still opens the socket as the user that owns it. Only unix sockets
(the Docker socket), IPv4 and IPv6 (each tenant host's health router) are
allowed. Home directories are an empty `tmpfs`, not hidden: the docker client
reads `~/.docker/config.json`, and an empty home answers "not found", which is
silent, where a hidden one answers "permission denied" and a warning on every
call. `test_health_collect.py` holds each directive. If a run ever fails with a
refused call or a killed process, the journal names it, and the fix is to widen
that one directive in the unit and in the test together.

## Delivery

Not delivered by this change. The host role must install the program, the
service and the timer on ops1, write `/etc/branchleft/health-collect.env` with
the one line `HEALTH_HOSTS=<host>=<address> ...`, and enable the timer. The line
names no tenant: it is a fact about the estate's tenant hosts, so a new tenant
adds nothing to it, and the portal's own approval is the only step a tenant
needs. A tenant host's health router must also be reachable from ops1 over the
estate subnet at that address, on the tenant's health port (`app_host_port + 2`).
A demo slot's router listens on loopback and its sidecars on unix sockets, so a
demo is not read here: it is never a real tenant in the register. That is a
separate gated apply.

The version needs the router that serves `/metrics` too: a slot's router is
`demo-host/provision/health_router.py`, and the copy the host role installs
(`shared-infra`, `demo1_build/files/ghost-platform/...`) must be re-vendored
for it. Until a host runs that router, its tenants read healthy with no version,
as above.

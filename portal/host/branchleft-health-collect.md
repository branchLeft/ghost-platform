# branchleft-health-collect.py

## Overview

Carries each tenant's drain-sidecar health into the portal, once a minute.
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
publishes no port, so only the container can write to it. This program fetches
and hands the text over with `docker exec -i` to the console container, where
the database URL file already is. No new credential, route or port.

A sidecar's text names no tenant, so the tenant is the portal's own record of
where it places each one, never something a host said about itself and never
something typed on ops1. Nothing about a tenant is configured here: a tenant the
portal places is read on the next run, and one it stops placing is not.

## What it does

1. Takes no argument: a tenant is never named to it. Any argument stops the run,
   exit `2`. It reads two settings from its environment, both about hosts and
   neither about a tenant: `HEALTH_HOSTS`, the estate's tenant hosts as
   `<host>=<private IPv4>` pairs separated by spaces (a host's short name is the
   one the portal places a tenant under), and `HEALTH_PORT_BASE`, the first
   sidecar port on a tenant host. A public or non-IPv4 address, a name twice, a
   port below 1024 or above 65534, or a missing `HEALTH_PORT_BASE` stops the run,
   exit `2`, before anything is run. No host at all is allowed: every tenant then
   reads as `unknown`.
2. Finds the one running container of the Compose project `control-plane` and
   the service `console`, with `docker ps`. Not exactly one is a failed run with
   nothing written.
3. Reads the placement in that container: `docker exec <id> node
   dist/collector/healthTargetsMain.js`, which prints
   `{"tenants":[{"tenant":"<slug>","host":"<host>","slot":<n>}]}` for each real
   tenant that has a name, a host and a slot in the portal's register
   (`OwnerDb.listPlacedTenants`), and nothing else. A step that fails, prints more
   than 256 KiB, or prints anything but that shape (an extra or missing key, a
   slug or host that is not one, a slot that is not a whole number from 0, a
   tenant twice, more than 500 tenants) fails the run with nothing written. No
   tenant placed is a run that has nothing to read and exits `0`.
4. Derives each tenant's two sidecar addresses from its host and slot: the
   host's address from `HEALTH_HOSTS`, and the port `HEALTH_PORT_BASE + 2 x slot`
   for colour `a` and one more for colour `b`, the way the broker allocates a
   slot's colour ports. Each is `http://<private IPv4>:<port>/metrics`. A tenant
   whose host has no address here, or whose port would be past 65535, has no
   address for either colour: it is handed over as unread, never skipped and
   never guessed.
5. Fetches each colour with one `GET`. No redirect is followed and no proxy is
   used. The status must be `200`, the text at most 16 KiB and UTF-8, and the
   whole fetch at most 5 seconds.
6. Builds one report for the whole run and runs `docker exec -i <id> node
   dist/collector/healthMain.js` with it on standard input and an environment of
   `PATH` alone, limited to 60 seconds. The collector's own lines (one per
   tenant: recorded and whether it was read, or left out and why; never a
   scrape, a version or an id) go to the journal.

The report is JSON: `{"tenants":[{"tenant":"<slug>","scrapes":["<text>",null]}]}`,
one scrape per colour in order.

It runs nothing else: the only calls are `docker ps` and the two `docker exec`.
It reads no file, writes none, and holds no credential. The placement is read
by the console container's own login, which already holds the database URL and
which the collector already writes with, so no credential, route or port is
added; the read is the three columns above and no more.

## When a colour cannot be read

A colour that does not answer, answers anything but `200`, sends too much,
sends text that is not UTF-8, or is too slow is reported as `null`, and the
tenant is still handed over. The collector then writes the tenant as `unknown`
with no scrape at all, replacing the last reading. The colour that did answer
is not used alone: which colour serves is the question, and with one colour
unread the program cannot say the other is the only undrained one. So a stopped
sidecar, a down host or a half-finished cutover reads as `unknown`, never as the
last good reading and never as healthy. The run says which colour was not read,
and exits `1` at the end.

A run that cannot reach the console container, or cannot read the placement,
writes nothing, and the old readings stay as they were; the unit fails, which is
what shows it.

## Exit status

`0` when every colour was read and the hand-over exited `0`, or when no tenant is
placed. `1` when any colour was not read, or the container was not found, or the
placement could not be read, or the collector failed. `2` for an argument, or a
missing or unusable setting, with nothing run.

## Delivery

Not delivered by this change. The host role must install the program, the
service and the timer on ops1, write `/etc/branchleft/health-collect.env` with
the two lines `HEALTH_HOSTS=<host>=<address> ...` and `HEALTH_PORT_BASE=<port>`,
and enable the timer. Neither line names a tenant: they are facts about the
estate's tenant hosts, so a new tenant adds nothing to either, and the portal's
own approval is the only step a tenant needs. The sidecars' `/metrics` must also
be reachable from ops1 over the estate subnet, on the port this program derives:
a demo slot's sidecar answers on a unix socket in a directory only the slot's
health router can enter, so a private address for it is a host change that is
separate work (a demo slot is not read here: it is never a real tenant in the
register). A tenant host that runs its sidecars with the derived TCP ports is
reachable as it is. That is a separate gated apply.

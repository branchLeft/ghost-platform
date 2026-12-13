# branchleft-placement-record.py

## Overview

Hands the provisioning controller's placement report to the portal's recorder. Installed on ops1 as
`/usr/local/sbin/branchleft-placement-record` (root-owned, mode `0700`) and run by
`branchleft-placement-record.service`, which `branchleft-placement-record.path` starts when the report
changes and `branchleft-placement-record.timer` starts every five minutes as the retry. The installed
file is this program's source, run through its shebang `#!/usr/bin/python3 -I`.

It is the native half of the placement recorder. The other half is the portal's
`dist/placement/recordMain.js` (built from `portal/apps/src/placement/recordMain.ts`), which parses the
report strictly and calls `OwnerDb.recordClaim`. They are two programs for the reason the health pair
is (see `branchleft-health-collect.md`): the report is a file only a host process can read, and the
database is reachable only from the console container, which already holds its URL. This program hands
the file's bytes over with `docker exec -i`. No new credential, route or port, and the controller never
gets a database login.

## What it checks, and why

The report is written by the provisioning controller's account from what an app host answered. It is
data, and it is read as data:

1. Takes no argument. Any argument stops the run, exit `2`: nothing is named to it.
2. Judges the directory first, by `lstat`: it must be a directory, owned by the controller's account
   (`provisioning-controller`, looked up by name) and not writable by group or others, so the file in
   it cannot be swapped.
3. Opens the report without following a link and without waiting for a peer (`O_NOFOLLOW`,
   `O_NONBLOCK`), then judges the open descriptor, not the path: a regular file, owned by the account,
   with no group or other permission, one link, not empty and at most 64 KiB (the recorder's own limit,
   which a test holds equal). Anything else is refused, exit `1`, and nothing is run.
4. A missing report (or directory) is not an error: the run says there is none and exits `0`.
5. Finds the one running container of the Compose project `control-plane` and the service `console` with
   `docker ps`. Not exactly one is a failed run with nothing sent.
6. Runs `docker exec -i <id> node dist/placement/recordMain.js` with the file's bytes on standard input
   and an environment of `PATH` alone, limited to 60 seconds. No part of the report is an argument, an
   environment value, a path or a command. The recorder's own lines (counts and fixed codes) go to the
   journal.

The unit runs as root with one capability, `CAP_DAC_READ_SEARCH`, and no other: the report is the
controller account's 0600 file in its 0700 directory, and root with an empty capability set is refused
by those modes (every run failed closed, seen under systemd before the capability was added). The
rest of the sandbox was run under real systemd with the program and a stand-in for the Docker client
that connects to a root-owned 0660 socket: read-only file system, empty home, `AF_UNIX` only and the
system call filter all allow the run; the path unit starts a run when the report is replaced by a rename.

## What the recorder may do with it

It fills a port and uid the register holds none for, for a tenant the register already places on that
slot, and for nothing else. It never creates, moves or removes a placement, never changes a value it
has recorded, and refuses (exit `1`, which fails the unit) a report whose value differs from the
recorded one: a host that now says something else is for a person to look at. See
`portal/data/README.md`, "A claim is recorded".

## Exit status

`0` when there was no report, or the recorder exited `0`. `1` when the report was refused, the container
was not found, or the recorder failed or refused something. `2` for an argument.

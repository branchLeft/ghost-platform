# test_health_collect.py

Tests `branchleft-health-collect.py` with real local HTTP servers for the
sidecars, laid out on the ports the program derives from a slot, and one
stand-in `docker` executable that logs every call, its environment and its
standard input, and answers the placement step with a placement the test chooses.
Run with `python3 -m unittest discover -s portal/host -p 'test_*.py'`.

- A clean run: one `docker ps`, then one `docker exec <id> node
  dist/collector/healthTargetsMain.js` (the placement, nothing else on its
  command line), then one `docker exec -i <id> node dist/collector/healthMain.js`
  for the whole run, one report with every colour's text in order as it came,
  from the slot's own two ports.
- The tenants are the placement of each run: a tenant the portal places next is
  in the next report with no other step, and one it no longer places is not.
- A colour that answers 500 or 404, is not at the metrics path, sends more than
  16 KiB, is silent or dripping past the limit, sends text that is not UTF-8, or
  is not listening is reported as `null`, the tenant is still handed over, and
  the run exits `1`.
- A whole estate that is down still hands over a report of `null`s, so the
  portal's old readings are replaced rather than left to read as healthy.
- A tenant on a host the program has no address for, or on a slot whose port is
  off the end of the range, is handed over as unread, not skipped and not
  guessed; its neighbour that can be addressed is still read.
- No tenant placed hands nothing over and is not a failure.
- No console container, two, a malformed id or a failing `docker ps` hands
  nothing over and runs nothing in a container that was not found. A collector
  that exits non-zero fails the run.
- A placement that is not the contract (not JSON, a list, an extra or missing
  key, a slug or host that is not one, a host that is an address, a slot that is
  a string, a fraction, a boolean or negative, a tenant twice, more than 500
  tenants), a placement step that fails (even one that still printed a valid
  placement), one that prints too much, or one that prints text that is not UTF-8
  hands nothing over and fails the run.
- The children get `PATH` alone.
- No tenant can be typed: any argument is a usage error that runs nothing.
  `HEALTH_HOSTS` takes only `<host>=<private IPv4>` pairs (a public address, a
  name, IPv6, a port, an empty side, a bad host name or a host twice are
  refused) and `HEALTH_PORT_BASE` only a port from 1024 to 65534; a missing or
  unusable one stops the run, exit `2`, before anything is run.
- The two systemd units: a oneshot that runs the program with no argument and
  names no tenant, a 60 second timer that does not replay a missed run.
- Sabotage: the real source is broken in one named place and the matching check
  must go red (an unread colour left out of the report, a tenant that could not
  be read skipped, nothing handed over, success reported with an unread colour,
  no status check, no size cap, no deadline, any number of containers, a failed
  collector forgotten, the environment passed on, a public host taken, a tenant
  taken on the command line, the tenants read from nowhere, a placement read once
  and remembered, every slot on one port, an address guessed for an unknown host,
  a port wrapped off the end of the range, any placement taken, a failed
  placement step forgotten). Each break must apply to exactly one place.

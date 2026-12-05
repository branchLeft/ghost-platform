# test_health_collect.py

Tests `branchleft-health-collect.py` with real local HTTP servers for the health
routers, laid out on the ports a tenant's app host claims (the tenant's port, one
above, and the router at two above), and one stand-in `docker` executable that
logs every call, its environment and its standard input, and answers the
placement step with a placement the test chooses. Run with
`python3 -m unittest discover -s portal/host -p 'test_*.py'`.

- A clean run: one `docker ps`, then one `docker exec <id> node
  dist/collector/healthTargetsMain.js` (the placement, nothing else on its
  command line), then one `docker exec -i <id> node dist/collector/healthMain.js`
  for the whole run. Each colour is asked once, `GET /healthz` at the tenant's
  port plus two, naming its own upstream in `X-Colour-Upstream`; the report has
  `serving` for 200 and `not-serving` for 503, colour a first. A router that
  does not serve `/metrics` (404) leaves the report as those states.
- The version: with both colours asked, each is asked `GET /metrics`, naming its
  own upstream, after its health. When both texts arrive the tenant is handed
  over as `scrapes`, each colour's text whole and colour a first, with no states
  beside it. A text arrives only as a `200`, whole, within 16 KiB (a text at the
  limit is read, one byte over is refused, never cut), as UTF-8, and within the
  total deadline (a router that drips is cut off). A tenant whose texts cannot
  all be read (a 404, 500, 503, 204 or a redirect, a dropped connection, a slow
  or too long or non-UTF-8 text, on either colour) is handed over by its states,
  never from one colour's text, is not a failed run, and the journal says the
  version was not read. A tenant with a colour whose health was not asked is
  never asked for texts. The 16 KiB equals the portal's `MAX_SCRAPE_CHARS`
  (`portal/apps/src/collector/healthReport.ts`), broken at each copy.
- The whole chain: the real health router (`demo-host/provision/health_router.py`)
  in front of fake sidecars on unix sockets, in front of the real program; what
  each sidecar printed is what the report carries.
- The tenants are the placement of each run: a tenant the portal places next is
  in the next report with no other step, and one it no longer places is not.
- A colour that answers 500, 404, 204, 429 or a redirect, is silent past the
  limit, or drops the connection is reported as `null`, the tenant is still
  handed over, and the run exits `1`. A router that is not listening reads
  `null`, `null`.
- Only the status counts: a long body on a 200 is still just serving.
- A whole estate that is down still hands over a report of `null`s, so the
  portal's old readings are replaced rather than left to read as healthy.
- A tenant on a host the program has no address for, or whose health port would
  be past 65535, is handed over as unread, not skipped and not guessed; its
  neighbour that can be addressed is still read, and the last port that fits is
  asked.
- No tenant placed hands nothing over and is not a failure.
- No console container, two, a malformed id or a failing `docker ps` hands
  nothing over and runs nothing in a container that was not found. A collector
  that exits non-zero fails the run.
- A placement that is not the contract (not JSON, a list, an extra or missing
  key, the old `slot` key, a slug or host that is not one, a host that is an
  address, a port that is a string, a fraction, a boolean or outside 1024 to
  65535, a tenant twice, more than 500 tenants), a placement step that fails
  (even one that still printed a valid placement), one that prints too much, or
  one that prints text that is not UTF-8 hands nothing over and fails the run.
- The children get `PATH` alone.
- No tenant can be typed: any argument is a usage error that runs nothing.
  `HEALTH_HOSTS` takes only `<host>=<private IPv4>` pairs (a public address, a
  name, IPv6, a port, an empty side, a bad host name or a host twice are
  refused); an unusable one stops the run, exit `2`. No port base or per-slot
  rule exists.
- The port offsets (colour a at 0, colour b at 1, the health port at 2) equal the
  tenant-entry claim line, `port_a=<p> port_b=<p+1> port_health=<p+2>`, kept in
  `tenant_entry_claim.txt`: the one line, copied from the host's onboarding
  program (`ansible/roles/tenant_entry` in `shared-infra`, `step_claim`). The
  invariant has two copies, so it is broken at each: the program's offsets, and
  the claim line.
- The two systemd units: a oneshot that runs the program with no argument and
  names no tenant, a 60 second timer that does not replay a missed run.
- The service's hardening: the file system read-only with no writable path, empty
  home directories (so the docker client finds no config rather than being
  refused it), private devices, the kernel tunables, modules, log and control
  groups protected, only unix, IPv4 and IPv6 sockets, an empty capability bounding
  set, no personality change or namespaces, and the `@system-service` call filter;
  and what must stay open for the program: the network and the Docker socket (no
  private network, no hidden path, still root). The real unit is broken in each
  place in turn and the check goes red.
- Sabotage: the real source is broken in one named place and the matching check
  must go red (an unread colour left out of the report, a tenant that could not
  be read skipped, nothing handed over, success reported with an unread colour,
  any status taken as an answer, the body read, no timeout, any number of
  containers, a failed collector forgotten, the environment passed on, a public
  host taken, a tenant taken on the command line, the tenants read from nowhere,
  a placement read once and remembered, the colour left out of the check or named
  twice, the wrong health port, the offsets drifting from the claim line at
  either copy, an address guessed for an unknown host, a port that fits refused,
  any placement taken, a failed placement step forgotten, the texts never sent,
  the colour not named on `/metrics`, colour a asked twice, any status taken for a
  text, one colour's text sent alone, a failed run for a version not read, texts
  asked of a tenant that was not read, a long text cut, a text at the limit
  refused, a drip let to hold the run, the text limit drifting from the portal's).
  Each break must apply to exactly one place.

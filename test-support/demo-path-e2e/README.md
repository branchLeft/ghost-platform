# demo-path-e2e

The demo path, driven as a prospect would drive it, as one run in CI. The run
is a list of stages in the order a prospect meets them; each ends `passed`,
`failed`, `not_run` or `pending`, and the verdict is read from that list.

```text
python3 -m demo_path_e2e run --gate-image demo-gate:ci --report report.json
python3 -m demo_path_e2e prove-sabotage --gate-image demo-gate:ci --report-dir reports
python3 -m demo_path_e2e summary report.json
python3 -m demo_path_e2e stages
```

Run from this directory. `.github/workflows/demo-path-e2e.yml` runs the first
two on every change to what they read, builds the gate image first, and shows
the summary and uploads the JSON reports, so the result is read from the
workflow run.

## Against public names

`run --base-url <origin>` drives the same stages against one public origin
(`LiveEdge` in `demo_path_e2e/edge.py`) instead of the containers. The stage
code is unchanged. The run needs the slot's current passphrase
(`--passphrase-file`) and lease (`--lease`); it does not issue or recycle a
tenancy, so `recycle` is red in a live run until the broker drives it. No host
name is in the repository: the origin is an input only.

## The environment

A test environment that exists only for the run, as containers on the machine
that runs it. Nothing here reaches a public slot, a host or a credential.

- The stand-in colours (`scripts/demo-edge-proof/sim.mjs`) own a network
  namespace; the gate and Caddy join it, as the edge, gate and colours share one
  on the demo host.
- The gate is the real image, reading the slots file and the lease directory in
  the shapes the broker writes them.
- Caddy loads the Caddyfile that `demo-host/provision/render_demo_site.py`
  renders for a gated slot, the production block with a local certificate
  authority in place of the DNS-01 wildcard. The visitor trusts that authority
  and checks the certificate; verification is never switched off.

Until the broker's reconcile and the lifecycle worker run inside it, the
environment plays the broker's two writes: the slot's passphrase hash and its
lease record. It also plays the portal's arrival key pair (the gate gets the
public half; the private half signs each arrival link, in the gate's image) and
the mail path's readiness proof, written only when the mail probe works. The
edge writes its access log to the run's own directory, which the scanner reads.

## The stages

| Stage           | State     | What it holds, or what is missing                                         |
| --------------- | --------- | ------------------------------------------------------------------------- |
| `landing`       | built     | a stranger with no cookie is served the start page, which links to the form |
| `front-door`    | pending   | no form takes a stranger's details yet                                    |
| `provisioning`  | pending   | the lifecycle worker that runs a claim to a live slot is not built        |
| `arrival`       | built     | the emailed link is single use, refused while the mail path is down, and becomes a gate session; the edge log holds no passphrase |
| `admin-sign-in` | pending   | the environment has no real Ghost behind the gate (its colours are stand-ins), so no owner signs in here |
| `gated-read`    | built     | a stranger is refused everywhere; the right passphrase reads the slot     |
| `extension`     | pending   | no extension request exists yet                                           |
| `expiry`        | pending   | no reaper drives expiry yet                                               |
| `recycle`       | built     | the next tenancy gets the slot; the last one's cookie and passphrase fail, and no slot residue or unsent mail of it remains |

A pending stage is listed in every report, so a green run is a green slice and
never the whole path. `run --require-complete` fails while any stage is pending;
the workflow switches it on when the last stage is built.

## The control case

`prove-sabotage` breaks each built stage in turn, in the real environment, and
requires the run to be red at that stage and at no other: every built stage
before it passed, it failed, and every built stage after it was not run.

| Sabotage                      | What is broken                                                  |
| ----------------------------- | --------------------------------------------------------------- |
| `gated-read:wrong-hash`       | the slot's hash on file is not the issued passphrase's          |
| `landing:landing-not-served`  | the edge's landing route matches a path nobody requests         |
| `gated-read:exempt-ghost`     | the edge proxies `/ghost/*` straight to a colour, outside gate  |
| `recycle:hash-not-rotated`    | a recycle writes the next lease and keeps the last tenancy hash |
| `recycle:residue`             | a recycle leaves one file of the previous tenancy in a colour's volume |
| `recycle:mail-kept`           | a recycle does not purge the outgoing lease's unsent mail |
| `arrival:token-reusable`      | the spent link's ledger record is dropped, so the link is admitted again |
| `arrival:passphrase-in-url`   | the emailed arrival link carries the passphrase as a query parameter |
| `arrival:mail-broken`         | the mail path is down, yet the readiness proof is still written and the page says ready |

The recycle's residue and mail checks are stand-ins at the seam, not the
production effects. The environment plants the first tenancy's footprint (a site
in each colour's volume, one unsent message for its lease) because the stand-in
colours write nothing, and the recycle clears it. The real wipe is the broker's
`branchleft-slot reset` and the real purge is `mailgun-shim`'s `purge-lease`;
neither runs here. Not built: the hostname check. The environment has one
hostname for the slot, so an old hostname that must answer nothing cannot be told
apart from the next tenancy's; it needs a second hostname per tenancy.

`test_registry.py` fails unless every built stage has a sabotage and every
sabotage names a built stage, so a stage cannot be added without its control.

## Adding a stage

Give its entry in `demo_path_e2e/stages.py` a `run`, add the sabotage that
breaks it in the real environment to `sabotage.py` and `environment.py`, and
move its row above to built. The unit tests drive every built stage against an
in-memory edge (`test_support.py`) and show each fault red there before the
real environment is asked.

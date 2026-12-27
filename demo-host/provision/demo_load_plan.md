# demo_load: the demo load plan

## What it is

`demo_load.py` is the one load plan for a demo slot's public landing page, and
the script that drives it. The tool is this script itself, standard library
only (`urllib`): one GET at a time, paced by a sleep. No
vendor tool, no new dependency, no spend.

The script sends nothing unless `--send` is given. Without it, it prints the
plan and exits 0. The run itself is not part of this change; it is a later,
separately approved step, against the demo host only.

## The figures

| Figure | Planned | Hard cap in the script | Reason |
|---|---|---|---|
| Request rate | 2 requests a second to one slot | 4 a second (`MAX_RATE_PER_SECOND`) | One slot has 1.0 CPU (`services/broker/src/slot0Descriptor.ts`, `caps.cpus`). Two requests a second leaves headroom on one core for the slot's own work. Decided: 2 a second. Not verified here: Ghost's CPU cost per page; the run measures it. |
| Duration | 120 seconds | 300 seconds (`MAX_DURATION_SECONDS`) | Long enough for 240 requests, a sample the p95 can rest on. Decided. |
| Requests | 240 (rate times duration) | none; follows from the two above | Derived, not chosen. |
| Pass mark, p95 latency | 1000 ms or less | none | Decided: a visitor's first page should not feel stalled. Not verified here: a measured baseline on demo1. |
| Pass mark, errors | 0.5% or less of requests | none | Decided: one failed page in 200 is a fault to read, not noise. |
| Stop | 10 failures in a row | `MAX_CONSECUTIVE_ERRORS` | Stops the run early instead of hammering a slot that is down. Decided. |
| Per-request timeout | 10 seconds | `REQUEST_TIMEOUT_SECONDS` | Decided. |

Aggregate across the demo: the five admitted places (`ADMITTED_DEMOS = 5`,
`portal/data/src/demoStates.ts`) at the planned rate would be 12 requests a
second. The run is one slot at a time, so no run reaches that figure. Not
verified here: the demo host's own core count and memory; nothing on main names
them.

## The host's limits this plan stays under

- **Seven slot layout, two colours each.** `demo-host/provision/render_slot_sudoers.py`
  (`SLOT_NAMES`, `range(7)`). Six are offered (see above).
- **Per-slot CPU: 1.0, pids 256, nofile 4096.** `services/broker/src/slot0Descriptor.ts`
  (`caps`).
- **Per-slot memory: 640 MiB.** `render-core/src/runtime.ts`: the RSS budget
  (`DEFAULT_RSS_BUDGET_MIB = 512`) plus the upload ceiling
  (`DEFAULT_UPLOAD_CEILING_MIB = 128`), and `memoryLimit` is their sum.
- **Gate memory: 1 GiB.** `demo-host/provision/demo_gate.py` (`MEMORY_LIMIT`).
  The gate is in front of the slot, so a load run passes through it too.
- **Hosts.** `ALLOWED_HOSTS` in the script holds `slot0.demo.test` and
  `slot1.demo.test`, the names `scripts/test-demo-gate.sh` (lines 28 and 29)
  already uses. It names no live host, so this plan can merge before any run
  is planned. The live slots' names are in the estate's demo DNS zone file
  (`branchLeft/shared-infra`, `hetzner/dns/trypublicpress.co.uk.json`). The
  change that plans the run adds them to `ALLOWED_HOSTS` from that file, so
  the list stays closed and reviewed.

## What is measured and where it is read

- **Latency, per request:** the script's own clock around each GET, from the
  client side. Read: the summary line `p95 ... ms`.
- **Status, per request:** the HTTP status the client receives. 200 to 399 is a
  pass; anything else, or no answer, is an error. Read: the `errors` count.
- Not measured here: the slot's own CPU or memory during the run. The run
  reads those through the estate's read-only host look (not verified here:
  which look prints them).

## What stops a run

- The plan's request count is reached (240 by default).
- 10 failures in a row: the run stops early and fails.
- A host off `ALLOWED_HOSTS`, a rate over 4 a second, or a duration over 300
  seconds: refused before any send.
- `--send` without `--modes-json`, or a slot whose reported `NODE_ENV` is not
  exactly `production`: refused before any send.

## The production mode check

`check_production_mode` refuses unless every slot in `SLOT_NAMES` reports
`NODE_ENV` as `production`. A missing slot, or any other value, is named in the
one refusal. Decided: the check runs before any send, and the same check is
the gate the run uses.

Not verified here: how a slot reports its `NODE_ENV` on main. The broker status
shape (`services/broker`, read by `demo_go_live.py`) carries no such field, and
`gate-set/node_env_gate.py` reads the image default, not a running slot. So
nothing on main can fill the `--modes-json` file yet. Decided: no person types
that file. The part that plans the run first adds a read-only look that
prints each slot's mode as one closed word, and the file is that look's
output. Until then `--send` has nothing to read and refuses.

## Tests

`demo-host/provision/test_demo_load.py` (15 tests, run by the repository's
existing `python3 -m unittest discover -s demo-host/provision -p 'test_*.py'`
in `.github/workflows/repo-tooling-ci.yml`). Covered: each refusal, the dry run
sending nothing, the production check, and the early stop.

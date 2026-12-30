# demo_go_live.py

## What it does

The step that opens the demo: it places the rendered Caddyfile where the edge
reads it, and only after three checks pass. On any refusal it exits non-zero,
prints one `REFUSED:` line and writes nothing (a previous file is untouched).

1. **No test stand-in is loaded.** For every slot it reads the broker's
   `GET /status/<slot>` and requires both `notReal` and `interim` to be present
   lists and empty. The broker builds `notReal` in `seamReadiness.ts`: a seam
   module counts as real only with an exact `real: true`, so
   `noop-admin-api.mjs` and `noop-drain-source.mjs` (which carry none) are
   reported, and so is any hand-written module that forgot the marker.
2. **A production verdict source is wired for every slot.** The broker's
   status carries `productionVerdictSource`, built from the `compose.yml`
   render-core rendered into the slot (`services/broker/src/verdictSourceReport.md`),
   and it must be exactly `true`. The owner's hard gate of 10 October 2026: a
   demo does not open to visitors with an upload route that scans nothing.
   Absent, `false` or any other value refuses. The same check is
   `demo_verdict_evidence.py`, for checkpoint evidence.
3. **The host clock is synchronised** (`timedatectl`'s `NTPSynchronized`),
   because gate cookies and break-glass tokens both expire.

## The own-trial door: `--own-trial-only`

`--own-trial-only` takes **one to seven different slot numbers** of the slot table
(0 to 6), or the word `none`. It skips **only** check 2 (the production verdict
source). More than seven values, a repeated slot, a slot outside the table, `none`
with a slot number, or the flag with no value refuse before the broker is read.

`none` is the front door before its first trial: it routes no slot, so every trial
request is refused at the route and the gate is not asked. It is the way to prove
the certificate and the configuration before any slot is named.

Before anything is installed, the step reads the **finished** configuration (the
text it would place, not the list it was rendered from) and works out which slots
it routes. Any slot routed beyond the named ones refuses, and so does any line it
cannot place. A route is:

- `import slotN-upstream` outside a snippet definition (the per-slot form and the
  front door both use it);
- a front-door match `@frontSlotN header X-Demo-Slot N`, whose header value must be
  the same N.

Comments route nothing. Lines the reader accepts without routing a slot: the
per-slot host matcher `@slotN host ...` and its handle, the front door's
`handle @frontSlotN`, `request_header -X-Demo-Slot` and `-X_Demo_Slot`,
`copy_headers X-Demo-Slot`, and `reverse_proxy` to the gate's own address. Any other
line that names a slot, an upstream or the trial header, any other `import`, a
`reverse_proxy` to anything else outside a snippet, an import inside a snippet, a
snippet for a slot outside the table, and unbalanced braces all refuse with the line
number (never its text).

Checks the own-trial door still runs, over every slot and the clock:

| Condition | Own-trial door | Without the flag |
|---|---|---|
| Broker status readable, an object, for each of the seven slots | asked | asked |
| `notReal` present and empty, each slot | asked | asked |
| `interim` present and empty, each slot | asked | asked |
| `productionVerdictSource` exactly `true`, each slot | **skipped** | asked |
| Host clock synchronised | asked | asked |
| Configuration readable; routes only the named slots | asked (new) | not read |
| Option values: one or two different known slots, or `none` | asked (new) | not applicable |

On success with the flag, the one line printed is:

`demo open for slot N only (own trial): no picture check stands behind it, because uploads are refused for it`

For two slots: `demo open for slots A and B only (own trial): ...`. For `none`: `demo open for no slot (own trial): ...`.

Why no picture check is needed for the slot: a demo's descriptor may not name
the production verdict source (`render-core/src/validate.ts`, `checkSafety`),
so `render-core/src/environment.ts` renders no `storage__<feature>__verdictSource`
for a demo, and `adapters/scanning-storage/src/verdict-source.js` (`unconfigured()`)
gives the adapter `refuseUploadsReason = SCANNER_UNCONFIGURED`.
`adapters/scanning-storage/src/scanning-storage.js` then calls
`#refuseIfNoVerdictSource()` (lines 540-551), which throws, from `saveRaw`
(line 557), `save` (line 574) and `screenTree` (line 732). Uploads are refused.

The owner has not yet ruled that the door may open for our own trial
(workspace#1229). Until then the flag is not used on any host.

## Fails closed

An unreachable broker, a body that is not an object, a missing or malformed
list, or a stand-in on any one of the seven slots is a refusal. Nothing here
assumes clean. Every slot is read and every reason is joined into the one
`REFUSED:` line with `; ` (for example `slot 0: test stand-in loaded:
noop-admin-api; slot 4: test stand-in loaded: noop-drain-source`), so one run
names every stand-in.

## Sabotage

`sabotage_demo_go_live.py` drops each refusal in a scratch copy; the suite must
go red for every one, and green on the real copy.

## What it does not cover

- **Only this step may place the live Caddyfile.** `render_demo_site.py` can
  write a rendered file with `--out`, unchecked, so its output is a candidate
  to hand to this step as `--caddyfile`, never a file to put in the edge's
  directory. Nothing mechanical stops a hand-copy; that is a runbook rule.
- **A broker restarted with stand-ins after the demo is open is not
  re-checked.** The owner's ruling covers the go-live step only; a recurring
  check is a separate piece of work.
- **The optional `BROKER_EMAIL_BATCH_CHECKER_MODULE` plugin is outside
  `seamReadiness`**, so a stand-in loaded there is not reported. The ruling
  names the admin and drain stand-ins only.

## How the real readers are tested

`fetch_status` runs against a real loopback HTTP listener serving the body
`app.ts`'s `handleStatus` sends. `clock_is_synchronised` runs against a stub
`timedatectl` first on PATH that prints `yes`, `no`, exits non-zero, or is
absent, matching `timedatectl show -p NTPSynchronized --value`.

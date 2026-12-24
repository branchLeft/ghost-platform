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

## The own-trial door: `--own-trial-only SLOT`

`--own-trial-only` skips **only** check 2 (the production verdict source). It
takes exactly one slot number. With the flag and no slot, two or more slots,
or a slot that is not one of the seven, the step refuses before it reads the
broker. Checks 1 and 3 still run over every slot and the clock, exactly as
without the flag, so a stand-in, an interim module, an unreadable or malformed
status, or an unsynchronised clock still refuses (`test_demo_go_live.py`,
`OwnTrialOnlyTests`).

On success with the flag, the one line printed is:

`demo open for slot N only (own trial): no picture check stands behind it, because uploads are refused for it`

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

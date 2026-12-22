# matchAction.ts

The control plane's half of what a match does (LLD-7 section 06). The host's
half, withholding and sealing every copy, is the scanning adapter's
(`adapters/scanning-storage/src/policy.md`).

## The tier

`tierOf` is exact + csam (and the `test` classification) for tier two, any
other match for tier one, and nothing for a verdict that is not a match. Only
the exact string `exact` reaches tier two. A missing or oddly-cased
`matchType`, and a classification not known here, are tier one: a perceptual
false positive must never reach an irreversible action. It is a mirror of the
adapter's `policy.js`, and `matchAction.test.ts` runs one table through both.

## The plan

`planMatch(verdict, estate)` reads as facts: `seal` and `startReportingClock`
are tier two; `freeze` is tier one; `freezeSlot` is tier two on a demo and
nothing else. A tier-one freeze is identical on both estates. A live tenant is
never taken down for one upload: the site keeps serving, and what is withheld
is withheld on the host.

## The freeze of a demo slot

`freezeDemoSlot` sends `POST /freeze` through the broker. The freeze seals the
held evidence, hashes it and moves it to the held area, and deletes nothing.
It is retried while the broker says `pending`, `locked` or `unanswered`, and a
`refused` reply is final. `frozen` is the only result that leaves the evidence
sealed and out of the slot; `already-free` means the slot held nothing to
freeze; anything else is `evidence-not-detached`, with the last reply, and the
caller pages. Nothing here returns any wording about why.

This code never sends a reset. A demo slot that matched is frozen and kept, not
reset. No flag or option in this file releases the freeze.

## What this does not do

It sends no reset to any broker, for any match. The plain 404 the demo's
hostname answers once a slot is free belongs to the edge and the gate, not
here. Nothing calls `actOnMatch` yet: the safety service's dial-in, which holds
a verdict and knows the host, is where it is called from.

## Sabotage

`test/unit/matchAction.test.ts` holds the freeze by sabotage. With the freeze
call removed from `freezeDemoSlot`, no freeze is sent. With a reset put back
before the `frozen` result, the scripted broker counts one reset.

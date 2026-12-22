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

`planMatch(verdict)` reads as facts: `seal` and `startReportingClock` are
tier two; `freeze` is tier one. A tier-two match is sealed and never deleted,
and it is the same on a demo and on a tenant: nothing about the plan depends on
the estate. A demo slot is never reset or detached for a match. A live tenant is
never taken down for one upload either: the site keeps serving, and what is
withheld is withheld on the host. No flag or option in this file releases a
freeze or removes evidence.

## What this does not do

It sends nothing to any broker. The demo's slot is not reset, and its evidence
is not detached, for any match. The plain 404 the demo's hostname answers once
a slot is free belongs to the edge and the gate, not here. Nothing calls
`actOnMatch` yet: the safety service's dial-in, which holds a verdict and knows
the host, is where it is called from.

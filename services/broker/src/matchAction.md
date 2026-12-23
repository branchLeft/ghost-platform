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
are tier two; `freeze` is tier one; `killSlot` is tier two on a demo and
nothing else. A tier-one freeze is identical on both estates. A live tenant is
never taken down for one upload: the site keeps serving, and what is withheld
is withheld on the host.

## The kill

`killDemoSlot` runs four steps in a fixed order:

1. `POST /freeze` detaches the slot's whole held set (its content volume with
   the quarantine, the data volume) to the held area and confirms it.
2. It continues only on `detached`. Any other answer stops it: `pending`,
   `locked`, `unanswered` and `refused` give `evidence-not-detached` and leave
   the slot up (the caller pages). `nothing-to-freeze` continues only when a
   custody record for the decision already exists (`already-free`); otherwise
   it is `unaccounted-free`, a page.
3. It writes the custody record through the caller's `CustodyStore`: the
   decision number, and the entry name and digest from the receipt. A record
   already written for the decision is not written again. A failed write is
   `custody-failed`, and nothing is reset.
4. Only then it calls `resetAfterCustody`, which takes a `CustodyProof` that
   only step 3 issues. A reset that does not complete is `reset-failed`, and
   is sent again; the evidence is recorded and safe either way.

The tenancy goes, the evidence does not, and nothing is deleted. Nothing here
returns any wording about why.

## What this does not do

The plain 404 the demo's hostname answers once the slot is free belongs to the
edge and the gate, not here. Nothing calls `actOnMatch` or `killDemoSlot` yet.
Their caller will be the owner-side lifecycle worker, which holds the match file
and the demo's store; the safety service does not call them.

# hostOf.ts

## What it returns

The hostname the slots file (`slotsFile.ts`) keys its gate entries on: the
same value `validate()` already checked agrees with `gate` and with the
descriptor's zone.

## Both hostname kinds are handled

A demo descriptor's `hostname.kind` is always `"ours"` in practice: the broker
only ever reconciles demos, and a demo has no verified custom domain to be
`"theirs"`. Both branches are handled rather than assumed, because `validate()`
does not itself refuse a `"theirs"` demo, and adding that refusal is a
load-bearing rule outside this module's story.

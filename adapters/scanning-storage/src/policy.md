# policy.js

## What a match does

`SafetyPolicy.decide(verdict)` answers `allow`, `hold` or `refuse`; a refusal
is any match. `tierOf(verdict)` (also `SafetyPolicy.tier`) says which kind of
match it was, and the tier is what the rest of the adapter acts on.

| Verdict | Tier | What happens automatically |
| --- | --- | --- |
| `csam` with `matchType` exactly `exact` | two | Withhold, seal under the digest, start the reporting clock. The only irreversible tier. |
| `test` | two | Behaves as a match through the whole path, which is how the control is proven without anyone holding anything. |
| `csam` with any other `matchType` (`near`, none, a different case) | one | Withhold and freeze. Reversible; nobody has decided anything yet. |
| `harmful-abusive-material`, any `matchType` | one | The same. Broader than the illegal-material list and not a criminal determination. |
| any other classification this code does not know | one | The same: every doubt rounds down. |
| `no-known-match`, `unavailable`, no verdict | none | Not a match. |

Nothing is sent to a third party at either tier, and no human views the
material. A tier-one freeze is the same on a demo and on a tenant. The one
thing that differs by estate is a tier-two match on a demo, which kills the
slot; that is the control plane's (`services/broker/src/matchAction.md`), and
the adapter never dials out. `matchAction.test.ts` holds the two `tierOf`
functions to one table.

## The record

A refusal's record (`<digest>.refused.json`) now names the tier and what was
done: `tier`, `action` (`seal` or `freeze`), and `sealedAt` or `frozenAt`. A tier-two record carries `item`, the number of the match it belongs to.
`sealedAt` is when the reporting clock started; the alarm on it is another
story. A tier-one freeze is replaced by a seal when a later verdict says
`exact`, with `sealedAt` taken then. A seal is never replaced by anything. A
record an older release wrote, with no tier, reads as the tier its verdict
falls in; one that cannot be read at all reads as tier two, so nothing lifts it.

## Every copy

One upload is several objects: the processed image, the untouched `_o`
original, and any responsive derivative. Their bytes differ, so a verdict on
one names none of the others. Every object the adapter writes is therefore
entered in a ledger (`<hash>.copies.json` in the quarantine directory, one per
family, the family being the path with the `size/<w>/` and `format/<f>/`
directories and the `_o` taken off). When a match is made, whether at an
upload, when a held upload resolves, or by `applyVerdict(digest, verdict)` for
bytes already stored, the adapter:

1. marks the family frozen, so `exists()`, `read()` and `serve()` answer
   absent or 404 for every path in it, and a new write into it (a derivative
   generated now) is refused;
2. reads each stored copy back and keeps it under its own digest, at the same
   tier, in the quarantine directory;
3. removes it from the served location.

Each copy records `askedAt`, when it was last asked about: an upload sets it
to now. `recheckCopy(copy)` asks the verdict source again about one stored copy,
with the same checks and policy as an upload, and answers `clean` (sets
`askedAt`), `match` (`applyVerdict` withholds the family), `no-answer` or
`unreadable`. The last two change nothing and never count as clean.
A `match` is recorded from the bytes in hand, whatever has since happened to
the path, and freezes the digest's copies with no path hint. A copy that is
gone is finished when quarantine holds its bytes whole, and counted as
incomplete when it does not; the others are withheld either way.
`copiesToRecheck()` lists copies in families that are not frozen, oldest
`askedAt` first; a ledger from an older release has no `askedAt`, and its copies
come first.

A path written again keeps the digests it held before. A match on one of those
covers the family all the same: the refusal is recorded and each stored copy is
sealed under its own digest. The matched bytes are no longer at any path, so
they are not sealed; this is logged and counted as incomplete.

A ledger that exists but cannot be read (damaged, or with no list of copies)
answers every path of its family frozen, and is logged (`COPY_LEDGER_FAILED`):
"cannot tell" is never taken for "nothing frozen".

A copy that cannot be read back is not removed. A copy is removed only after
its bytes are sealed under their digest and the sealed file reads back whole.
One the backend refuses to remove, as the storage gateway in front of a tenant
bucket does by design, is written over with a small blank picture (`src/blank-picture.js`).
The blank is written only after the seal, is not sealed or ledgered, and is
never taken for a copy. A copy with bytes other than its digest is not sealed,
removed or marked. A copy for which neither removal nor blank works is logged
(`FREEZE_INCOMPLETE`), counted (`scanning_storage_freeze_incomplete_total`) and
tried again every minute and at each start. The older copies the bucket keeps
are erased by their own job.

A family is marked frozen on disk as soon as the match is made. Taking its
copies down, retry passes and lifts of one folder and owner then run one at a
time in the process, in the order they were asked. A copy marked withheld is
not tried again, unless it is written again: any write that lands in a frozen
family leaves its copy open, and a pass takes it down.

A tier-one freeze is undone from the digest alone with `liftFreeze(digest)`.
The family is first marked as being lifted, so no pass touches it. A match on
the family overrides the lift: the mark comes off, every copy is taken down
again, and the lift answers `incomplete`.
Then every copy whose path is missing or holds the blank is written back from
quarantine, and every path is read back and must hold its own bytes. Only
then is the freeze cleared and the records removed. It answers `sealed` and
changes nothing when the family, or any record in it, is tier two. A family an
older release froze keeps the tier it recorded. A frozen family is not unfrozen
by anything else; a later upload to a frozen path is refused until it is
lifted, and a held upload whose verdict arrives after its path froze is not
written there. It stays held, without counting as a failure, and is written
once the freeze is lifted.

A removal or write that the adapter gave up waiting for can still land. While
a removal is unanswered a lift answers `incomplete`; while an upload's or a
lift's write is unanswered the copy's takedown stays owed, for at most 10
minutes from the start of the oldest open write. Then the takedown goes on:
what is at the path is read, sealed, read back and removed or covered. The
pictures of the uploads still open are sealed too, before anything is removed,
because one of them may land in between; the copy's entry lists them, and a
lift undoes their records with the copy's own. A write
that lands and answers during or after that opens its copy again: it is counted
as incomplete and the next pass takes it down. A write that lands after the
takedown and never answers is not seen. An open removal has no
such limit on a lift. An upload that lands on a path frozen meanwhile is kept
and taken down like any other copy, whatever it shows.

The matched bytes may be on their way to another name when the match is made.
Their entry is written when the store answers, and the record of the match is
looked for right after: that name's family is then frozen and taken down as
well. If the store never answers, no entry names that path and it is not seen.

A lift is safe only while one process serves the site.

The store never removes a picture at Ghost's request, so a missing copy of a frozen
family can only come from a withholding that stopped before its mark; a lift writes it back.

A lift that cannot finish answers `incomplete`. Every record and every
quarantined byte stays, the lifting mark comes off, no copy counts as
withheld, and copies already written back are served until a pass takes them
down. A lift that stops
part way without answering (the process ends) leaves the mark on the family.
At start-up such a family is logged once (`LIFT_STALE`), counted in
`scanning_storage_freeze_incomplete_total`, and left as it is: its copies are
not put back, and no pass touches it. A person runs the lift for the same
digest again; that finishes it or answers `incomplete` again.

Video and audio on a tier that accepts them are stored unchecked and are not
in the ledger: no verdict will ever name them (`tier-policy.md`). The same is
true of a file that is not an image on Professional, which is stored unchecked
for the same reason (`tier-policy.md`, `image-kind.md`).

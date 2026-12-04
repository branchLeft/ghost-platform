# demoPromotion.ts

## Overview

The swap that turns an approved demo into a paying tenant, as a pure step. It
takes a request and a set of injected effects and touches no host, database or
clock of its own. A caller wires the effects to the real systems.

## Preconditions

Every precondition is checked before the first write. A refusal leaves the demo
exactly as it was. The checks run in this order:

1. The demo is in a state PROMOTING can be entered from (LIVE, EXTENDED or EXPIRING).
2. An approval is recorded.
3. A consent is recorded.
4. Every promotion target is supplied by name. A field left out is refused by its name. The
   gateway folder (`mediaFolder`) is not a target: a request that carries one is refused, because
   the promotion makes it (below). The tenant-owned settings (`codeInjection`, `accentColour`,
   `locale`, `timezone`) are targets, so the import's copies of them can be dropped.
5. The export of the demo content is done.
6. The demo's owner has accepted the current version of each document (terms,
   privacy, DPA). The effect `assertDocumentsAccepted` is wired to the data
   layer's `assertAccepted`; a refusal names the pending documents, and an
   acceptance that cannot be read refuses too.
7. The demo's drain flag is set.
8. The gate answers PROMOTE. WAIT and ABANDON both refuse.

## The tenant's media folder

The folder is in every published media URL and cannot change without orphaning every published
image, so it must not be guessable from the tenant or linked to its name. After the preconditions
and before the first write, `promoteDemo` mints it with `mintMediaFolder` (`mediaFolder.ts`): 16
bytes (128 bits) from the operating system's random source, base64url, 22 characters. The draw
takes no tenant input. Two refusals only discard a draw and draw again, up to 8 times: the folder
is already in the register (`takenMediaFolders`, which a caller wires to every folder the tenant
register holds), or it spells the slug in any letter case (the render core refuses that too). If
every draw is refused, the promotion is refused before any write. `commitSwap` receives the
folder as `swap.mediaFolder` beside the targets; the register's own uniqueness rule is the last
word if two promotions ever drew the same folder.

Tenants that already exist keep the folder their register entry records. Nothing here reads,
rewrites or re-mints one, and `takenMediaFolders` includes them, so a new folder never collides
with theirs. A caller that supplied a folder before must stop supplying it; the next promotion
mints its own.

## The path

PROMOTING, the swap, the check that a post, a member, an image, a media file and a
file arrived and that the media objects stored match the bundle's list, the
first dump, a second read of the drain flag, then PROMOTED, then the hostname is
retired. PROMOTED is recorded only after the dump exists.

## Failure after PROMOTING

The outcome is `incomplete`, never `promoted`. The swap is put back if it had
committed, and the demo returns to the state it came from. If the swap cannot be
put back, the demo stays PROMOTING, which the reaper skips, so nothing is purged
under a half-promoted record. A failed hostname retirement after PROMOTED is a
follow-up on a complete promotion.

## What it does not do

It does not run the export or the import, take the dump, read the gate or write
the record. Each is an effect. The effect that leaves PROMOTING must also move
the term to at least the notice lead from now, and the promotion timeout is the
caller's.

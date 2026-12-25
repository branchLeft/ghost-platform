# delete_sealed_picture

A library. It deletes older stored copies of one picture, and only those that a
sealed record proves and the safety answers allow. It has no command line, timer
or network code, and no store or service client. Every deletion goes through
`seal_matched_picture.delete_proven`.

## Names

A name under `size/` or `format/` below the folder's images is a resized copy,
and a resized copy is refused before the store is asked. The family is the
picture, its untouched original and every resized copy. The daily limit is always
asked with the family's one name, so the picture and its original count once.

## What it does, rule by rule

1. The object name is checked first, with no store call. The family is listed.
   An empty family is refused.
2. Each name in the family needs exactly one newest version: a version, not a
   delete marker, with a real version id, holding the blank picture. A name that
   fails keeps its own versions and rings the phone. If it is a resized name, no
   full-size copy is deleted in this run. The caller retries.
3. The older versions of names that pass are the candidates. Older delete markers
   are left alone and not counted.
4. A candidate the sealed record does not cover, and that is not blank, is not
   deleted. The phone rings and the caller retries.
5. Each covered version is read now. Its bytes must match the digest taken when
   sealed, or the run is refused. Blank bytes are not asked about or counted.
6. The safety service is asked about every non-blank candidate and full-size version.
   If an answer is unavailable, or the service fails, nothing is deleted and the
   caller retries, without a ring.
7. At least one full-size candidate must be an exact match, or nothing is deleted
   and the phone rings.
8. A full-size copy is deleted only on an exact match. A resized copy is deleted on
   an exact match, or on a near match when every non-blank full-size version is
   exact. Anything else is kept and rings. A resized copy kept this way holds back
   nothing; a person decides it.
9. The daily limit is asked once, only when something may go, after the check in
   rule 10 and before the first deletion. If it is reached, nothing is deleted and
   the phone rings. A refusal from the limit passes through with nothing deleted.
10. Resized copies go first, then full-size copies. The family is listed again before
    each resized deletion, before the full-size copies and after the last deletion;
    a version the first listing did not hold, or a failed listing, stops the run
    with a retry and no alarm. Before each deletion its name's newest version is
    checked again; if it is no longer blank, the run stops and rings. A refused
    deletion (the record changed) stops the run, rings and is retried; it can also
    mean the store listed a version twice, or another run was at work. A store
    failure stops the run and is only retried, with no alarm. A deleted version
    still listed rings and stops the run; a failed listing counts every deleted
    version as still listed.

A picture with no non-blank version left is finished: that run asks nothing, does
not touch the daily limit and adds no alarm. A picture whose newest version is a
delete marker is not finished: it rings and is retried.

This library does not count retries; the caller's overdue rule rings. A resized copy
that appears after the full-size copies are gone is kept and rings: not confirmed here.

`next_look` gives the next look: an hour after a run, then a day, then never.
`versions_left` counts non-blank versions still listed.

`answer_of`: "test" is exact; "csam" is exact only with match type "exact", otherwise
near; "no-known-match" is none; missing, empty, non-text or "unavailable" is
unavailable; other text is near.

## What it does not do

It does not seal records, read credentials or count the daily limit. It deletes
nothing the record does not prove. Outcomes carry no name, id, digest or folder.

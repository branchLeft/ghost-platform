
# test_erase_tenant_media_older.py

Tests for the older-copies mode of [erase_tenant_media.py](erase_tenant_media.md),
run as an ordinary user against an in-memory versioned store. No credential,
bucket, gateway or network is used.

- `OlderCopiesTests`: the dry run counts and deletes nothing; execute deletes
  every older copy and keeps the newest; longer names that start with the
  object's name are never touched; refusals before any delete (newest not the
  blank picture, newest a delete marker, two or no newest claims, no versions,
  an unregistered folder, an object outside the folder, a pattern, a dot
  segment, a read failure, an older copy with no version id); a newer version
  written after the check stops the run (before the first delete, a refusal;
  mid-run, a stop with the count); a failed delete says how many remain and a
  second run finishes; a store that keeps the old copies fails the final
  listing; the summary holds no name, version id or hash.
- `BlankPictureTests`: the generator in the test builds the blank picture,
  whose SHA-256 is the script's `BLANK_PICTURE_SHA256`.
- `ObjectMarkerTests`: the listing's newest flag is read into the version.

Sabotage, run by hand: with the newest-version check replaced by "the last
version of the key is newest", the two newest-claim tests go red; with the
older-copies filter widened from the exact key to the key's prefix, the
longer-names test goes red. Both restored and green.

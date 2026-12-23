
# test_erase_tenant_media_older.py

Tests for the older-copies mode of [erase_tenant_media.py](erase_tenant_media.md),
run as an ordinary user against an in-memory versioned store. No credential,
bucket, gateway or network is used.

- `OlderCopiesTests`: the dry run counts and deletes nothing; execute deletes
  every older copy and keeps the newest; longer names that start with the
  object's name are never touched; refusals before any delete (newest not the
  blank picture, newest a delete marker, two or no newest claims, no versions,
  an unregistered folder, an object outside the folder, a pattern, a dot
  segment, a read failure, an older copy with no version id, a null version id
  on the object); an executing run without `sealed_copy_checked` refuses before
  any listing; the newest's bytes changed after the first delete stop the run
  with the count; a newer version
  written after the check stops the run (before the first delete, a refusal;
  mid-run, a stop with the count); a failed delete says how many remain and a
  second run finishes; a store that keeps the old copies fails the final
  listing; the summary holds no name, version id or hash.
- `ParserTests`: the real parser of `S3MediaStore`, with only the HTTP layer
  faked. The fake answers a versions listing in the store's XML, two entries a
  page, with `IsLatest`, a longer name with the same start and a delete marker;
  it also answers a GET and a DELETE by version id. Covered: the listing across
  pages, `read_version` by id, a missing version's status, a null id read back
  through the parser, and a whole run through the parser.
- `BlankPictureTests`: `blank-picture.b64` decodes to the generator's bytes, and
  the hash the script works out from it is the pinned one.
- `ObjectMarkerTests`: the listing's newest flag is read into the version.

Sabotage, run by hand, each restored and green after:
- newest-version check replaced by "the last version of the key is newest":
  the two newest-claim tests go red;
- older-copies filter widened from the exact key to the key's prefix: the
  longer-names test goes red;
- sealed-copy check removed: the executing-without-flag test goes red;
- null version id check removed: the three null-id tests go red.

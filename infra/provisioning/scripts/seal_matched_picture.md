# seal_matched_picture

A library. It seals every stored version of one matched picture into one
encrypted record, and proves the record by reading it back from disk.

## What it does

- `family_versions` takes one listing of a tenant's folder and returns the
  versions and delete markers of one picture: the picture, its untouched
  original (`<stem>_o<ext>`), and every resized copy of either, under
  `size/<dimensions>/` and `size/<dimensions>/format/<format>/`. The match is
  exact on the name the storage adapter uses (its `familyKeyOf`). A name that
  only starts like the picture's name is not in the family.
- `seal` lists, refuses an empty family, a null or empty version id, or a wrong
  folder, bucket or object name, reads every version, and writes one tar of a
  manifest and one member per stored version (`item-0001`, ...). The tar is
  encrypted by `age` to the evidence recipient and to a key made for the run.
  The run's identity and the plain bytes stay in memory. The encrypted file is
  written exclusively, with mode 0600, into a private directory, under a name
  that ends in `.unproven`.
- The file is opened from disk with the run's key and compared with what was
  read from the store: manifest, names, version ids, kinds, latest flags, sizes,
  SHA-256 and member bytes, and the set of items must be the whole family. Only
  then does it get its final name, ending in `.age`. A difference raises
  `RecordNotProven`. A failed write removes the file, and any later failure or
  crash leaves the `.unproven` name, so a file that ends in `.age` was proven.
  Nothing here clears `.unproven` files away: the caller must, or retries fill
  the disk.
- `SealedProof` can be made only by `seal`. It holds the SHA-256 of each sealed
  version, so a later step can ask about exactly the bytes that were sealed.
- `write_sealed_versions` writes the version ids and kinds of one object that the
  proof covers, with the record's path and SHA-256, for the older-copies mode of
  [erase_tenant_media.py](erase_tenant_media.md), which deletes nothing else and
  only while the record is still that file. The
  list holds what was there at the sealing. Made later or by hand, it could name
  a version that was never sealed.
- `delete_proven` is the only function that deletes. It deletes only a version
  the proof covers, while the record file still has the proven SHA-256. It asks
  the store again first and refuses the newest version of an object, whatever
  the caller says, because the store would then serve the one before it. If the
  store does not name exactly one newest version, nothing is deleted.

A picture whose versions together are too large to hold in memory is refused
whole, with no partial record. The caller must treat that as a failure to seal.

## What it does not do

It does not decide which versions may be deleted, or when. It does not list
the store on a timer, run from a command line, or use the network. It does not
seal a new upload, and it does not move or copy the record anywhere.

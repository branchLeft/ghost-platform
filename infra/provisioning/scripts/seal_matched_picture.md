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
  written exclusively, with mode 0600, into a private directory, and linked to
  its final name only when whole.
- The file is opened from disk with the run's key and compared with what was
  read from the store: manifest, names, version ids, kinds, latest flags, sizes,
  SHA-256 and member bytes, and the set of items must be the whole family. A
  difference raises `RecordNotProven` and the file is renamed with an
  `.unproven` suffix.
- `SealedProof` can be made only by `seal`. `delete_proven` is the only
  function that deletes, and it deletes only a version the proof covers, while
  the record file still has the proven SHA-256. It refuses the newest version of
  an object, because the store would then serve the one before it: give it
  versions from a fresh listing, taken after the picture is covered.
- Any failure after the record has its final name renames it with `.unproven`,
  so a file that ends in `.age` was proven, unless the program was killed.

## What it does not do

It does not decide which versions may be deleted, or when. It does not list
the store on a timer, run from a command line, or use the network. It does not
seal a new upload, and it does not move or copy the record anywhere.

# Storage gateway

## Picture check (STORAGE_GATEWAY_PICTURE_CHECK, off by default)

With the switch on, an upload that the gateway judges as a raster picture (JPEG,
PNG, GIF, WebP, by its bytes) is stored only when:

1. the picture reader reads it and answers its prints, one per frame of every
   picture in the file (`src/pictures/reader-client.ts`, the contract in
   workspace#6095 "Gateway"), and
2. the safety service says `clean` for every print, asked in questions of at
   most 32 prints each (`src/pictures/ask.ts`). The first refusal ends the check.

Any other outcome refuses the upload: a reader refusal (`unreadable`,
`too-large`, `too-many`), a busy reader that stays busy to the time limit, no
answer from either program, a late or half answer, an answer to nothing, or a
match. The gateway does not decode pictures itself: it never opens a picture's
pixels, and it runs no decoder child. The reader is a separate program in the
same image (`src/reader/`), with no network, no keys and one socket.

A file's kind comes from its bytes, not its name or declared type. A bitmap is
refused under every name. Structure checks (`src/pictures/readable.ts`) still
run in the gateway for the raster kinds; they read the file's structure, not its
pixels.

### Pictures the gateway refuses by their bytes

Refused under every name, because the gateway cannot open them and a browser or
a phone could show them (`src/pictures/admit-picture.ts`):

- JPEG XL: the codestream (`FF 0A`) and the container (`JXL ` box).
- JPEG 2000: the codestream (`FF 4F FF 51`) and the JP2 file (`jP  ` box).
- TIFF: classic (II*/MM*, refused as a kind the gateway does not store) and BigTIFF
  (`II+` / `MM` 00 2B).
- HEIF family in an ISO base media file: an `ftyp` whose major or compatible
  brands include `avif`, `avis`, `miaf`, `mif1`, `msf1`, `heic`, `heix`, `heim`
  or `heis`. A video brand (`isom`, `mp4`, ...) is not refused as a picture.
- Windows bitmaps (`BM` with a known header size), SVG in any form, and icons.

### A file with more than one picture

Every picture in a file gets its own fingerprint, in file order
(`src/reader/pictures-in-file.ts`): the first, then every later start of a
picture the reader reads (JPEG, PNG, GIF, WebP), including the thumbnail a JPEG
carries in its metadata and the picture an MPF index lists.

- A later start with a readable header that does not end in a fingerprint of its
  own (damaged, animated, too large, whatever the reason) refuses the whole file,
  `unreadable`. A second picture cannot hide behind a broken one.
- Bytes with no readable header are passed over: a video after a still, padding.
  A JPEG header counts when its marker segments parse up to the start of scan
  (a header cut short by the end of the file still counts). Compressed data can
  hold `FF D8 FF` by chance; without a parsing header it is not a picture.
- More than 300 pictures in one file is refused `too-many`.
- `FF D8 FF 00` at the start of a file is refused by its bytes: a JPEG marker must follow `FF D8 FF`, and `00` is none, so the picture does not open (`test/reader/ff-d8-ff-00.test.ts`). The same bytes after a whole picture are passed over, as in the next item.
- Known, deliberate: a second JPEG with a stray byte between its header segments still gives one print. The marker chain does not parse past the stray byte, so the second picture is passed over, as bytes with no readable header are. Only deliberate tampering does this (found by the reviewer); a camera's file has no such byte.
- False alarms: over the ordinary pictures in the test set (thumbnails in EXIF
  included) none is refused (`test/reader/pictures-false-alarms.test.ts`), and
  none of 40 MiB of compressed-looking bytes behind a picture is refused.

### Two users inside the reader

The reader's parent runs as user 0 inside its container, with only the capabilities it needs to
give its children other users. Each child reads one file as one of two users, named by
`PICTURE_READER_CHILD_UIDS` (two numbers with a comma, gid = uid). These are the rules, in
`src/reader/config.ts`, `src/reader/child-users.ts` and `src/reader/fingerprint-pool.ts`:

- The setting is required when the reader runs as user 0, and refused when it is malformed, holds 0,
  holds the same number twice, or runs without user 0 (only user 0 can give a child another user).
  The reader cannot see the gateway's own number; the host's role checks it against these numbers.
- Without the setting and not as user 0 (a run on a Mac or in CI), the children run as the reader's own
  user, as before. Tests tell the two apart by `process.getuid()`, not by the environment.
- The groups of the reader are dropped before its first child starts, so a child has none.
- Each child is started with its user and its group, and its pipes are the only thing it has.
- After every file, whatever happened to its child, every process that runs as that user is found in
  `/proc` and killed (SIGKILL, up to five rounds) before the user is used again. A user that cannot be
  cleared is retired for the rest of the reader's life, and the file that found it is refused.
  With both users retired, a file is refused `no-child`.

### Places, and whose they are

Every picture a customer sends waits its turn, and no customer can take all of
it. The rules are in `src/pictures/fair-places.ts`:

- **Bytes held.** A picture is read whole before the reader is asked; the gateway
  holds its size while it is judged. The total held at once is 256 MiB, and one
  customer holds at most 128 MiB of it.
- **The reader's places.** The reader reads 2 files at once and holds 4 waiting
  (6 places). One customer holds at most 2 of them at once.
- **Turns.** A customer with no place waits. When a place is free, the waiting
  customers are served in turn, one picture each. A customer's own pictures
  are served first come, first served.
- **Given back at once.** A picture whose sender has gone leaves its line at once
  when it waits, and gives its place back at once when it runs: the reader stops
  the child that reads it (`src/reader/fingerprint-pool.ts`).
- **Why 2 and not half (3).** With 3 places, a customer's queued file takes a
  lane before another customer's first file: the other customer then waits three
  picture times, not two. With 2, it waits two. This is the one rule that is not
  "half"; the review asked for half, and half does not hold the two-picture bound.

### Limits

- One picture's whole check (its places, the reader and its busy retries, and
  every safety question) may take at most `STORAGE_GATEWAY_PICTURE_DEADLINE_MS`
  (default 60 000 ms, range 1 000 to 120 000). Past it the upload is refused. A
  busy reader is tried again every 200 ms inside that time.
- The reader's child takes at most 45 s for one file (`fingerprint-pool.ts`).
- Per picture the reader takes at most 300 frames (the contract's 300 pictures
  in one file), 100 000 000 pixels over all frames, and 64 MiB of file. Past the
  frame limit the file is refused as `too-many`; past the pixel limit it is
  refused as `unreadable`.
- The reader reads a file's bytes only once it has a place (`src/reader/server.ts`):
  a file with no place is answered busy before its body is read.

#### Memory at the limits

Each process, at its worst, with the limits above:

| Process | What it holds | Bound |
|---|---|---|
| gateway | pictures being judged | 256 MiB (the bytes-held budget) |
| gateway | upload bodies of the 32 uploads in flight | 4 MiB each in memory (the rest is spooled): 128 MiB |
| gateway | **total** | **384 MiB**, whatever the picture sizes |
| reader | the 2 files being read | 2 × 64 MiB = 128 MiB |
| reader | the 2 children's heaps | 2 × 256 MiB (`--max-old-space-size`), plus the decoder's own buffers |
| reader | waiting files | 0: a file's bytes are read only when it has a place |

The reviewer's 640 MiB was the gateway's waiting uploads counted at 64 MiB each.
They hold 4 MiB each in memory, so the gateway's total is 384 MiB. The reader's
own total is set by its container's memory limit, which is the real bound.

### Animations and the time limit

The time limit fits the frame limit. A 300-frame animation takes about 35 s to
read (the review's figure, not measured here), so the reader's child takes at
most 45 s and the gateway's picture check at most 60 s, which includes the wait
for a place. A normal animation (about 20 frames, roughly 117 ms per frame) takes
about 2.5 s. The frame limit stays at 300: it is the contract's.

#### Measured: an import of 200 pictures by one customer (`test/picture-import-load.test.ts`)

The reader is a stand-in with the reader's places and 150 ms for each file; the
safety service says clean at once. One customer sends all 200 pictures through
the real gateway check (its places, the reader client over a socket, the busy
retry), in waves of the stated width.

| Sent at once, by one customer | Stored | Refused | Time |
|---|---|---|---|
| 8 (the per-tenant upload cap) | 200 | 0 | 15.2 s |
| 32 (the upload cap) | 200 | 0 | 15.2 s |
| 200 (no upload cap; the check alone) | 200 | 0 | 15.2 s |

Fairness, measured (`test/picture-fairness.test.ts`): customer B's one picture,
beside 32 of customer A's slow ones, is stored in 293 ms (two picture times is
300 ms). Before the fix it took 2 559 ms. Five abandoned uploads leave nothing
behind: a good picture after them is stored.

Ghost's own import concurrency is not in this checkout, so the table gives each
width. Whatever Ghost sends, the gateway lets at most 32 uploads in at once and
8 per tenant, so the first row is the import one tenant can have in the check.

### Settings

- `STORAGE_GATEWAY_PICTURE_CHECK=true` turns the check on. Off, neither socket is
  ever opened and the request path is unchanged.
- `STORAGE_GATEWAY_PICTURE_READER_SOCKET`: the reader's Unix socket (absolute
  path, normally `/run/picture-reader/reader.sock`). Required with the check on.
- `STORAGE_GATEWAY_LOCAL_ANSWER_SOCKET`: the safety service's socket. Required
  with the check on.
- `STORAGE_GATEWAY_LOCAL_ANSWER_TIMEOUT_MS`: time for one safety question.
- `STORAGE_GATEWAY_PICTURE_DEADLINE_MS`: a picture's whole check (default 60 000).

The reader's own settings: `PICTURE_READER_SOCKET` (default
`/run/picture-reader/reader.sock`). The reader refuses to start while any gateway
or AWS key variable is set. Its socket is mode 0660 once it listens, so the
gateway's user in the same group can connect and nobody else.

### Counters and logs

- `reader_no_answer`: reader requests that got no answer.
- `safety_no_answer`: safety questions that got no answer.
- Refusal kinds (`src/pictures/refusals.ts`): `service-error`, `queue-full`,
  `unreadable`, `too-large`, `too-many`, and `not-taken`.
- **`not-taken` counts every picture the check refused**: a match, a safety
  service that could not answer, and a picture the gateway does not take (SVG,
  an icon, a format above). A match therefore looks the same as any other picture
  refusal: one 415 and one counter, and nothing that names a match. A refusal by
  the safety service with no answer also moves `safety_no_answer`.
- Export: `GET /v1/picture-counters` on the admin listener answers the kinds with
  their counts, as JSON. It names no picture, folder, hash or key. The route is
  read-only and carries no signature check, as the counts are the record; it is
  served only when the picture check is on (otherwise 404).

A picture refusal writes no log line of its own: the request's log line is the
same as for any refused request. No counter or line holds a name, folder, hash or
request number.

### Not covered here

- The reader's own sandbox (no network, memory limit, child per file) is the
  reader's and is tested with it. The gateway's tests use stand-ins on real
  Unix sockets (`test/support/stand-ins.ts`, `test/support/places-reader.ts`).
- `test/picture-whole.test.ts` runs the built reader program and the gateway over
  their unix sockets, with a stand-in safety service. It needs the decoder
  (`sharp`). Where that does not load, its decoding tests are skipped; with
  `CI=true` a missing decoder fails the run (`test/support/ci-guard.ts`).
- `test/picture-real-safety.test.ts` runs the real reader and the real safety
  service in CI only, with `STORAGE_GATEWAY_REAL_SAFETY_IMAGE` and
  `STORAGE_GATEWAY_READER_ENTRY` set. With `CI=true` and those unset, it fails.

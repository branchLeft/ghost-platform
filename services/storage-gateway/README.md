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

### Limits

- One picture's whole check (the gate, the reader and its busy retries, and every
  safety question) may take at most `STORAGE_GATEWAY_PICTURE_DEADLINE_MS`
  (default 30 000 ms, range 1 000 to 120 000). Past it the upload is refused. A
  busy reader is tried again every 200 ms inside that time.
- The gateway holds at most 8 pictures whole in memory at once (`READ_GATE_LIMIT`
  in `src/start.ts`). A picture that finds no place waits for one inside the same
  time limit, as a busy reader is waited for; it is refused as `queue-full` only
  when that limit passes. A waiting upload holds no picture: its body is at most
  4 MiB in memory (the rest is spooled), and the upload cap (32 at once) bounds
  how many wait. Held pictures are up to 64 MiB each: 8 × 64 MiB = 512 MiB at most.
- The reader (`src/reader/pictures-in-file.ts`, `src/reader/fingerprint-pool.ts`)
  reads 2 files at once and holds 4 more waiting; a seventh is answered `busy`.
  A file's bytes are held while it waits: up to 6 × 64 MiB at the reader's worst.
  The container's memory limit is the reader's real bound.
- Per picture, the reader's child takes at most 300 frames, 100 000 000 pixels
  over all frames, and 64 MiB of file. Past the frame limit the file is refused
  as `too-many` (the contract's 300 pictures in one file); past the pixel limit it
  is refused as `unreadable`.

#### Measured: an import of 200 pictures (`test/picture-import-load.test.ts`)

The reader is a stand-in with the reader's places and 150 ms for each file; the
safety service says clean at once. Each run sends all 200 pictures through the
real gateway check (gate, reader client over a socket, busy retry), in waves of
the stated width. The run takes about 15 s whatever the width: the reader does
2 files per 150 ms.

| Sent at once | Stored | Refused | Time | With the earlier limits (15 s, gate refusing at once) |
|---|---|---|---|---|
| 8 (the per-tenant upload cap) | 200 | 0 | 15.2 s | 200 stored |
| 32 (the upload cap) | 200 | 0 | 15.2 s | 4 refused at the 15 s limit as reader no-answer |
| 200 (no upload cap; the check alone) | 200 | 0 | 15.2 s | 192 refused at once as `queue-full` |

Ghost's own import concurrency is not in this checkout, so the table gives each
width. Whatever Ghost sends, the gateway lets at most 32 uploads in at once and
8 per tenant, so the first row is the import one tenant can actually have in the check.

### Settings

- `STORAGE_GATEWAY_PICTURE_CHECK=true` turns the check on. Off, neither socket is
  ever opened and the request path is unchanged.
- `STORAGE_GATEWAY_PICTURE_READER_SOCKET`: the reader's Unix socket (absolute
  path, normally `/run/picture-reader/reader.sock`). Required with the check on.
- `STORAGE_GATEWAY_LOCAL_ANSWER_SOCKET`: the safety service's socket. Required
  with the check on.
- `STORAGE_GATEWAY_LOCAL_ANSWER_TIMEOUT_MS`: time for one safety question.

### Counters and logs

- `reader_no_answer`: reader requests that got no answer.
- `safety_no_answer`: safety questions that got no answer.
- Refusal kinds: `cannot-answer`, `service-error`, `queue-full`, `unreadable`,
  `too-large`, `too-many` (`src/pictures/refusals.ts`).

A match is counted nowhere and writes no log line. A picture refusal writes no
log line at all: the counters are the record. No counter or line holds a name,
folder, hash or request number.

### Not covered here

- The reader's own sandbox (no network, memory limit, child per file) is the
  reader's and is tested with it. The gateway's tests use stand-ins on real
  Unix sockets (`test/support/stand-ins.ts`).
- `test/picture-whole.test.ts` runs the built reader program and the gateway over
  their unix sockets, with a stand-in safety service. It needs the decoder
  (`sharp`): where that does not load, its decoding tests are skipped; with
  `CI=true` a missing decoder fails the run.
- `test/picture-real-safety.test.ts` runs the real reader and the real safety
  service in CI only, with `STORAGE_GATEWAY_REAL_SAFETY_IMAGE` and
  `STORAGE_GATEWAY_READER_ENTRY` set.

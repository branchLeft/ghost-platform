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

- One picture's whole check (reader, busy retries and every safety question)
  may take at most `STORAGE_GATEWAY_PICTURE_DEADLINE_MS` (default 15 000 ms,
  range 1 000 to 120 000). Past it the upload is refused. A busy reader is tried
  again every 200 ms inside that time.
- Each reader request and each safety question has the remaining time of that
  deadline; an upload given up by its client ends the check at once, with
  nothing stored.
- The gateway holds at most 8 pictures whole in memory at once
  (`READ_GATE_LIMIT` in `src/start.ts`), each up to 64 MiB. A picture past that
  is refused as `queue-full` before it is read.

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
- `test/picture-real-safety.test.ts` runs the real reader and the real safety
  service in CI only, with `STORAGE_GATEWAY_REAL_SAFETY_IMAGE` and
  `STORAGE_GATEWAY_READER_ENTRY` set.

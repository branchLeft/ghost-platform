# Storage gateway

## Picture fingerprints (STORAGE_GATEWAY_PICTURE_CHECK, off by default)

With the switch on, a raster picture (JPEG, PNG, GIF, WebP) is read from its
own bytes, given a PDQ fingerprint per frame, and stored only when a check
(`PrintsCheck`, `src/pictures/prints.ts`, filled by #6096) says `clean`. A
missing check refuses every picture. Any failure refuses: a timeout, a crash,
a child over its memory limit, a full queue, a missing child, an answer that
does not parse, a frame the decoder cannot read, more than 100 frames.

The fingerprint is made by the picture reader, the second program of this
image (`src/reader/`, started with `node dist/reader/main.js`). It serves
`POST /v1/fingerprints` over a unix socket (`PICTURE_READER_SOCKET`, default
`/run/picture-reader/reader.sock`) and answers one print for every picture in
a file: every frame, every page, and every further picture behind the first
(a JPEG then a JPEG, a PNG then a JPEG, a phone photo's MPF-listed second
picture). A part of a file that begins like a picture and cannot be read
refuses the whole file. The reader reads one file in one child process
(`src/reader/fingerprint-child.ts`), ends that child after its answer, runs two
at once with four waiting, and answers `busy` beyond that. It holds no key and
refuses to start with one set (`src/reader/config.ts`). Memory is held by the
container's limit; the reader does not measure it.

The gateway still runs its own pool (`src/reader/fingerprint-pool.ts`) until
its side asks the reader over the socket.

### What the lock gives, as tested here (Node 24.22.3, macOS)

- The child starts with an empty environment. The test
  `test/reader/fingerprint-pool.test.ts` reports `env=0`, not counting the
  `__CF_USER_TEXT_ENCODING` variable macOS adds to every process.
- With `--permission` and `--allow-fs-read=<package>/*`, a read of `/etc/hosts`
  is denied (`ERR_ACCESS_DENIED`) and starting a child process is denied.
- `--allow-addons` is needed for sharp's native module; without it the child
  cannot load the decoder.
- Memory: the lock adds `--max-old-space-size=256`, which caps only the V8
  heap. Decoded pixels live in native memory and are held by the container's
  limit (the pool does not sample it: `ps` does not run in the image).
- The lock is a second fence inside the container, which is the real boundary.

### What the lock does not give

- **No network restriction.** The Node permission model does not cover
  sockets. A test on this Mac connected a child to a local TCP server and
  succeeded (`netLocal: connected` in a probe run). Keeping the child off the
  network needs the operating system or the container (for example
  `--network none` on the image), which this code does not set.
- **The Node version of the image is not tested.** The image runs Node 26.15.1;
  the flags above were tested on Node 24.22.3 only. Node 26's permission
  surface is not checked here.
- **No CPU limit** beyond the 15-second time limit per picture.
- **The decoder needs sharp.** Without it every child answers
  `decoder-unavailable` and the reader gives no answer. The real-decode tests in
  `test/reader/compiled-reader.test.ts` skip where sharp does not resolve.

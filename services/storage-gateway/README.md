# Storage gateway

## Picture fingerprints (STORAGE_GATEWAY_PICTURE_CHECK, off by default)

With the switch on, a raster picture (JPEG, PNG, GIF, WebP) is read from its
own bytes, given a PDQ fingerprint per frame, and stored only when a check
(`PrintsCheck`, `src/pictures/prints.ts`, filled by #6096) says `clean`. A
missing check refuses every picture. Any failure refuses: a timeout, a crash,
a child over its memory limit, a full queue, a missing child, an answer that
does not parse, a frame the decoder cannot read, more than 100 frames.

The fingerprint runs in child processes (`src/pictures/fingerprint-pool.ts`,
`src/pictures/fingerprint-child.ts`). Two are kept, and each is ended and
replaced after a crash, a timeout, a memory breach, or 50 pictures.

### What the lock gives, as tested here (Node 24.22.3, macOS)

- The child starts with an empty environment. The test
  `pictures-fingerprint-pool.test.ts` reports `env=0`, not counting the
  `__CF_USER_TEXT_ENCODING` variable macOS adds to every process.
- With `--permission` and `--allow-fs-read=<package>/*`, a read of `/etc/hosts`
  is denied (`ERR_ACCESS_DENIED`) and starting a child process is denied.
- `--allow-addons` is needed for sharp's native module; without it the child
  cannot load the decoder.
- Memory: the lock adds `--max-old-space-size=256`, which caps only the V8
  heap. Decoded pixels live in native memory, so the pool also samples each
  busy child's resident size (every 50 ms, through `ps`) and ends it above
  512 MiB; the child also ends itself after an answer when over that size.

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
- **Native memory is only sampled**, so a child can overshoot 512 MiB between
  samples; the pool then ends it after the next sample.
- **The decoder is not declared.** `sharp` is not in this package's
  dependencies, so in a build without it every picture is refused as
  `decoder-unavailable`. Declaring it changes the lockfile and is not done here.

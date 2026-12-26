# The key an upload is asked about (`pdq.js`)

Two things name an upload, and they are never confused.

| | What it is | What it is used for |
| --- | --- | --- |
| Content digest | SHA-256 of the bytes, hex (`digestBytes`) | File names in quarantine, refusal and hold records, the check that a file read back is the file written, the `evidence` of every verdict |
| Verdict keys | PDQ perceptual hashes of the picture, canonical base64 of 32 bytes each (`pdqHashOfImage`, `hashes`) | What the hash source is asked about, one per hash. Never a file name |

The hash source takes only a PDQ hash and matches by distance, so a resized or
recompressed copy of a listed picture matches and a SHA-256 digest never could.
Ghost stores two copies of every image (the processed one and the untouched
`_o` original) whose digests differ, and a perceptual hash is what makes them
one question.

## What `production` asks, and what the fake asks

`production` asks about the PDQ hash. The in-process fake (`verdictSource=in-process-fake`)
has no hash source behind it, and its seeds (`refuse`, `unavailable`, `resolvePath`)
name bytes by digest, so it is asked about the digest, for any bytes. That is
chosen in `ScanningStorageAdapter.js` from the verdict source's kind.

## Bytes that have no hash are never allowed

`pdqHashOfImage` resolves to `{hashes, quality, reason}` and never rejects. An empty
`hashes` list, with its reason, is given for: nothing, text or any other bytes that are
not a raster picture (SVG included), a picture under 5 pixels on a side, bytes over 64 MiB,
a picture over 100 million pixels, and a missing decoder. The check then answers
`unavailable` without asking the hash source, which the policy holds. So every file that
is not a picture is held, and a theme (whose templates are not pictures) is declined as
not yet answered.

Two reasons say the file cannot be judged whole, and they are refused rather than held:

- `many-pictures`: the file holds more than one picture. That is `meta.pages > 1` (an
  animated GIF or WebP, a multi-page TIFF), a PNG with an `acTL` chunk before its first
  `IDAT`, or an AVIF or HEIF file that is an image sequence: an `avis` brand, or a `moov`
  box. libavif writes `avis` and `msf1` only for a sequence, never for a still, and libheif
  reads `msf1` as a sequence brand that needs a `moov`, so `msf1` alone does not refuse.
- `unreadable`: the decoder throws on the file (a truncated or corrupt picture, or a
  picture's first bytes with nothing readable after them).

The check marks both `cannotJudge: true`. On a media upload the adapter declines them with
a 415 before anything is sealed, quarantined or held. A theme keeps its hold.

Ghost's size middleware (`frontend/web/middleware/handle-image-sizes.js`, Ghost 6.78.0) resizes
a stored picture when a reader asks for a size, and writes the result with `saveRaw` under a
`/size/` path. `@tryghost/image-transform` keeps the animation of a GIF or WebP it resizes, so an
animation resized to one of those formats is itself several pictures and is declined. For a
size request the adapter throws `NoContentError`, and the middleware answers that by redirecting
the reader to the original, which is served as it is; nothing is stored. Any other caller gets the
415. A resize to a format with no animation (JPEG, for example) is one picture and is not declined.
Before this change a reader of an animation's size was served the resized animation; that copy
is no longer made.

## The decoder

Pictures are decoded with `sharp`, which Ghost carries in its own dependency
tree, so the adapter needs no install step. It is loaded on first use, never at
require time: a missing decoder holds every upload (and says so once at boot,
`PDQ_DECODER_UNAVAILABLE`) and never stops Ghost starting.

No orientation is applied. The first hash is always the stored pixels, with transparency
dropped, as the reference's own decoder does. A picture with real transparency (an alpha
channel that is not fully opaque) also gets its hash drawn onto white and onto black, the
way a reader sees it; repeats are dropped. A picture with no alpha, or with fully opaque
alpha, gets one hash, the stored pixels, as before. A picture with a side over
512 is shrunk to 512 by 512 first, as the reference tool does; the reference
uses nearest neighbour and this uses Lanczos, so for those pictures the hash is
a near match of the reference tool's, not an identical one. The reference's own
README warns that different decoders hash the same picture differently.

## The vendored `pdq-ts/`

The pixel-to-hash code is the pdq-ts package (`branchLeft/pdq-ts`), a TypeScript
port of the PDQ algorithm of Meta's ThreatExchange (BSD; `pdq-ts/NOTICE`). That
package is private and unpublished, and Ghost loads this directory as plain
JavaScript with no install step, so its built CommonJS is vendored here with its
licence and notice. `pdq-ts/PIN.json` records the commit and the SHA-256 of every
file, and `test/unit/pdq.test.ts` holds the bytes to it.

To move to a newer pdq-ts: build it (`tsc -p tsconfig.build.json`), copy the four
`.js` files, `LICENSE` and `NOTICE` over `pdq-ts/` unchanged, and update `PIN.json`
(commit and digests). Its own suite compares the port with the C++ reference
bit for bit; this directory is not edited by hand.

# image-kind.js

## What it decides

`recognisedImageKind(bytes)` answers the kind of picture the bytes are, or
`null` when they are not a picture of an accepted kind. `isRecognisedImage`
is `true` exactly when it answers a kind. That decision reads the bytes only: a
file name, a path or a declared type is never an input, so renaming a PDF
`x.png` or labelling it `image/png` changes nothing.

`isUnreadPicture(bytes, name)` is asked only of bytes `isRecognisedImage` has
refused. It is `true` for a picture of a kind the check does not read (below),
from the bytes or from a name ending in one of its extensions. The name can only
add a refusal.

Nothing throws on an empty, short or truncated buffer, and nothing is read past
its end.

## Which kinds are accepted, and why these

The accepted kinds are the kinds the existing image check decodes: `RASTER_FORMATS`
in `pdq.js` (`jpeg`, `png`, `webp`, `gif`, `tiff`, `heif`). Each is recognised by
its own leading bytes:

| Kind (`IMAGE_KIND`) | Read from the bytes |
|---|---|
| `jpeg` | `FF D8 FF` |
| `png` | the eight-byte PNG signature |
| `gif` | `GIF87a` or `GIF89a` |
| `webp` | `RIFF` at 0 and `WEBP` at 8 |
| `tiff` | classic TIFF, little- or big-endian (`II*\0`, `MM\0*`) |
| `heif` | an `ftyp` box that names any HEIF, AVIF or MIAF brand, first or compatible (`PICTURE_BRANDS` in `media-kind.js`; the sources are in `media-kind.md`) |

What the check does with these, measured with the decoder the check uses
(sharp 0.35.5, a libvips build): PNG, JPEG, GIF, WebP and TIFF decode; an
AVIF the decoder itself encodes decodes as `heif`. HEIC and the other HEIF
brands are recognised here, and whether the decoder can read them depends on
the build: where it cannot, a media upload is refused with a 415 (`pdq.md`).

Not accepted, so refused with a 415 on every tier, Professional included. The
check does not read these kinds:

- **Drawings:** SVG (`.svg`, `.svgz`), including an HTML page that holds an SVG
  drawing.
- **Icons:** ICO and CUR.
- **Other pictures:** BMP and DIB, BigTIFF, JPEG 2000 and JPEG XL.

The kinds are listed by their bytes in `UNREAD_KINDS` in `image-kind.js`. A
file is refused the same way whatever tier it is uploaded to, so every tier
gives one answer and counts it as `not-image`. Professional still stores PDF,
zip, plain text and unknown bytes unchecked, as before.

## Recognised but undecodable

Bytes that carry an accepted signature but that the decoder cannot read are
still images here. They pass the gate and reach the check, which gives them no
hash, and a media upload of them is refused with a 415 (`pdq.md`). The gate
itself never judges a picture by whether it decodes.

## Ghost's zip import and a refused file

Read in Ghost 6.78.0, the version the image pins (npm tarball `ghost@6.78.0`,
`core/server/...`):

- `data/importer/handlers/image.js` 23-31 and 45-53 keep a valid SVG (after
  sanitising) and any file whose content passes `isAllowedImageContent`,
  which includes `.ico`; the rest are skipped with "not a supported image".
- `data/importer/importers/content-file-importer.js` 131-167 calls
  `store.save()` for every kept file in `Promise.allSettled`. On any rejection
  it rolls back the files already stored and rethrows the first reason.
- `data/importer/import-manager.js` 580-600 catches that error and records it
  as the import's error: the import ends, and no later step runs.

So a 415 from `save()` on one kept file fails the whole import. A kept SVG or
ICO is refused on every tier, so a move-in archive holding one fails as a whole. Video and audio already fail this way: the video gate
refuses them on any tier without `professional` (`scanning-storage.js`,
`#decideVideoAudio`, on main). The media inliner is different:
`services/media-inliner/external-media-inliner.js` 416-428 records a storage
failure as `failed` for that one file and goes on.

## Where it is used

`scanning-storage.js` calls `isRecognisedImage` for every media upload, after
the video and audio test and before any digest is computed. A file it refuses
goes to `isUnreadPicture` with its name, and a refusal there is the same 415 on
every tier. Theme trees are not media uploads and do not reach either.

## Stored bytes (5930)

A picture is stored as its own bytes with the metadata removed, never re-encoded.
JPEG, PNG, GIF and WebP are shaped: EXIF other than orientation, XMP, comments and
text or application blocks are removed; the orientation (kept as a minimal EXIF
block), colour profile, animation and pixel chunks stay. A picture with bytes
after its own end is refused on every tier. A structure that cannot be walked to
its end is refused on every tier, as is any block the walk keeps only by its
identity and length failing: a JPEG APP0 that is not a JFIF header, an APP14
that is not exactly 12 bytes, a GIF graphic control block that is not 4 bytes, a
GIF loop extension that is not its standard 3-byte sub-block, and a HEIF top-level
box other than ftyp, meta, mdat or moov.

Gaps: TIFF is not shaped and is stored as sent (metadata kept, no trailing-bytes
check). Refusing it is an owner decision, since it changes what every tier accepts.
HEIF has a trailing-bytes check but its metadata is not removed.

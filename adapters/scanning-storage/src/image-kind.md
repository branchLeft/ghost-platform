# image-kind.js

## What it decides

`recognisedImageKind(bytes)` answers the kind of picture the bytes are, or
`null` when they are not a picture of an accepted kind. `isRecognisedImage`
is `true` exactly when it answers a kind. The decision reads the bytes only: a
file name, a path or a declared type is never an input, so renaming a PDF
`x.png` or labelling it `image/png` changes nothing.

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
| `heif` | an `ftyp` box whose brand is `avif`, `avis`, `heic`, `heix`, `mif1` or `msf1` |

What the check does with these, measured with the decoder the check uses
(sharp 0.35.5, a libvips build): PNG, JPEG, GIF, WebP and TIFF decode; an
AVIF the decoder itself encodes decodes as `heif`. HEIC and the other HEIF
brands are recognised here, and whether the decoder can read them depends on
the build: where it cannot, the check says the file has no hash and holds it,
which is today's behaviour.

Not accepted, so refused on a tier that takes only images:

- **SVG.** The decoder reads it, but the check's list does not include `svg`,
  so the check gives it no hash. A site with a verdict source holds it and the
  upload answers success; a site with no verdict source (every demo) answers
  every upload 503. On demo and Essentials it is refused with a 415; on
  Professional it is stored unchecked.
- **ICO.** The decoder cannot read it at all. A site with a verdict source
  holds it; a site with no verdict source answers 503. On demo and Essentials
  it is refused with a 415; on Professional it is stored unchecked.
- **BigTIFF** (`II+\0`, `MM\0+`). The check may read it, but it is not in this
  list, so it is refused on demo and Essentials. This is a narrower gate than
  the decoder; widening it needs a BigTIFF fixture first.
- **HEVC sequence and multi-view brands** (`hevc`, `hevx`, `hevm`, `hevs`,
  `heim`, `heis`), and the miaf profile brands. Not picture brands the list
  names.

## Recognised but undecodable

Bytes that carry an accepted signature but that the decoder cannot read are
still images here. They pass the gate and keep the check's path, so the check
gives them no hash and holds them, as before. The gate never judges a picture
by whether it decodes.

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

So a 415 from `save()` on one kept file fails the whole import. On a demo or
Essentials site a kept SVG or ICO is refused, so a move-in archive holding one
fails as a whole. Video and audio already fail this way: the video gate
refuses them on any tier without `professional` (`scanning-storage.js`,
`#decideVideoAudio`, on main). The media inliner is different:
`services/media-inliner/external-media-inliner.js` 416-428 records a storage
failure as `failed` for that one file and goes on.

## Where it is used

`scanning-storage.js` calls `isRecognisedImage` for every media upload, after
the video and audio test and before any digest is computed. Theme trees are
not media uploads and do not reach it.

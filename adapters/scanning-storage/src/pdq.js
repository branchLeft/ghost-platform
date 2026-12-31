'use strict';

const crypto = require('node:crypto');
// The PDQ hash itself is the vendored pdq-ts package (src/pdq-ts/PIN.json says
// which commit, and a test holds the bytes to it). It takes decoded pixels; the
// decoding below is this file's.
const { pdqFromPixels, toBase64, MIN_HASHABLE_DIM } = require('./pdq-ts');

// Two different things name an upload here, and they must not be confused.
//
// The content digest (SHA-256, hex) names the exact bytes: the quarantine
// file, its refusal record, its hold sidecar, and the check that a file read
// back is the file that was written. It is filename-safe and two different
// files never share one.
//
// The verdict key (a PDQ perceptual hash, base64) is what the hash source is
// asked about. It is the same for near-identical pictures, which is the
// point, and it is never used to name a file.
function digestBytes(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// The verdict key of the in-process fake: the digest, for any bytes. The fake
// has no hash source behind it and its seeds name bytes by digest. It is never
// what the production source is asked about.
async function digestVerdictKey(buffer) {
  return { hashes: [digestBytes(buffer)], quality: null, reason: null };
}

// Bounds on what is decoded. Nothing here is a verdict: bytes over a bound
// get no hash and are therefore never allowed on that basis.
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 100_000_000;
// The reference shrinks anything with a side over this to a square of this
// size before hashing, ignoring the aspect ratio. It uses nearest neighbour and
// this uses Lanczos, so for a picture over this side the hash is a near match
// of the reference tool's, not an identical one (the perceptual match the hash
// source does tolerates that; the difference has not been measured against the
// reference tool here).
const REFERENCE_SIDE = 512;

// Raster formats the hash is defined for. Vector and document formats are
// not pictures a perceptual hash of pixels can stand for.
const RASTER_FORMATS = new Set(['jpeg', 'png', 'webp', 'gif', 'tiff', 'heif']);

const REASON = Object.freeze({
  EMPTY: 'empty',
  TOO_LARGE: 'too-large',
  NOT_AN_IMAGE: 'not-an-image',
  TOO_SMALL: 'too-small',
  DECODER_UNAVAILABLE: 'decoder-unavailable',
  // A file that holds more than one picture, or a decoder that throws on it:
  // the safety check cannot judge the file whole, so it is refused, not held.
  MANY_PICTURES: 'many-pictures',
  UNREADABLE: 'unreadable',
});

// The reasons for which the check cannot judge a file whole. They are refused
// (415) on a media upload, and are never treated as clean or as a match.
const CANNOT_JUDGE_REASONS = Object.freeze(new Set([REASON.MANY_PICTURES, REASON.UNREADABLE]));

let sharpModule;
let sharpLoadError = null;

// Loaded on first use, never at require time: Ghost carries the decoder in
// its own dependency tree, and a module that threw while Ghost loaded its
// adapters would stop Ghost starting. A missing decoder instead yields no
// hash for every upload, which holds them all, and says so.
function loadDecoder() {
  if (sharpModule || sharpLoadError) {
    return sharpModule || null;
  }
  try {
    sharpModule = require('sharp');
  } catch (err) {
    sharpLoadError = err;
  }
  return sharpModule || null;
}

function decoderLoadError() {
  loadDecoder();
  return sharpLoadError;
}

// Structural reads of the container, bounded by the buffer's own length. They
// answer only whether the file holds more than one picture; nothing here is a
// verdict on the pixels.
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// A PNG with an animation control chunk (acTL) before its first image data
// chunk (IDAT) is an animation. Chunks are walked by their lengths, never past
// the end of the buffer; a length that runs past the end stops the walk.
function pngIsAnimated(buffer) {
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  let pos = 8;
  while (pos + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(pos);
    const type = buffer.toString('latin1', pos + 4, pos + 8);
    if (type === 'acTL') return true;
    if (type === 'IDAT') return false;
    const next = pos + 12 + length;
    if (next > buffer.length) return false;
    pos = next;
  }
  return false;
}

// The top-level boxes of an ISO base media file (AVIF, HEIF), by their sizes,
// bounded by the buffer. Returns the box types in order.
function topLevelBoxTypes(buffer) {
  const types = [];
  let pos = 0;
  while (pos + 8 <= buffer.length) {
    let size = buffer.readUInt32BE(pos);
    const type = buffer.toString('latin1', pos + 4, pos + 8);
    types.push(type);
    if (size === 1) {
      if (pos + 16 > buffer.length) break;
      size = Number(buffer.readBigUInt64BE(pos + 8));
    } else if (size === 0) {
      break;
    }
    if (size < 8 || pos + size > buffer.length) break;
    pos += size;
  }
  return types;
}

// An AVIF or HEIF file is one still picture, or an image sequence (a movie of
// pictures). libavif writes `avis` (major) and `msf1` (compatible) only for a
// sequence; a still carries neither. libheif reads `msf1` as a sequence brand
// that needs a `moov` box. So: `avis` refuses, and a `moov` box refuses. `msf1`
// alone, with no `moov`, does not.
function isAvifOrHeifSequence(buffer) {
  if (buffer.length < 16 || buffer.toString('latin1', 4, 8) !== 'ftyp') return false;
  const boxSize = buffer.readUInt32BE(0);
  const end = Math.min(buffer.length, boxSize >= 8 ? boxSize : buffer.length);
  const brands = [buffer.toString('latin1', 8, 12)];
  for (let pos = 16; pos + 4 <= end; pos += 4) {
    brands.push(buffer.toString('latin1', pos, pos + 4));
  }
  if (brands.includes('avis')) return true;
  return topLevelBoxTypes(buffer).includes('moov');
}

function none(reason) {
  return { hashes: [], quality: null, reason };
}

// The two ways a picture with transparency is drawn for a reader: onto white
// and onto black. Its stored pixels are hashed too; the three are asked about.
const DRAWN_ON = Object.freeze([
  Object.freeze({ r: 255, g: 255, b: 255 }),
  Object.freeze({ r: 0, g: 0, b: 0 }),
]);

// The PDQ result of the picture as it is: the stored pixels when `background`
// is null, or the picture drawn onto `background` at full size first.
async function pdqOfPixels(sharp, buffer, inputOptions, meta, background) {
  const grey = meta.space === 'b-w' || meta.space === 'grey16';
  let pipeline = sharp(buffer, inputOptions);
  if (background) {
    pipeline = pipeline.flatten({ background });
  }
  if (meta.width > REFERENCE_SIDE || meta.height > REFERENCE_SIDE) {
    pipeline = pipeline.resize(REFERENCE_SIDE, REFERENCE_SIDE, {
      fit: 'fill',
      kernel: 'lanczos3',
      fastShrinkOnLoad: false,
    });
  }
  if (!background) {
    // Transparency is dropped, as the reference's own decoder does: the hash
    // of the stored pixels.
    pipeline = pipeline.removeAlpha();
  }
  pipeline = pipeline.toColourspace(grey ? 'b-w' : 'srgb');
  const { data, info } = await pipeline
    .raw({ depth: 'uchar' })
    .toBuffer({ resolveWithObject: true });
  return pdqFromPixels(data, info.width, info.height, info.channels);
}

// Real transparency is a picture with an alpha channel that is not fully
// opaque. A picture with no alpha channel, or only opaque alpha, is one picture.
async function hasRealTransparency(sharp, buffer, inputOptions, meta) {
  if (!meta.hasAlpha) return false;
  const stats = await sharp(buffer, inputOptions).stats();
  return stats.isOpaque !== true;
}

// Resolves to {hashes, quality, reason}: `hashes` is a list of canonical base64
// of 32 PDQ bytes, with no repeats, or an empty list with a `reason` when these
// bytes have no hash. The first is always the stored pixels. A picture with
// real transparency adds its white and its black drawing, so a hash source
// asked about all of them sees what a reader sees. Never rejects.
async function pdqHashOfImage(buffer, options = {}) {
  const maxBytes = options.maxBytes ?? MAX_IMAGE_BYTES;
  const maxPixels = options.maxPixels ?? MAX_IMAGE_PIXELS;
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return none(REASON.EMPTY);
  }
  if (buffer.length > maxBytes) {
    return none(REASON.TOO_LARGE);
  }
  const sharp = loadDecoder();
  if (!sharp) {
    return none(REASON.DECODER_UNAVAILABLE);
  }

  const inputOptions = { limitInputPixels: maxPixels, failOn: 'error', sequentialRead: true };
  try {
    // Header only, so the pixel bound is applied here by hand and a picture
    // over it is told apart from bytes that are not a picture.
    const meta = await sharp(buffer, { ...inputOptions, limitInputPixels: false }).metadata();
    if (meta.pages > 1 || pngIsAnimated(buffer) || isAvifOrHeifSequence(buffer)) {
      return none(REASON.MANY_PICTURES);
    }
    if (!RASTER_FORMATS.has(meta.format)) {
      return none(REASON.NOT_AN_IMAGE);
    }
    if (!meta.width || !meta.height) {
      return none(REASON.NOT_AN_IMAGE);
    }
    if (meta.width * meta.height > maxPixels) {
      return none(REASON.TOO_LARGE);
    }
    if (meta.width < MIN_HASHABLE_DIM || meta.height < MIN_HASHABLE_DIM) {
      return none(REASON.TOO_SMALL);
    }

    // No orientation is applied. The stored pixels come first, as they always
    // have; real transparency adds the picture as a reader draws it.
    const stored = await pdqOfPixels(sharp, buffer, inputOptions, meta, null);
    if (!stored) {
      return none(REASON.TOO_SMALL);
    }
    const hashes = [toBase64(stored.hash)];
    if (await hasRealTransparency(sharp, buffer, inputOptions, meta)) {
      for (const background of DRAWN_ON) {
        const drawn = await pdqOfPixels(sharp, buffer, inputOptions, meta, background);
        if (!drawn) {
          return none(REASON.TOO_SMALL);
        }
        hashes.push(toBase64(drawn.hash));
      }
    }
    return { hashes: [...new Set(hashes)], quality: stored.quality, reason: null };
  } catch {
    return none(REASON.UNREADABLE);
  }
}

// workspace#6248: the size and pixel limits pdqHashOfImage applies, for a
// trusted-pictures instance, which asks no verdict and so never reaches that
// function. Resolves true when the picture is over either limit, or when its
// header cannot be read: it fails closed, so no limit is skipped. Never rejects.
async function pictureExceedsLimits(buffer, options = {}) {
  const maxBytes = options.maxBytes ?? MAX_IMAGE_BYTES;
  const maxPixels = options.maxPixels ?? MAX_IMAGE_PIXELS;
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return true;
  }
  if (buffer.length > maxBytes) {
    return true;
  }
  const sharp = loadDecoder();
  if (!sharp) {
    return true;
  }
  try {
    const meta = await sharp(buffer, { limitInputPixels: false, failOn: 'error' }).metadata();
    if (!meta.width || !meta.height) {
      return true;
    }
    return meta.width * meta.height > maxPixels;
  } catch {
    return true;
  }
}

module.exports = {
  digestBytes,
  digestVerdictKey,
  pdqHashOfImage,
  pictureExceedsLimits,
  decoderLoadError,
  CANNOT_JUDGE_REASONS,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_PIXELS,
  REFERENCE_SIDE,
  REASON,
};

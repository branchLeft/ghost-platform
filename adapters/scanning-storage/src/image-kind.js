'use strict';

// Whether bytes are a raster picture of a kind the existing image check can
// decode. The kinds are the ones the check's decoder accepts (RASTER_FORMATS
// in pdq.js: jpeg, png, webp, gif, tiff and heif), recognised by their own
// leading bytes. image-kind.md says which kinds and why.
//
// Decided from the bytes alone: a file name, a path or a declared type is
// never an input. Bytes that carry one of these signatures but that the
// decoder then cannot read are still an image here; they keep the check's
// path, and the check says they have no hash.

// The gateway keeps a byte-identical copy of this file beside media-kind.cjs,
// where an extensionless require finds nothing, so the sibling is named by the
// extension it has here. Node never tries .cjs for a bare name.
const path = require('node:path');
const fs = require('node:fs');

const MEDIA_KIND_FILE = ['./media-kind.js', './media-kind.cjs'].find((name) =>
  fs.existsSync(path.join(__dirname, name))
);
const { namesPictureBrand } = require(MEDIA_KIND_FILE);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);
const TIFF_LITTLE_ENDIAN = Buffer.from([0x49, 0x49, 0x2a, 0x00]);
const TIFF_BIG_ENDIAN = Buffer.from([0x4d, 0x4d, 0x00, 0x2a]);

const IMAGE_KIND = Object.freeze({
  JPEG: 'jpeg',
  PNG: 'png',
  GIF: 'gif',
  WEBP: 'webp',
  TIFF: 'tiff',
  HEIF: 'heif',
});

function asBuffer(input) {
  if (Buffer.isBuffer(input)) {
    return input;
  }
  if (ArrayBuffer.isView(input)) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  return null;
}

function startsWith(buffer, expected) {
  return buffer.length >= expected.length && buffer.subarray(0, expected.length).equals(expected);
}

function latin1At(buffer, offset, length) {
  return buffer.length >= offset + length
    ? buffer.toString('latin1', offset, offset + length)
    : null;
}

// The kind of image these bytes are, or null when they are not one of the
// kinds above. Nothing throws on an empty, short or truncated buffer.
function recognisedImageKind(input) {
  const buffer = asBuffer(input);
  if (buffer === null) {
    return null;
  }
  if (startsWith(buffer, JPEG_SIGNATURE)) {
    return IMAGE_KIND.JPEG;
  }
  if (startsWith(buffer, PNG_SIGNATURE)) {
    return IMAGE_KIND.PNG;
  }
  const head = latin1At(buffer, 0, 6);
  if (head === 'GIF87a' || head === 'GIF89a') {
    return IMAGE_KIND.GIF;
  }
  if (latin1At(buffer, 0, 4) === 'RIFF' && latin1At(buffer, 8, 4) === 'WEBP') {
    return IMAGE_KIND.WEBP;
  }
  if (startsWith(buffer, TIFF_LITTLE_ENDIAN) || startsWith(buffer, TIFF_BIG_ENDIAN)) {
    return IMAGE_KIND.TIFF;
  }
  if (namesPictureBrand(buffer)) {
    return IMAGE_KIND.HEIF;
  }
  return null;
}

function isRecognisedImage(input) {
  return recognisedImageKind(input) !== null;
}

// Picture kinds the check does not read, matched by their first bytes.
const startsWithAny = (...signatures) => {
  const expected = signatures.map((bytes) => Buffer.from(bytes));
  return (buffer) => expected.some((bytes) => startsWith(buffer, bytes));
};

function isBmp(buffer) {
  return (
    startsWith(buffer, Buffer.from('BM', 'latin1')) &&
    buffer.length >= 18 &&
    BMP_HEADER_SIZES.has(buffer.readUInt32LE(14))
  );
}

const BMP_HEADER_SIZES = new Set([12, 16, 40, 52, 56, 64, 108, 124]);
const SVG_TAG = /<(?:[^\s<>/:]+:)?svg[\s/>]/i;
const SVG_LEADING = /^[\xef\xbb\xbf\xff\xfe \t\r\n\f\v]*/;

// The SVG text of these bytes, or null when they do not start as markup. The
// first 64 bytes decide that unless they hold only white space, BOM or NUL.
function svgText(buffer) {
  const head = buffer
    .subarray(0, 64)
    .toString('latin1')
    .replace(/\0/g, '')
    .replace(SVG_LEADING, '');
  if (head.length > 0 && !head.startsWith('<')) {
    return null;
  }
  const text = buffer.toString('latin1').replace(/\0/g, '').replace(SVG_LEADING, '');
  return text.startsWith('<') ? text : null;
}

function isSvg(buffer) {
  const text = svgText(buffer);
  return text !== null && SVG_TAG.test(text);
}

const UNREAD_KINDS = Object.freeze([
  { name: 'ico', match: startsWithAny([0x00, 0x00, 0x01, 0x00], [0x00, 0x00, 0x02, 0x00]) },
  { name: 'bmp', match: isBmp },
  { name: 'bigtiff', match: startsWithAny([0x49, 0x49, 0x2b, 0x00], [0x4d, 0x4d, 0x00, 0x2b]) },
  {
    name: 'jpeg2000',
    match: startsWithAny(
      [0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20, 0x0d, 0x0a, 0x87, 0x0a],
      [0xff, 0x4f, 0xff, 0x51]
    ),
  },
  {
    name: 'jpegxl',
    match: startsWithAny(
      [0xff, 0x0a],
      [0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a]
    ),
  },
  { name: 'svg', match: isSvg },
]);

// A name ending in one of these extensions is refused too: it only adds refusals.
const UNREAD_NAME = /\.(?:svgz?|ico|cur|bmp|dib|jxl|jp2|j2k|jpx|jpf)$/i;

// Whether a file is a picture of a kind the check does not read. Called only
// for bytes isRecognisedImage has already refused. Never throws: a file it
// cannot finish reading counts as one.
function isUnreadPicture(input, fileName) {
  try {
    if (typeof fileName === 'string' && UNREAD_NAME.test(fileName)) {
      return true;
    }
    const buffer = asBuffer(input);
    return buffer !== null && UNREAD_KINDS.some((kind) => kind.match(buffer));
  } catch {
    return true;
  }
}

// ---------------------------------------------------------------------------
// Stored bytes of a picture. A picture is never re-encoded (that would cost
// quality), so the stored file is the sent file with its metadata removed by
// cutting whole segments or chunks out of it. Kept: what decides how the
// picture is drawn (its pixels, colour profile and orientation). Removed:
// EXIF other than orientation (including any embedded thumbnail), XMP, comments,
// and any other text or application block. A picture with bytes after its own
// end is refused, not stored: those bytes would be served with it.
//
// A kind with no shaper here (TIFF, HEIF) is passed through unchanged; that
// gap is recorded in image-kind.md.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// The orientation (1 to 8) a TIFF block holds in its first image directory, or
// null when it holds none or is not a TIFF block.
function tiffOrientation(tiff) {
  if (tiff.length < 8) return null;
  const le = tiff.toString('latin1', 0, 2) === 'II';
  if (!le && tiff.toString('latin1', 0, 2) !== 'MM') return null;
  const u16 = (at) => (le ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const u32 = (at) => (le ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
  const ifd = u32(4);
  if (ifd + 2 > tiff.length) return null;
  const count = u16(ifd);
  for (let i = 0; i < count; i++) {
    const at = ifd + 2 + i * 12;
    if (at + 12 > tiff.length) return null;
    if (u16(at) === 0x0112 && u16(at + 2) === 3 && u32(at + 4) === 1) {
      const value = u16(at + 8);
      return value >= 1 && value <= 8 ? value : null;
    }
  }
  return null;
}

// A little-endian TIFF block carrying only the orientation, or an empty
// buffer when there is none to keep.
function orientationOnlyTiff(orientation) {
  if (orientation === null) return null;
  const out = Buffer.alloc(26);
  out.write('II', 0, 'latin1');
  out.writeUInt16LE(42, 2);
  out.writeUInt32LE(8, 4);
  out.writeUInt16LE(1, 8);
  out.writeUInt16LE(0x0112, 10);
  out.writeUInt16LE(3, 12);
  out.writeUInt32LE(1, 14);
  out.writeUInt16LE(orientation, 18);
  out.writeUInt32LE(0, 22);
  return out;
}

// JPEG -------------------------------------------------------------------

// Byte offset just past the end-of-image marker, or -1 when the segments do
// not walk to one. Entropy-coded data ends at the first marker that is not a
// stuffed 0xFF00, a restart marker or fill.
function jpegScanEnd(buf, from) {
  let i = from;
  while (i + 1 < buf.length) {
    if (buf[i] !== 0xff) {
      i++;
      continue;
    }
    const next = buf[i + 1];
    if (next === 0x00 || (next >= 0xd0 && next <= 0xd7) || next === 0xff) {
      i += next === 0xff ? 1 : 2;
      continue;
    }
    return i;
  }
  return -1;
}

// The segments of a JPEG as { marker, start, end, scanEnd } records, where
// start is the 0xFF of the marker and end is just past its segment (or past
// its entropy-coded data for SOS, given as scanEnd). Null when not walkable.
function jpegSegments(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  const segments = [];
  let pos = 2;
  for (;;) {
    while (pos + 1 < buf.length && buf[pos] === 0xff && buf[pos + 1] === 0xff) pos++;
    if (pos + 2 > buf.length || buf[pos] !== 0xff) return null;
    const marker = buf[pos + 1];
    if (marker === 0xd9) {
      segments.push({ marker, start: pos, end: pos + 2 });
      return segments;
    }
    if (
      marker === 0x00 ||
      marker === 0x01 ||
      marker === 0xd8 ||
      (marker >= 0xd0 && marker <= 0xd7)
    ) {
      return null;
    }
    if (pos + 4 > buf.length) return null;
    const length = buf.readUInt16BE(pos + 2);
    if (length < 2 || pos + 2 + length > buf.length) return null;
    const headerEnd = pos + 2 + length;
    if (marker === 0xda) {
      const scanEnd = jpegScanEnd(buf, headerEnd);
      if (scanEnd < 0) return null;
      segments.push({ marker, start: pos, end: headerEnd, scanEnd });
      pos = scanEnd;
    } else {
      segments.push({ marker, start: pos, end: headerEnd });
      pos = headerEnd;
    }
  }
}

// The bytes of an EXIF APP1 segment's TIFF block, or null.
function exifTiffOf(segmentData) {
  if (segmentData.length >= 6 && segmentData.toString('latin1', 0, 6) === 'Exif\0\0') {
    return segmentData.subarray(6);
  }
  return null;
}

// Keeps: the frame and scan markers, quantisation and Huffman tables, restart
// interval, the JFIF (APP0) and Adobe (APP14) markers that decide how the
// colours are read, and an ICC profile (APP2). Drops everything else, with
// EXIF replaced by one orientation-only block where orientation was present.
function jpegShape(buf) {
  const segments = jpegSegments(buf);
  if (segments === null) return null;
  const parts = [Buffer.from([0xff, 0xd8])];
  for (const seg of segments) {
    const m = seg.marker;
    if (m === 0xd9) {
      parts.push(Buffer.from([0xff, 0xd9]));
      break;
    }
    const data = buf.subarray(seg.start + 4, seg.end);
    if (m === 0xe1) {
      const tiff = exifTiffOf(data);
      const only = tiff ? orientationOnlyTiff(tiffOrientation(tiff)) : null;
      if (only) {
        const header = Buffer.from([0xff, 0xe1, 0, 0]);
        header.writeUInt16BE(2 + 6 + only.length, 2);
        parts.push(header, Buffer.from('Exif\0\0', 'latin1'), only);
      }
      continue;
    }
    if (m === 0xe2) {
      if (data.length >= 12 && data.toString('latin1', 0, 12) === 'ICC_PROFILE\0') {
        parts.push(buf.subarray(seg.start, seg.end));
      }
      continue;
    }
    // APP0 and APP14 are kept only in their fixed shapes: a JFIF header (its
    // 14 bytes, with any thumbnail after them dropped) and an Adobe block of
    // exactly 12 bytes. Any other content under these markers is a payload the
    // walker does not shape, so the picture is refused.
    if (m === 0xe0) {
      if (data.length < 14 || data.toString('latin1', 0, 5) !== 'JFIF\0') return null;
      parts.push(Buffer.from([0xff, 0xe0, 0x00, 0x10]), data.subarray(0, 14));
      continue;
    }
    if (m === 0xee) {
      if (data.length !== 12 || data.toString('latin1', 0, 5) !== 'Adobe') return null;
      parts.push(buf.subarray(seg.start, seg.end));
      continue;
    }
    if (
      (m >= 0xc0 && m <= 0xcf && m !== 0xc8) ||
      (m >= 0xdb && m <= 0xde) ||
      m === 0xc4 ||
      m === 0xcc
    ) {
      parts.push(buf.subarray(seg.start, seg.end));
    }
    if (m === 0xda) {
      parts.push(buf.subarray(seg.start, seg.scanEnd));
    }
  }
  return { bytes: Buffer.concat(parts), end: segments[segments.length - 1].end };
}

// PNG --------------------------------------------------------------------

// Chunks kept: what a decoder needs, and what decides colour and orientation.
const PNG_KEPT = new Set([
  'IHDR',
  'PLTE',
  'IDAT',
  'IEND',
  'tRNS',
  'cHRM',
  'gAMA',
  'sRGB',
  'iCCP',
  'sBIT',
  'bKGD',
  'pHYs',
  // Animation: how the frames are drawn, so kept (an animation stripped to a still would be wrong).
  'acTL',
  'fcTL',
  'fdAT',
]);

// PNG chunks as { type, start, end } (end just past the CRC), or null.
function pngChunks(buf) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  const chunks = [];
  let pos = 8;
  while (pos + 8 <= buf.length) {
    const length = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const end = pos + 12 + length;
    if (end > buf.length) return null;
    chunks.push({ type, start: pos, end, dataStart: pos + 8, length });
    if (type === 'IEND') return chunks;
    pos = end;
  }
  return null;
}

function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function pngShape(buf) {
  const chunks = pngChunks(buf);
  if (chunks === null) return null;
  const parts = [PNG_SIGNATURE];
  for (const chunk of chunks) {
    if (chunk.type === 'eXIf') {
      const only = orientationOnlyTiff(
        tiffOrientation(buf.subarray(chunk.dataStart, chunk.dataStart + chunk.length))
      );
      if (only) parts.push(pngChunk('eXIf', only));
      continue;
    }
    if (PNG_KEPT.has(chunk.type)) parts.push(buf.subarray(chunk.start, chunk.end));
  }
  return { bytes: Buffer.concat(parts), end: chunks[chunks.length - 1].end };
}

// GIF --------------------------------------------------------------------

// Application extensions kept: the loop count of an animation.
const GIF_KEPT_APPLICATIONS = new Set(['NETSCAPE2.0', 'ANIMEXTS1.0']);

// The end of a run of data sub-blocks that starts at `at`, past its zero
// terminator, or -1.
function gifSubBlocksEnd(buf, at) {
  let p = at;
  while (p < buf.length) {
    const size = buf[p];
    if (size === 0) return p + 1;
    p += 1 + size;
  }
  return -1;
}

function gifShape(buf) {
  if (buf.length < 13) return null;
  const head = buf.toString('latin1', 0, 6);
  if (head !== 'GIF87a' && head !== 'GIF89a') return null;
  const flags = buf[10];
  let pos = 13;
  if (flags & 0x80) pos += 3 * 2 ** ((flags & 7) + 1);
  if (pos > buf.length) return null;
  const parts = [buf.subarray(0, pos)];
  while (pos < buf.length) {
    const sep = buf[pos];
    if (sep === 0x3b) {
      parts.push(Buffer.from([0x3b]));
      return { bytes: Buffer.concat(parts), end: pos + 1 };
    }
    if (sep === 0x21) {
      const label = buf[pos + 1];
      let end;
      if (label === 0xff && buf[pos + 2] === 11) {
        const id = buf.toString('latin1', pos + 3, pos + 14);
        end = gifSubBlocksEnd(buf, pos + 14);
        if (end >= 0 && GIF_KEPT_APPLICATIONS.has(id)) {
          // NETSCAPE2.0 and ANIMEXTS1.0 carry one 3-byte sub-block (id 1, the loop
          // count); any other length is a payload, so the picture is refused.
          if (end !== pos + 19 || buf[pos + 14] !== 3 || buf[pos + 15] !== 1) return null;
          parts.push(buf.subarray(pos, end));
        }
      } else {
        end = gifSubBlocksEnd(buf, pos + 2);
        if (end >= 0 && label === 0xf9) {
          // A graphic control block is exactly 4 data bytes; any other length
          // is a payload the walker does not shape.
          if (buf[pos + 2] !== 4 || end !== pos + 8) return null;
          parts.push(buf.subarray(pos, end));
        }
      }
      if (end < 0) return null;
      pos = end;
      continue;
    }
    if (sep === 0x2c) {
      if (pos + 10 > buf.length) return null;
      const imageFlags = buf[pos + 9];
      let p = pos + 10;
      if (imageFlags & 0x80) p += 3 * 2 ** ((imageFlags & 7) + 1);
      p += 1; // LZW minimum code size
      const end = gifSubBlocksEnd(buf, p);
      if (end < 0) return null;
      parts.push(buf.subarray(pos, end));
      pos = end;
      continue;
    }
    return null;
  }
  return null;
}

// WebP -------------------------------------------------------------------

const WEBP_VP8X_EXIF = 0x08;
const WEBP_VP8X_XMP = 0x04;

// Chunks as { fourcc, start, dataStart, size, end } (end includes padding), or null.
function webpChunks(buf) {
  const chunks = [];
  let pos = 12;
  while (pos < buf.length) {
    if (pos + 8 > buf.length) return null;
    const size = buf.readUInt32LE(pos + 4);
    const end = pos + 8 + size + (size % 2);
    if (end > buf.length) return null;
    chunks.push({
      fourcc: buf.toString('latin1', pos, pos + 4),
      start: pos,
      dataStart: pos + 8,
      size,
      end,
    });
    pos = end;
  }
  return chunks;
}

function webpShape(whole) {
  if (
    whole.length < 12 ||
    whole.toString('latin1', 0, 4) !== 'RIFF' ||
    whole.toString('latin1', 8, 12) !== 'WEBP'
  ) {
    return null;
  }
  // The RIFF size says where the picture ends; a size past the buffer is a
  // truncated file, which is not walked here.
  const declared = 8 + whole.readUInt32LE(4);
  if (declared > whole.length || declared < 12) return null;
  const buf = whole.subarray(0, declared);
  const chunks = webpChunks(buf);
  if (chunks === null) return null;
  const vp8x = chunks.find((c) => c.fourcc === 'VP8X');
  const hasVp8x = vp8x !== undefined && vp8x.size >= 10;
  const exif = chunks.find((c) => c.fourcc === 'EXIF');
  const exifTiff = exif
    ? exifTiffOf(buf.subarray(exif.dataStart, exif.dataStart + exif.size))
    : null;
  const orientation = exif
    ? tiffOrientation(exifTiff ?? buf.subarray(exif.dataStart, exif.dataStart + exif.size))
    : null;
  const only = hasVp8x ? orientationOnlyTiff(orientation) : null;
  const parts = [];
  for (const chunk of chunks) {
    if (chunk.fourcc === 'VP8X' && hasVp8x) {
      const data = Buffer.from(buf.subarray(chunk.dataStart, chunk.dataStart + 10));
      data[0] &= ~(WEBP_VP8X_EXIF | WEBP_VP8X_XMP);
      if (only) data[0] |= WEBP_VP8X_EXIF;
      const header = Buffer.from('VP8X', 'latin1');
      const size = Buffer.alloc(4);
      size.writeUInt32LE(10, 0);
      parts.push(header, size, data);
      if (10 % 2 === 1) parts.push(Buffer.alloc(1));
    } else if (chunk.fourcc === 'EXIF') {
      if (only) {
        const pad = only.length % 2;
        const header = Buffer.from('EXIF', 'latin1');
        const size = Buffer.alloc(4);
        size.writeUInt32LE(only.length, 0);
        parts.push(header, size, only);
        if (pad) parts.push(Buffer.alloc(1));
      }
    } else if (['VP8 ', 'VP8L', 'ALPH', 'ANIM', 'ANMF', 'ICCP'].includes(chunk.fourcc)) {
      parts.push(buf.subarray(chunk.start, chunk.end));
    }
  }
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...parts]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'latin1');
  riff.writeUInt32LE(body.length, 4);
  return { bytes: Buffer.concat([riff, body]), end: declared };
}

// Top-level boxes a HEIF picture is made of. Any other box (free, skip, uuid,
// and so on) can carry data the walker does not shape, so it is refused.
const HEIF_BOXES = new Set(['ftyp', 'meta', 'mdat', 'moov']);

// ISO base media (HEIF): the top-level boxes, walked by their sizes. Returns
// the offset just past the last box, or null when they do not walk.
function heifEnd(buf) {
  let pos = 0;
  while (pos + 8 <= buf.length) {
    if (!HEIF_BOXES.has(buf.toString('latin1', pos + 4, pos + 8))) return null;
    let size = buf.readUInt32BE(pos);
    if (size === 1) {
      if (pos + 16 > buf.length) return null;
      size = Number(buf.readBigUInt64BE(pos + 8));
    } else if (size === 0) {
      return buf.length;
    }
    if (size < 8 || pos + size > buf.length) return null;
    pos += size;
  }
  return pos === buf.length ? pos : null;
}

// Shapes by kind: `shape` gives the stored bytes and `end` the offset where the
// picture's own structure ends; `shape` is null for a kind whose metadata is not
// stripped (its end is still checked). A structure that cannot be walked gives
// no end, so it is not judged here: it is stored as sent and the check decides.
const SHAPERS = Object.freeze({
  [IMAGE_KIND.JPEG]: jpegShape,
  [IMAGE_KIND.PNG]: pngShape,
  [IMAGE_KIND.GIF]: gifShape,
  [IMAGE_KIND.WEBP]: webpShape,
  [IMAGE_KIND.HEIF]: (buf) => {
    const end = heifEnd(buf);
    return end === null ? null : { bytes: buf, end };
  },
});

// The bytes to store for these picture bytes: { bytes } with metadata removed,
// or { refused: true } when the picture has bytes after its own end. Bytes that
// are not a recognised picture, or whose structure cannot be walked, come back
// unchanged.
function storedPictureBytes(input) {
  const buffer = asBuffer(input);
  if (buffer === null) return { bytes: input };
  const kind = recognisedImageKind(buffer);
  if (kind === null) return { bytes: buffer };
  // TIFF has no walker yet: it is stored as sent, metadata and trailing bytes
  // included (see image-kind.md, Gaps). Refusing it is an owner decision.
  if (!SHAPERS[kind]) return { bytes: buffer };
  const shaped = SHAPERS[kind](buffer);
  // A structure that does not walk cannot be stripped or bounded, so it is
  // refused rather than stored as sent.
  if (shaped === null) return { refused: true };
  if (shaped.end < buffer.length) return { refused: true };
  return { bytes: shaped.bytes };
}

module.exports = {
  IMAGE_KIND,
  recognisedImageKind,
  isRecognisedImage,
  isUnreadPicture,
  storedPictureBytes,
  crc32,
};

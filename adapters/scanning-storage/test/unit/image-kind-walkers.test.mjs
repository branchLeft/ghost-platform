import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

// Malformed and edge-case inputs for each picture walker in storedPictureBytes.
// Each case is one branch the walk takes on bytes a real encoder does not emit.

const require = createRequire(import.meta.url);
const { IMAGE_KIND, storedPictureBytes, crc32 } = require('../../src/image-kind.js');

// --- TIFF ---------------------------------------------------------------

function tiff({
  le = true,
  orientation = 6,
  type = 3,
  count = 1,
  valCount = 1,
  tag = 0x0112,
  ifd = 8,
  order,
  length,
} = {}) {
  const out = Buffer.alloc(300);
  const w16 = (at, v) => (le ? out.writeUInt16LE(v, at) : out.writeUInt16BE(v, at));
  const w32 = (at, v) => (le ? out.writeUInt32LE(v, at) : out.writeUInt32BE(v, at));
  out.write(order ?? (le ? 'II' : 'MM'), 0, 'latin1');
  w16(2, 42);
  w32(4, ifd);
  w16(ifd, count);
  w16(ifd + 2, tag);
  w16(ifd + 4, type);
  w32(ifd + 6, valCount);
  w16(ifd + 10, orientation);
  return out.subarray(0, length ?? ifd + 2 + 12 + 4);
}

// JPEG: SOI, one APP1 EXIF segment holding the TIFF block, EOI.
function jpegWithTiff(tiffBlock) {
  const header = Buffer.from([0xff, 0xe1, 0, 0]);
  header.writeUInt16BE(2 + 6 + tiffBlock.length, 2);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    header,
    Buffer.from('Exif\0\0', 'latin1'),
    tiffBlock,
    Buffer.from([0xff, 0xd9]),
  ]);
}

const hasExif = (b) => b.includes(Buffer.from('Exif\0\0', 'latin1'));

describe('JPEG EXIF orientation: every way a TIFF block can carry or lose it', () => {
  it('keeps a little-endian orientation of 6', () => {
    const r = storedPictureBytes(jpegWithTiff(tiff({ orientation: 6 })));
    expect(r.refused).toBeUndefined();
    expect(hasExif(r.bytes)).toBe(true);
  });

  it('keeps a big-endian orientation', () => {
    const r = storedPictureBytes(jpegWithTiff(tiff({ le: false, orientation: 8 })));
    expect(hasExif(r.bytes)).toBe(true);
  });

  it('drops EXIF whose orientation is out of range (0 and 9)', () => {
    expect(hasExif(storedPictureBytes(jpegWithTiff(tiff({ orientation: 0 }))).bytes)).toBe(false);
    expect(hasExif(storedPictureBytes(jpegWithTiff(tiff({ orientation: 9 }))).bytes)).toBe(false);
  });

  it('drops EXIF whose orientation entry is not a SHORT of one value', () => {
    expect(hasExif(storedPictureBytes(jpegWithTiff(tiff({ type: 4 }))).bytes)).toBe(false);
    expect(hasExif(storedPictureBytes(jpegWithTiff(tiff({ valCount: 2 }))).bytes)).toBe(false);
  });

  it('drops EXIF whose first directory lies outside the block', () => {
    expect(hasExif(storedPictureBytes(jpegWithTiff(tiff({ ifd: 200, length: 26 }))).bytes)).toBe(
      false
    );
  });

  it('drops EXIF whose directory entry runs past the block', () => {
    // Two entries, the first not the orientation: the second lies past the block.
    const block = tiff({ count: 2, tag: 0x0100 });
    expect(hasExif(storedPictureBytes(jpegWithTiff(block)).bytes)).toBe(false);
  });

  it('drops EXIF with an unknown byte order or a block shorter than a header', () => {
    expect(hasExif(storedPictureBytes(jpegWithTiff(tiff({ order: 'XX' }))).bytes)).toBe(false);
    expect(hasExif(storedPictureBytes(jpegWithTiff(Buffer.from('II*\0'))).bytes)).toBe(false);
  });

  it('drops EXIF with a non-Exif APP1 segment (an XMP packet)', () => {
    const xmp = Buffer.from('http://ns.adobe.com/xap/1.0/\0<x/>', 'latin1');
    const header = Buffer.from([0xff, 0xe1, 0, 0]);
    header.writeUInt16BE(2 + xmp.length, 2);
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), header, xmp, Buffer.from([0xff, 0xd9])]);
    const r = storedPictureBytes(jpeg);
    expect(r.refused).toBeUndefined();
    expect(r.bytes.includes(xmp)).toBe(false);
  });
});

// --- JPEG segment walk ----------------------------------------------------

function jpeg(...parts) {
  return Buffer.concat(parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p))));
}
const segment = (marker, data) => {
  const h = Buffer.from([0xff, marker, 0, 0]);
  h.writeUInt16BE(2 + data.length, 2);
  return Buffer.concat([h, data]);
};

describe('JPEG segment walk: fill bytes, bad markers and truncated segments', () => {
  it('skips fill bytes (0xFF 0xFF) before a marker and keeps the frame', () => {
    const j = jpeg([0xff, 0xd8, 0xff, 0xff], segment(0xc0, Buffer.alloc(6)), [0xff, 0xd9]);
    const r = storedPictureBytes(j);
    expect(r.refused).toBeUndefined();
    expect(r.bytes.includes(Buffer.from([0xff, 0xc0]))).toBe(true);
  });

  it('leaves unchanged a JPEG with a restart or stuffed marker straight after SOI', () => {
    const j = jpeg([0xff, 0xd8, 0xff, 0xd0], [0xff, 0xd9]);
    expect(storedPictureBytes(j).bytes.equals(j)).toBe(true);
  });

  it('leaves unchanged a JPEG with a segment length below two', () => {
    const j = jpeg([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01], [0xff, 0xd9]);
    expect(storedPictureBytes(j).bytes.equals(j)).toBe(true);
  });

  it('leaves unchanged a JPEG whose segment runs past the end', () => {
    const j = jpeg([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x40], Buffer.alloc(4));
    expect(storedPictureBytes(j).bytes.equals(j)).toBe(true);
  });

  it('leaves unchanged a JPEG with a segment header cut short', () => {
    const j = jpeg([0xff, 0xd8, 0xff, 0xdb, 0x00]);
    expect(storedPictureBytes(j).bytes.equals(j)).toBe(true);
  });

  it('leaves unchanged a JPEG whose scan has no end marker', () => {
    const sos = segment(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0]));
    const j = jpeg([0xff, 0xd8], sos, [0x12, 0x34, 0x56]);
    expect(storedPictureBytes(j).bytes.equals(j)).toBe(true);
  });

  it('keeps a scan with stuffed bytes, restart markers and fill, and the end marker', () => {
    const sos = segment(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0]));
    const scan = Buffer.from([0x12, 0xff, 0x00, 0xff, 0xd0, 0xff, 0xff, 0x56]);
    const j = jpeg([0xff, 0xd8], sos, scan, [0xff, 0xd9]);
    const r = storedPictureBytes(j);
    expect(r.bytes.includes(scan)).toBe(true);
  });

  it('keeps ICC profile (APP2) and drops other APP2 data, comments and the JPEG-extension frame', () => {
    const icc = segment(
      0xe2,
      Buffer.concat([Buffer.from('ICC_PROFILE\0', 'latin1'), Buffer.alloc(4)])
    );
    const other = segment(0xe2, Buffer.from('FPXR\0other', 'latin1'));
    const com = segment(0xfe, Buffer.from('hello', 'latin1'));
    const jpgExt = segment(0xc8, Buffer.alloc(6));
    const app14 = segment(0xee, Buffer.from('Adobe\0\0\0\0\0\0\0', 'latin1'));
    const dht = segment(0xc4, Buffer.alloc(4));
    const j = jpeg([0xff, 0xd8], icc, other, com, jpgExt, app14, dht, [0xff, 0xd9]);
    const bytes = storedPictureBytes(j).bytes;
    expect(bytes.includes(icc)).toBe(true);
    expect(bytes.includes(other)).toBe(false);
    expect(bytes.includes(com)).toBe(false);
    expect(bytes.includes(jpgExt)).toBe(false);
    expect(bytes.includes(app14)).toBe(true);
    expect(bytes.includes(dht)).toBe(true);
  });

  it('refuses bytes after a JPEG end marker that are not a stored picture', () => {
    const j = jpeg([0xff, 0xd8], segment(0xc0, Buffer.alloc(6)), [0xff, 0xd9], [0x00, 0x01]);
    expect(storedPictureBytes(j)).toEqual({ refused: true });
  });
});

// --- PNG --------------------------------------------------------------------

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
const IHDR = pngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0]));
const IEND = pngChunk('IEND', Buffer.alloc(0));

describe('PNG chunk walk: EXIF chunks and chunks that cannot be walked', () => {
  it('replaces an eXIf chunk with an orientation-only one, or drops it when it has none', () => {
    const kept = Buffer.concat([PNG_SIG, IHDR, pngChunk('eXIf', tiff({ orientation: 3 })), IEND]);
    expect(storedPictureBytes(kept).bytes.includes(Buffer.from('eXIf', 'latin1'))).toBe(true);

    const none = Buffer.concat([PNG_SIG, IHDR, pngChunk('eXIf', tiff({ orientation: 0 })), IEND]);
    expect(storedPictureBytes(none).bytes.includes(Buffer.from('eXIf', 'latin1'))).toBe(false);
  });

  it('drops text chunks and keeps the rest', () => {
    const text = pngChunk('tEXt', Buffer.from('Comment\0hi', 'latin1'));
    const png = Buffer.concat([PNG_SIG, IHDR, text, IEND]);
    const bytes = storedPictureBytes(png).bytes;
    expect(bytes.includes(text)).toBe(false);
    expect(bytes.includes(IHDR)).toBe(true);
  });

  it('leaves unchanged a PNG whose chunk runs past the end', () => {
    const bad = Buffer.concat([PNG_SIG, IHDR, Buffer.from([0, 0, 1, 0, 0x49, 0x44])]);
    expect(storedPictureBytes(bad).bytes.equals(bad)).toBe(true);
  });

  it('leaves unchanged a PNG with no IEND chunk', () => {
    const noEnd = Buffer.concat([PNG_SIG, IHDR]);
    expect(storedPictureBytes(noEnd).bytes.equals(noEnd)).toBe(true);
  });
});

// --- GIF --------------------------------------------------------------------

function gifHeader({ globalTable = false } = {}) {
  const h = Buffer.from('GIF89a', 'latin1');
  const screen = Buffer.from([1, 0, 1, 0, globalTable ? 0x80 : 0, 0, 0]);
  return Buffer.concat([h, screen, globalTable ? Buffer.alloc(6, 7) : Buffer.alloc(0)]);
}
const gifImage = (flags = 0) => {
  const head = Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, flags]);
  const table = flags & 0x80 ? Buffer.alloc(6, 9) : Buffer.alloc(0);
  return Buffer.concat([head, table, Buffer.from([2, 1, 0x44, 0])]);
};
const gifComment = Buffer.from([0x21, 0xfe, 3, 0x61, 0x62, 0x63, 0]);
const gifGce = Buffer.from([0x21, 0xf9, 4, 0, 0, 0, 0, 0]);
const gifNetscape = Buffer.concat([
  Buffer.from([0x21, 0xff, 11]),
  Buffer.from('NETSCAPE2.0', 'latin1'),
  Buffer.from([3, 1, 0, 0, 0]),
]);
const TRAILER = Buffer.from([0x3b]);

describe('GIF walk: extensions, colour tables and malformed blocks', () => {
  it('keeps graphics control and the loop count, and drops comments', () => {
    const g = Buffer.concat([gifHeader(), gifComment, gifGce, gifNetscape, gifImage(), TRAILER]);
    const bytes = storedPictureBytes(g).bytes;
    expect(bytes.includes(gifComment)).toBe(false);
    expect(bytes.includes(gifGce)).toBe(true);
    expect(bytes.includes(gifNetscape)).toBe(true);
  });

  it('drops an application extension that is not a loop count', () => {
    const other = Buffer.concat([
      Buffer.from([0x21, 0xff, 11]),
      Buffer.from('XYZ1.0TESTX', 'latin1'),
      Buffer.from([1, 9, 0]),
    ]);
    const g = Buffer.concat([gifHeader(), other, gifImage(), TRAILER]);
    expect(storedPictureBytes(g).bytes.includes(other)).toBe(false);
  });

  it('walks an application block whose header is not the eleven-byte form', () => {
    const odd = Buffer.from([0x21, 0xff, 5, 1, 2, 3, 4, 5, 0]);
    const g = Buffer.concat([gifHeader(), odd, gifImage(), TRAILER]);
    expect(storedPictureBytes(g).refused).toBeUndefined();
  });

  it('walks an image with a local colour table', () => {
    const g = Buffer.concat([gifHeader(), gifImage(0x80), TRAILER]);
    expect(storedPictureBytes(g).refused).toBeUndefined();
  });

  it('walks a file with a global colour table', () => {
    const g = Buffer.concat([gifHeader({ globalTable: true }), gifImage(), TRAILER]);
    expect(storedPictureBytes(g).refused).toBeUndefined();
  });

  it('leaves unchanged a GIF whose global colour table is cut short', () => {
    const cut = Buffer.concat([gifHeader({ globalTable: true }).subarray(0, 15)]);
    const g = Buffer.concat([cut, Buffer.from([0x3b])]);
    expect(storedPictureBytes(g).bytes.equals(g)).toBe(true);
  });

  it('leaves unchanged a GIF with an unknown block separator', () => {
    const g = Buffer.concat([gifHeader(), Buffer.from([0x99, 0x00]), TRAILER]);
    expect(storedPictureBytes(g).bytes.equals(g)).toBe(true);
  });

  it('leaves unchanged a GIF whose image descriptor is cut short', () => {
    const g = Buffer.concat([gifHeader(), Buffer.from([0x2c, 0, 0, 0])]);
    expect(storedPictureBytes(g).bytes.equals(g)).toBe(true);
  });

  it('leaves unchanged a GIF whose extension sub-blocks never end', () => {
    const g = Buffer.concat([gifHeader(), Buffer.from([0x21, 0xf9, 4, 0, 0])]);
    expect(storedPictureBytes(g).bytes.equals(g)).toBe(true);
  });

  it('leaves unchanged a GIF whose image data never ends', () => {
    const g = Buffer.concat([
      gifHeader(),
      Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 5, 1, 2]),
    ]);
    expect(storedPictureBytes(g).bytes.equals(g)).toBe(true);
  });

  it('leaves unchanged a GIF with no trailer', () => {
    const g = Buffer.concat([gifHeader(), gifImage()]);
    expect(storedPictureBytes(g).bytes.equals(g)).toBe(true);
  });
});

// --- WebP -------------------------------------------------------------------

function riff(chunks) {
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...chunks]);
  const head = Buffer.alloc(8);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}
function webpChunk(fourcc, data) {
  const h = Buffer.alloc(8);
  h.write(fourcc, 0, 'latin1');
  h.writeUInt32LE(data.length, 4);
  const pad = data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0);
  return Buffer.concat([h, data, pad]);
}
const vp8l = webpChunk('VP8L', Buffer.from([0x2f, 0, 0, 0, 0]));

describe('WebP walk: extended headers, EXIF and malformed RIFF sizes', () => {
  it('keeps a VP8X orientation with its EXIF chunk, and drops unknown chunks', () => {
    const vp8x = webpChunk('VP8X', Buffer.from([0x08, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    const exif = webpChunk('EXIF', tiff({ orientation: 5 }));
    const unknown = webpChunk('ZZZZ', Buffer.from([1, 2, 3]));
    const w = riff([vp8x, exif, unknown, vp8l]);
    const bytes = storedPictureBytes(w).bytes;
    expect(bytes.includes(Buffer.from('EXIF', 'latin1'))).toBe(true);
    expect(bytes.includes(Buffer.from('ZZZZ', 'latin1'))).toBe(false);
  });

  it('drops a short VP8X chunk and EXIF it cannot use', () => {
    const vp8x = webpChunk('VP8X', Buffer.from([0x08, 0, 0, 0]));
    const exif = webpChunk('EXIF', tiff({ orientation: 5 }));
    const w = riff([vp8x, exif, vp8l]);
    const bytes = storedPictureBytes(w).bytes;
    expect(bytes.includes(Buffer.from('EXIF', 'latin1'))).toBe(false);
  });

  it('reads an EXIF chunk that is not wrapped in an Exif header', () => {
    const vp8x = webpChunk('VP8X', Buffer.from([0x08, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    const exif = webpChunk('EXIF', tiff({ orientation: 2 }));
    const bytes = storedPictureBytes(riff([vp8x, exif, vp8l])).bytes;
    expect(bytes.includes(Buffer.from('EXIF', 'latin1'))).toBe(true);
  });

  it('leaves unchanged a WebP whose RIFF size runs past the file', () => {
    const w = riff([vp8l]);
    w.writeUInt32LE(w.length + 50, 4);
    expect(storedPictureBytes(w).bytes.equals(w)).toBe(true);
  });

  it('leaves unchanged a WebP whose RIFF size is too small to hold a picture', () => {
    const w = riff([vp8l]);
    w.writeUInt32LE(0, 4);
    expect(storedPictureBytes(w).bytes.equals(w)).toBe(true);
  });

  it('leaves unchanged a WebP whose chunk runs past the RIFF size', () => {
    const bad = Buffer.from('RIFF', 'latin1');
    const tail = Buffer.from('WEBPVP8L\xff\xff\x00\x00', 'latin1');
    const w = Buffer.concat([bad, Buffer.from([tail.length, 0, 0, 0]), tail]);
    expect(storedPictureBytes(w).bytes.equals(w)).toBe(true);
  });

  it('leaves unchanged a WebP with a trailing fragment too short for a chunk header', () => {
    const w = riff([vp8l, Buffer.from([1, 2, 3])]);
    expect(storedPictureBytes(w).bytes.equals(w)).toBe(true);
  });
});

// --- HEIF ---------------------------------------------------------------

function box(type, payload) {
  const h = Buffer.alloc(8);
  h.writeUInt32BE(8 + payload.length, 0);
  h.write(type, 4, 'latin1');
  return Buffer.concat([h, payload]);
}
const ftyp = box('ftyp', Buffer.from('heic\0\0\0\0mif1', 'latin1'));

describe('HEIF box walk: sizes that do not walk', () => {
  it('leaves unchanged a HEIF whose box runs past the end', () => {
    const h = Buffer.concat([ftyp, Buffer.from([0, 0, 0, 0xff, 0x6d, 0x64, 0x61, 0x74])]);
    expect(storedPictureBytes(h).bytes.equals(h)).toBe(true);
  });

  it('leaves unchanged a HEIF with a box smaller than its own header', () => {
    const h = Buffer.concat([ftyp, Buffer.from([0, 0, 0, 4, 0x6d, 0x64, 0x61, 0x74])]);
    expect(storedPictureBytes(h).bytes.equals(h)).toBe(true);
  });

  it('leaves unchanged a HEIF with a 64-bit box too short for its size field', () => {
    const h = Buffer.concat([ftyp, Buffer.from([0, 0, 0, 1, 0x6d, 0x64, 0x61, 0x74, 0, 0, 0, 0])]);
    expect(storedPictureBytes(h).bytes.equals(h)).toBe(true);
  });

  it('leaves unchanged a HEIF with stray bytes after the last box', () => {
    const h = Buffer.concat([ftyp, Buffer.from([1, 2, 3, 4])]);
    expect(storedPictureBytes(h).bytes.equals(h)).toBe(true);
  });
});

// Sanity: the kinds used above are the ones the walkers are for.
describe('kinds used by these walkers', () => {
  it('names the kinds this file exercises', () => {
    expect(IMAGE_KIND.JPEG).toBeDefined();
    expect(IMAGE_KIND.PNG).toBeDefined();
    expect(IMAGE_KIND.GIF).toBeDefined();
    expect(IMAGE_KIND.WEBP).toBeDefined();
    expect(IMAGE_KIND.HEIF).toBeDefined();
  });
});

// --- Edge cases: short headers, unterminated blocks, EXIF without VP8X ----

describe('picture walks: headers and blocks cut short', () => {
  it('drops a JPEG APP1 segment too short to hold the Exif header', () => {
    const app1 = segment(0xe1, Buffer.from('Ex', 'latin1'));
    const j = jpeg([0xff, 0xd8], app1, [0xff, 0xd9]);
    const bytes = storedPictureBytes(j).bytes;
    expect(bytes.includes(app1)).toBe(false);
  });

  it('leaves unchanged a JPEG that ends inside a segment header', () => {
    const j = jpeg([0xff, 0xd8, 0xff, 0xe0]);
    expect(storedPictureBytes(j).bytes.equals(j)).toBe(true);
  });

  it('drops an APP2 segment too short to name an ICC profile', () => {
    const short = segment(0xe2, Buffer.from('ICC', 'latin1'));
    const j = jpeg([0xff, 0xd8], short, [0xff, 0xd9]);
    expect(storedPictureBytes(j).bytes.includes(short)).toBe(false);
  });

  it('leaves unchanged a GIF with fewer than thirteen bytes', () => {
    const g = Buffer.from('GIF89a\x01\x00', 'latin1');
    expect(storedPictureBytes(g).bytes.equals(g)).toBe(true);
  });

  it('leaves unchanged a GIF whose local colour table is cut short', () => {
    const g = Buffer.concat([gifHeader(), Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x80, 1, 2])]);
    expect(storedPictureBytes(g).bytes.equals(g)).toBe(true);
  });

  it('leaves unchanged a GIF whose application extension never ends', () => {
    const open = Buffer.concat([
      Buffer.from([0x21, 0xff, 11]),
      Buffer.from('NETSCAPE2.0', 'latin1'),
      Buffer.from([3, 1, 0]),
    ]);
    const g = Buffer.concat([gifHeader(), open]);
    expect(storedPictureBytes(g).bytes.equals(g)).toBe(true);
  });

  it('drops EXIF in a WebP file with no extended header, since it cannot be marked', () => {
    const exif = webpChunk('EXIF', tiff({ orientation: 5 }));
    const bytes = storedPictureBytes(riff([exif, vp8l])).bytes;
    expect(bytes.includes(Buffer.from('EXIF', 'latin1'))).toBe(false);
  });

  it('keeps a WebP extended header with no EXIF chunk', () => {
    const vp8x = webpChunk('VP8X', Buffer.from([0x08, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    const bytes = storedPictureBytes(riff([vp8x, vp8l])).bytes;
    expect(bytes.includes(Buffer.from('VP8X', 'latin1'))).toBe(true);
    expect(bytes.includes(Buffer.from('EXIF', 'latin1'))).toBe(false);
  });

  it('leaves unchanged a HEIF whose 64-bit box header is cut short', () => {
    const h = Buffer.concat([ftyp, Buffer.from([0, 0, 0, 1, 0x6d, 0x64, 0x61, 0x74])]);
    expect(storedPictureBytes(h).bytes.equals(h)).toBe(true);
  });
});

describe('picture walks: remaining header and version branches', () => {
  it('leaves unchanged a JPEG whose last byte is a fill byte with no marker after it', () => {
    const j = Buffer.from([0xff, 0xd8, 0xff, 0xff]);
    expect(storedPictureBytes(j).bytes.equals(j)).toBe(true);
  });

  it('keeps a GIF87a picture as sent with its image', () => {
    const head = Buffer.from('GIF87a', 'latin1');
    const g = Buffer.concat([head, Buffer.from([1, 0, 1, 0, 0, 0, 0]), gifImage(), TRAILER]);
    expect(storedPictureBytes(g).bytes.equals(g)).toBe(true);
  });

  it('leaves unchanged a WebP whose trailing four bytes are inside the RIFF size but hold no chunk', () => {
    const w = riff([vp8l, Buffer.from([1, 2, 3, 4])]);
    expect(storedPictureBytes(w).bytes.equals(w)).toBe(true);
  });

  it('keeps a WebP with an extended header and EXIF, dropping an EXIF with no orientation', () => {
    const vp8x = webpChunk('VP8X', Buffer.from([0x08, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    const exif = webpChunk('EXIF', tiff({ orientation: 0 }));
    const bytes = storedPictureBytes(riff([vp8x, exif, vp8l])).bytes;
    expect(bytes.includes(Buffer.from('EXIF', 'latin1'))).toBe(false);
    expect(bytes.includes(Buffer.from('VP8X', 'latin1'))).toBe(true);
  });

  it('leaves unchanged a HEIF whose 64-bit box is smaller than its header', () => {
    const h = Buffer.concat([
      ftyp,
      Buffer.from([0, 0, 0, 1, 0x6d, 0x64, 0x61, 0x74, 0, 0, 0, 0, 0, 0, 0, 4]),
    ]);
    expect(storedPictureBytes(h).bytes.equals(h)).toBe(true);
  });
});

describe('storedPictureBytes: inputs that are not stored as a shaped picture', () => {
  it('passes a value that is not bytes straight back', () => {
    expect(storedPictureBytes('not bytes').bytes).toBe('not bytes');
    expect(storedPictureBytes(undefined).bytes).toBeUndefined();
  });

  it('accepts a typed array view of a picture and shapes it as a buffer', () => {
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0])),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
    const view = new Uint8Array(png);
    const r = storedPictureBytes(view);
    expect(Buffer.isBuffer(r.bytes)).toBe(true);
    expect(r.bytes.equals(png)).toBe(true);
  });

  it('passes a TIFF picture through unchanged, since it has no shaper', () => {
    const t = tiff({ orientation: 6 });
    expect(storedPictureBytes(t).bytes.equals(t)).toBe(true);
  });

  it('passes bytes that are not any picture unchanged', () => {
    const text = Buffer.from('plain words, no picture here at all');
    expect(storedPictureBytes(text).bytes.equals(text)).toBe(true);
  });
});

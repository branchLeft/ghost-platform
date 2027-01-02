// Branch edges of the GIF and PNG walkers that the walker suite does not reach:
// unknown application extensions are dropped, a PNG eXIf that is not an
// orientation-only block is dropped, an unlisted PNG chunk is dropped, and a
// PNG with no IEND is refused.
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { storedPictureBytes, crc32 } = require('../../src/image-kind.js');

const TRAILER = Buffer.from([0x3b]);

function gifHeader() {
  return Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.from([1, 0, 1, 0, 0, 0, 0])]);
}

const gifImage = Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 1, 0x44, 0]);

function gifAppExtension(id, subBlocks) {
  return Buffer.concat([
    Buffer.from([0x21, 0xff, 11]),
    Buffer.from(id, 'latin1'),
    ...subBlocks,
    Buffer.from([0]),
  ]);
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

const IHDR = pngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0]));
const IDAT = pngChunk('IDAT', Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]));
const IEND = pngChunk('IEND', Buffer.alloc(0));

describe('GIF walk: application extensions that are not kept', () => {
  it('drops an application extension it does not keep and stores the rest', () => {
    const other = gifAppExtension('XMP DataXMP', [Buffer.from([3, 1, 2, 3])]);
    const g = Buffer.concat([gifHeader(), other, gifImage, TRAILER]);
    const result = storedPictureBytes(g);
    expect(result.refused).toBeUndefined();
    expect(result.bytes.includes(other)).toBe(false);
    expect(result.bytes.includes(gifImage)).toBe(true);
  });

  it('drops an application extension whose block size is not eleven', () => {
    const odd = Buffer.concat([
      Buffer.from([0x21, 0xff, 5]),
      Buffer.from('ABCDE', 'latin1'),
      Buffer.from([0]),
    ]);
    const g = Buffer.concat([gifHeader(), odd, gifImage, TRAILER]);
    const result = storedPictureBytes(g);
    expect(result.refused).toBeUndefined();
    expect(result.bytes.includes(odd)).toBe(false);
  });

  it('refuses a kept loop-count extension whose sub-block has the wrong identifier', () => {
    const bad = gifAppExtension('NETSCAPE2.0', [Buffer.from([3, 2, 0, 0])]);
    const g = Buffer.concat([gifHeader(), bad, gifImage, TRAILER]);
    expect(storedPictureBytes(g)).toEqual({ refused: true });
  });
});

describe('PNG walk: chunks that are dropped or refused', () => {
  it('drops an eXIf chunk that is not an orientation-only block', () => {
    const exif = pngChunk('eXIf', Buffer.from([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 0]));
    const png = Buffer.concat([PNG_SIGNATURE, IHDR, exif, IDAT, IEND]);
    const result = storedPictureBytes(png);
    expect(result.refused).toBeUndefined();
    expect(result.bytes.includes(exif)).toBe(false);
    expect(result.bytes.includes(IDAT)).toBe(true);
  });

  it('drops an unlisted text chunk and keeps the image chunks', () => {
    const text = pngChunk('tEXt', Buffer.from('Comment\0hello', 'latin1'));
    const png = Buffer.concat([PNG_SIGNATURE, IHDR, text, IDAT, IEND]);
    const result = storedPictureBytes(png);
    expect(result.refused).toBeUndefined();
    expect(result.bytes.includes(text)).toBe(false);
    expect(result.bytes.includes(IHDR)).toBe(true);
  });

  it('refuses a PNG that ends without an IEND chunk', () => {
    const png = Buffer.concat([PNG_SIGNATURE, IHDR, IDAT]);
    expect(storedPictureBytes(png)).toEqual({ refused: true });
  });
});

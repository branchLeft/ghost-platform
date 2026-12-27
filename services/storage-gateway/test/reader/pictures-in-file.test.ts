import { describe, expect, it } from 'vitest';
import { crc32 } from 'node:zlib';
import {
  fingerprintEveryPicture,
  mpfListedOffsets,
  type PictureAnswer,
} from '../../src/reader/pictures-in-file.js';
import { pictureEnd } from '../../src/pictures/readable.js';
import { memorySource } from '../../src/pictures/source.js';
import * as bytes from '../support/picture-bytes.js';

// Every picture in a file gets its own print, in file order. The fingerprint of a
// picture here is a stand-in that records the picture's length, so a test can see
// exactly which slices were read. The real fingerprint is in compiled-reader.test.ts.

const seen: number[] = [];
async function stand(picture: Buffer): Promise<PictureAnswer> {
  seen.push(picture.length);
  return { ok: true, prints: [{ hash: `H${picture.length}`, quality: 1 }] };
}

function walk(file: Buffer) {
  seen.length = 0;
  return fingerprintEveryPicture(file, stand);
}

/** Bytes the APP2 segment with its MPF index takes, as phonePhoto builds it. */
const APP2_BYTES = 90;
/** The TIFF header of the MPF index starts this far into a phone photo. */
const TIFF_AT = 10;

/** A JPEG with an MPF index (APP2) that lists a second picture at `secondaryAt` bytes from the photo's start. */
function phonePhoto(secondaryAt: number): Buffer {
  const primary = bytes.jpeg();
  const tiff = Buffer.alloc(8 + 2 + 3 * 12 + 4 + 32);
  // TIFF header, offsets relative to its own start.
  tiff.write('MM', 0, 'latin1');
  tiff.writeUInt16BE(0x002a, 2);
  tiff.writeUInt32BE(8, 4);
  const ifd = 8;
  tiff.writeUInt16BE(3, ifd);
  const entry = (at: number, tag: number, type: number, count: number, value: number): void => {
    tiff.writeUInt16BE(tag, at);
    tiff.writeUInt16BE(type, at + 2);
    tiff.writeUInt32BE(count, at + 4);
    tiff.writeUInt32BE(value, at + 8);
  };
  const data = ifd + 2 + 3 * 12 + 4;
  entry(ifd + 2, 0xb000, 7, 4, 0x30313030);
  entry(ifd + 2 + 12, 0xb001, 4, 1, 2);
  entry(ifd + 2 + 24, 0xb002, 7, 32, data);
  tiff.writeUInt32BE(0, ifd + 2 + 36);
  // Entry 0 is the primary (offset 0); entry 1 the secondary, offset from the TIFF header.
  tiff.writeUInt32BE(secondaryAt - TIFF_AT, data + 16 + 8);
  const body = Buffer.concat([Buffer.from('MPF\0', 'latin1'), tiff]);
  const app2 = Buffer.concat([Buffer.from([0xff, 0xe2, 0, body.length + 2]), body]);
  return Buffer.concat([primary.subarray(0, 2), app2, primary.subarray(2)]);
}

describe('the picture structure reader gives where a picture ends', () => {
  it('ends a JPEG at its end-of-image marker, leaving what follows', async () => {
    const jpeg = bytes.jpeg();
    const file = Buffer.concat([jpeg, Buffer.from('trailing')]);
    expect(await pictureEnd('jpeg', memorySource(file))).toBe(jpeg.length);
  });

  it('ends a PNG after its IEND chunk', async () => {
    const png = bytes.png();
    expect(await pictureEnd('png', memorySource(Buffer.concat([png, png])))).toBe(png.length);
  });
});

describe('every picture in a file gets a print', () => {
  it('fingerprints one picture', async () => {
    const jpeg = bytes.jpeg();
    expect(await walk(jpeg)).toEqual({
      ok: true,
      prints: [{ hash: `H${jpeg.length}`, quality: 1 }],
    });
  });

  it('fingerprints a JPEG and the JPEG behind it, not only the first (sabotage target)', async () => {
    const first = bytes.jpeg();
    const second = bytes.png(); // a different picture, of a different length
    expect(second.length).not.toBe(first.length);
    const result = await walk(Buffer.concat([first, second]));
    expect(seen).toEqual([first.length, second.length]);
    expect(result).toEqual({
      ok: true,
      prints: [
        { hash: `H${first.length}`, quality: 1 },
        { hash: `H${second.length}`, quality: 1 },
      ],
    });
  });

  it('fingerprints a PNG followed by a JPEG', async () => {
    const png = bytes.png();
    const jpeg = bytes.jpeg();
    const result = await walk(Buffer.concat([png, jpeg]));
    expect(seen).toEqual([png.length, jpeg.length]);
    expect(result.ok).toBe(true);
  });

  it('takes the MPF-listed picture of a phone photo, even with bytes between it and the first', async () => {
    const photoLength = bytes.jpeg().length + APP2_BYTES;
    const junk = Buffer.alloc(10, 0x42);
    const second = bytes.jpeg();
    const file = Buffer.concat([phonePhoto(photoLength + junk.length), junk, second]);
    const result = await walk(file);
    expect(result.ok).toBe(true);
    expect(seen).toEqual([photoLength, second.length]);
  });

  it('takes a phone photo whose second picture directly follows it', async () => {
    const photoLength = bytes.jpeg().length + APP2_BYTES;
    const second = bytes.jpeg();
    const result = await walk(Buffer.concat([phonePhoto(photoLength), second]));
    expect(result.ok).toBe(true);
    expect(seen).toEqual([photoLength, second.length]);
  });

  it('ignores bytes after the last picture that do not begin like one', async () => {
    const jpeg = bytes.jpeg();
    const result = await walk(Buffer.concat([jpeg, Buffer.from('a video follows the still')]));
    expect(result).toEqual({ ok: true, prints: [{ hash: `H${jpeg.length}`, quality: 1 }] });
  });

  it('refuses the file when bytes behind a picture begin like a picture and do not open as one', async () => {
    const broken = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x00, 0x01]);
    expect(await walk(Buffer.concat([bytes.jpeg(), broken]))).toEqual({
      ok: false,
      reason: 'unreadable',
    });
  });

  it('refuses the file when a JPEG behind a PNG is cut short: it does not open', async () => {
    const cut = bytes.jpeg().subarray(0, 40);
    expect(await walk(Buffer.concat([bytes.png(), cut]))).toEqual({
      ok: false,
      reason: 'unreadable',
    });
  });

  it('passes over an MPF entry that names bytes which are not a picture', async () => {
    const photoLength = bytes.jpeg().length + APP2_BYTES;
    const result = await walk(Buffer.concat([phonePhoto(photoLength + 5), Buffer.alloc(40, 0x41)]));
    expect(result.ok && result.prints.length).toBe(1);
  });

  it('refuses a file that is not a picture at its start', async () => {
    expect(await walk(Buffer.from('plain text, not a picture'))).toEqual({
      ok: false,
      reason: 'not-an-image',
    });
  });

  it('refuses a file of more than 300 pictures', async () => {
    const png = bytes.png();
    const file = Buffer.concat(Array.from({ length: 301 }, () => png));
    expect(await walk(file)).toEqual({ ok: false, reason: 'too-many' });
  });

  it('refuses a picture whose frames the child will not take as too many', async () => {
    const result = await fingerprintEveryPicture(bytes.jpeg(), async () => ({
      ok: false,
      reason: 'too-many-frames',
    }));
    expect(result).toEqual({ ok: false, reason: 'too-many' });
  });
});

describe('the MPF index', () => {
  it('lists the offsets after the first picture and nothing for a JPEG without one', () => {
    const file = phonePhoto(150);
    expect(mpfListedOffsets(file)).toEqual([150]);
    expect(mpfListedOffsets(bytes.jpeg())).toEqual([]);
  });

  it('lists nothing for an index that does not parse', () => {
    const file = phonePhoto(150);
    const broken = Buffer.from(file);
    broken.write('XX', broken.indexOf('MPF') + 4, 'latin1');
    expect(mpfListedOffsets(broken)).toEqual([]);
  });
});

// Every start of an accepted format after the first picture is looked for, at every byte, not only
// where the picture before it ends (review 0964a841, High 1). Each start that opens as a picture is
// fingerprinted; a start that does not open is no picture and is passed over.
describe('every start of a picture after the first is found, wherever the gap is', () => {
  const gap = (n: number): Buffer => Buffer.alloc(n, 0x00);

  it.each([
    ['one zero byte', 1],
    ['two bytes', 2],
    ['4,096 bytes', 4096],
  ])('fingerprints a JPEG, %s, and a second JPEG', async (_name, n) => {
    const first = bytes.jpeg();
    const second = bytes.jpeg();
    const result = await walk(Buffer.concat([first, gap(n), second]));
    expect(seen).toEqual([first.length, second.length]);
    expect(result.ok).toBe(true);
  });

  it('finds a GIF behind a JPEG, with a gap', async () => {
    const first = bytes.jpeg();
    const gif = bytes.gif(1);
    const result = await walk(Buffer.concat([first, gap(7), gif]));
    expect(seen).toEqual([first.length, gif.length]);
    expect(result.ok).toBe(true);
  });

  it('refuses the file when a second start does not open, even with a third picture behind it', async () => {
    const first = bytes.jpeg();
    // A JPEG whose header parses but whose end is missing: a damaged picture, not a stray signature.
    const broken = bytes.jpeg().subarray(0, -2);
    const third = bytes.png();
    expect(await walk(Buffer.concat([first, gap(3), broken, third]))).toEqual({
      ok: false,
      reason: 'unreadable',
    });
  });

  it('refuses the file when a second picture is refused as unreadable, even with a third behind it', async () => {
    const first = bytes.jpeg();
    const second = bytes.png();
    const third = bytes.gif(1);
    const refuseSecond = async (picture: Buffer): Promise<PictureAnswer> =>
      picture.length === second.length
        ? { ok: false, reason: 'unreadable' }
        : { ok: true, prints: [{ hash: `H${picture.length}`, quality: 1 }] };
    expect(
      await fingerprintEveryPicture(Buffer.concat([first, second, third]), refuseSecond)
    ).toEqual({ ok: false, reason: 'unreadable' });
  });

  it('fingerprints the thumbnail a JPEG carries in its metadata, as a picture of its own', async () => {
    const thumb = bytes.jpeg();
    const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), thumb]);
    const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, 0, body.length + 2]), body]);
    const photo = bytes.jpeg();
    const outer = Buffer.concat([photo.subarray(0, 2), app1, photo.subarray(2)]);
    const result = await walk(outer);
    expect(seen).toEqual([outer.length, thumb.length]);
    expect(result.ok).toBe(true);
  });
});

/** An animated PNG: the same picture with an acTL chunk, so the reader's structure walk does not take it. */
function animatedPng(): Buffer {
  const base = bytes.png();
  const body = Buffer.concat([Buffer.from('acTL', 'latin1'), be32(2), be32(0)]);
  const acTL = Buffer.concat([be32(8), body, be32(crc32(body))]);
  const at = base.indexOf(Buffer.from('IDAT', 'latin1')) - 4;
  return Buffer.concat([base.subarray(0, at), acTL, base.subarray(at)]);
}
function be32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n, 0);
  return b;
}

describe('a later picture that does not end in a fingerprint refuses the whole file', () => {
  const gap = (n: number): Buffer => Buffer.alloc(n, 0x00);
  const refuseLength =
    (length: number) =>
    async (picture: Buffer): Promise<PictureAnswer> =>
      picture.length === length
        ? { ok: false, reason: 'unreadable' }
        : { ok: true, prints: [{ hash: `H${picture.length}`, quality: 1 }] };

  // Each second picture is one that begins like a picture of a kind the reader knows and does not
  // end in a fingerprint: damaged (cut short), animated, or too large for the reader's pixel limit.
  const broken: [
    string,
    () => { second: Buffer; refuse?: (p: Buffer) => Promise<PictureAnswer> },
  ][] = [
    ['a JPEG missing its last 2 bytes', () => ({ second: bytes.jpeg().subarray(0, -2) })],
    ['an animated PNG', () => ({ second: animatedPng() })],
    [
      'a 101-megapixel JPEG',
      () => {
        const second = bytes.jpeg();
        return { second, refuse: refuseLength(second.length) };
      },
    ],
    ['a PNG missing its last 2 bytes', () => ({ second: bytes.png().subarray(0, -2) })],
    ['a GIF missing its last 2 bytes', () => ({ second: bytes.gif(1).subarray(0, -2) })],
    ['a WebP missing its last 2 bytes', () => ({ second: bytes.webp().subarray(0, -2) })],
  ];

  it.each([
    ['directly behind', 0],
    ['1 byte between', 1],
    ['100 bytes between', 100],
    ['100,000 bytes between', 100_000],
  ])('refuses a JPEG first, %s', async (_gapName, n) => {
    for (const [, make] of broken) {
      const { second, refuse } = make();
      const file = Buffer.concat([bytes.jpeg(), gap(n), second]);
      const result =
        refuse === undefined
          ? await fingerprintEveryPicture(file, stand)
          : await fingerprintEveryPicture(file, refuse);
      expect(result, `second picture: ${String(n)} bytes between`).toEqual({
        ok: false,
        reason: 'unreadable',
      });
    }
  });

  it.each([
    ['directly behind', 0],
    ['1 byte between', 1],
    ['100 bytes between', 100],
    ['100,000 bytes between', 100_000],
  ])('refuses a PNG first, %s', async (_gapName, n) => {
    for (const [, make] of broken) {
      const { second, refuse } = make();
      const file = Buffer.concat([bytes.png(), gap(n), second]);
      const result =
        refuse === undefined
          ? await fingerprintEveryPicture(file, stand)
          : await fingerprintEveryPicture(file, refuse);
      expect(result, `second picture: ${String(n)} bytes between`).toEqual({
        ok: false,
        reason: 'unreadable',
      });
    }
  });

  it('refuses a broken second picture of each kind behind a GIF and behind a WebP', async () => {
    for (const first of [bytes.gif(1), bytes.webp()]) {
      for (const [, make] of broken) {
        const { second, refuse } = make();
        const file = Buffer.concat([first, gap(1), second]);
        const result =
          refuse === undefined
            ? await fingerprintEveryPicture(file, stand)
            : await fingerprintEveryPicture(file, refuse);
        expect(result).toEqual({ ok: false, reason: 'unreadable' });
      }
    }
  });

  it('does not refuse bytes that carry the JPEG signature without a JPEG marker after it', async () => {
    // Compressed data can hold FF D8 FF by chance; a JPEG marker after it is what makes a start a picture.
    const chance = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x11, 0x22, 0x33, 0x44]);
    const jpeg = bytes.jpeg();
    const result = await walk(Buffer.concat([jpeg, chance]));
    expect(result).toEqual({ ok: true, prints: [{ hash: `H${jpeg.length}`, quality: 1 }] });
  });

  it('does not refuse a whole picture behind a picture of another kind with the signature bytes inside its data', async () => {
    const png = bytes.png();
    const chance = Buffer.concat([png, Buffer.from([0xff, 0xd8, 0xff, 0x00])]);
    const result = await walk(chance);
    expect(result).toEqual({ ok: true, prints: [{ hash: `H${png.length}`, quality: 1 }] });
  });
});

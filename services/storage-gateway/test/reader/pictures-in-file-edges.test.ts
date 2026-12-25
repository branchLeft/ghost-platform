import { describe, expect, it } from 'vitest';
import { fingerprintEveryPicture, mpfListedOffsets } from '../../src/reader/pictures-in-file.js';
import { gif, jpeg, png, webp } from '../support/picture-bytes.js';

// Every picture in a file gets its own print, and a picture the reader cannot read refuses the file. These
// are the edges of that walk: a start that does not open is passed over, a readable start that does not
// is the file's refusal, and an MPF index that does not parse lists nothing (the walk still finds pictures).
// The reader that reads each picture is stood in: `one` gives a print named by the picture's length.

const HASH = 'LEsRNAAAggBVSyxLETSCABE0LEsRNFVLETQsS14BETQ=';
const readOk = async (picture: Buffer) => ({
  ok: true as const,
  prints: [{ hash: HASH, quality: picture.length }],
});
const readRefused = async () => ({ ok: false as const, reason: 'bad-pixels' });
const readTooManyFrames = async () => ({ ok: false as const, reason: 'too-many-frames' });

describe('the first picture of a file', () => {
  it('a file that begins with no picture is not an image; one that begins with a picture kind it does not read is unreadable', async () => {
    expect(await fingerprintEveryPicture(Buffer.from('just text'), readOk)).toEqual({
      ok: false,
      reason: 'not-an-image',
    });
    const tiff = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(await fingerprintEveryPicture(tiff, readOk)).toEqual({
      ok: false,
      reason: 'unreadable',
    });
  });

  it('a first picture that does not open is unreadable, and the reader is never asked about it', async () => {
    const cut = png().subarray(0, 30);
    expect(await fingerprintEveryPicture(cut, readRefused)).toEqual({
      ok: false,
      reason: 'unreadable',
    });
  });

  it('a first picture the reader refuses refuses the file; too many frames in it is too-many', async () => {
    expect(await fingerprintEveryPicture(png(), readRefused)).toEqual({
      ok: false,
      reason: 'unreadable',
    });
    expect(await fingerprintEveryPicture(gif(2), readTooManyFrames)).toEqual({
      ok: false,
      reason: 'too-many',
    });
  });

  it('a first picture with more prints than the file may hold is too-many', async () => {
    const many = async () => ({
      ok: true as const,
      prints: Array.from({ length: 301 }, (_, i) => ({ hash: HASH, quality: i })),
    });
    expect(await fingerprintEveryPicture(png(), many)).toEqual({ ok: false, reason: 'too-many' });
  });
});

describe('a later picture in the file', () => {
  it('is fingerprinted in file order, after the first, with its own print', async () => {
    const first = png();
    const second = gif();
    const found = await fingerprintEveryPicture(Buffer.concat([first, second]), readOk);
    expect(found).toEqual({
      ok: true,
      prints: [
        { hash: HASH, quality: first.length },
        { hash: HASH, quality: second.length },
      ],
    });
  });

  it('a later picture the reader refuses refuses the whole file, as does one that is too many frames', async () => {
    const bytes = Buffer.concat([png(), gif()]);
    expect(
      await fingerprintEveryPicture(bytes, async (p) => (p[0] === 0x47 ? readRefused() : readOk(p)))
    ).toEqual({
      ok: false,
      reason: 'unreadable',
    });
    expect(
      await fingerprintEveryPicture(bytes, async (p) =>
        p[0] === 0x47 ? readTooManyFrames() : readOk(p)
      )
    ).toEqual({
      ok: false,
      reason: 'too-many',
    });
  });

  it('a later picture whose header is readable but does not open refuses the file (and only then)', async () => {
    const broken = png().subarray(0, 40);
    expect(await fingerprintEveryPicture(Buffer.concat([png(), broken]), readOk)).toEqual({
      ok: false,
      reason: 'unreadable',
    });
  });

  it('a later start that is not a readable kind (WebP, which is whole only to its RIFF size) is passed over when it is not whole', async () => {
    const bytes = Buffer.concat([png(), Buffer.from('RIFF'), Buffer.from('WEBP')]);
    const found = await fingerprintEveryPicture(bytes, readOk);
    expect(found).toMatchObject({ ok: true });
  });

  it('a file with more prints than the file may hold is refused too-many, as it grows past the limit', async () => {
    let calls = 0;
    const counting = async () => {
      calls += 1;
      return {
        ok: true as const,
        prints: Array.from({ length: 150 }, () => ({ hash: HASH, quality: 1 })),
      };
    };
    expect(await fingerprintEveryPicture(Buffer.concat([png(), png(), png()]), counting)).toEqual({
      ok: false,
      reason: 'too-many',
    });
    expect(calls).toBe(3);
  });
});

describe('an MPF index', () => {
  /** A JPEG whose APP2 segment holds an MPF index, the TIFF body of which is `tiff`. */
  function jpegWithMpf(tiff: Buffer): Buffer {
    const signature = Buffer.from('MPF\0', 'latin1');
    const body = Buffer.concat([signature, tiff]);
    const segment = Buffer.concat([Buffer.from([0xff, 0xe2, 0, body.length + 2]), body]);
    const picture = jpeg();
    return Buffer.concat([picture.subarray(0, 2), segment, picture.subarray(2)]);
  }
  /** A little-endian TIFF with one IFD holding one MP Entry tag of `count` bytes at `dataAt`. */
  function tiffWith(
    entries: { tag: number; count: number; data: number }[],
    total: number,
    order: 'II' | 'MM' = 'MM'
  ): Buffer {
    const out = Buffer.alloc(total);
    out.write(order, 0, 'latin1');
    const u16 = (at: number, v: number) =>
      order === 'MM' ? out.writeUInt16BE(v, at) : out.writeUInt16LE(v, at);
    const u32 = (at: number, v: number) =>
      order === 'MM' ? out.writeUInt32BE(v, at) : out.writeUInt32LE(v, at);
    u16(2, 0x2a);
    u32(4, 8);
    u16(8, entries.length);
    entries.forEach((e, i) => {
      const at = 10 + i * 12;
      u16(at, e.tag);
      u16(at + 2, 7);
      u32(at + 4, e.count);
      u32(at + 8, e.data);
    });
    return out;
  }

  it('lists the offsets of the pictures after the first, from its MP entries', () => {
    // The MP entries start at 60; entry 0 names the first picture (offset 0, walked already), entry 1 a picture
    // 40 bytes from the TIFF header. The TIFF header sits 10 bytes into the JPEG (SOI, APP2 marker and length, MPF).
    const tiff = tiffWith([{ tag: 0xb002, count: 32, data: 60 }], 100);
    tiff.writeUInt32BE(40, 60 + 16 + 8);
    expect(mpfListedOffsets(jpegWithMpf(tiff))).toEqual([10 + 40]);
  });

  it('lists nothing when the index is not a TIFF, is short, has no IFD in range, or has no MP entry', () => {
    const picture = (tiff: Buffer) => jpegWithMpf(tiff);
    expect(mpfListedOffsets(picture(Buffer.from('XX\0\x2a\0\0\0\x08')))).toEqual([]);
    expect(mpfListedOffsets(picture(Buffer.from('MM\0\x2a'))).length).toBe(0);
    expect(
      mpfListedOffsets(picture(tiffWith([{ tag: 0x0100, count: 16, data: 60 }], 100)))
    ).toEqual([]);
    const outOfRange = tiffWith([], 40);
    outOfRange.writeUInt32BE(0x7fffffff, 4);
    expect(mpfListedOffsets(picture(outOfRange))).toEqual([]);
  });

  it('lists nothing when the MP entry is not a whole number of entries, or runs past the index', () => {
    expect(
      mpfListedOffsets(jpegWithMpf(tiffWith([{ tag: 0xb002, count: 20, data: 60 }], 100)))
    ).toEqual([]);
    expect(
      mpfListedOffsets(jpegWithMpf(tiffWith([{ tag: 0xb002, count: 32, data: 500 }], 100)))
    ).toEqual([]);
  });

  it('reads a little-endian index too, and passes over a segment of another kind', () => {
    const tiff = tiffWith([{ tag: 0xb002, count: 32, data: 60 }], 100, 'II');
    tiff.writeUInt32LE(40, 60 + 16 + 8);
    expect(mpfListedOffsets(jpegWithMpf(tiff))).toEqual([10 + 40]);
    const app0 = Buffer.from([0xff, 0xe0, 0, 4, 1, 2]);
    const withApp0 = Buffer.concat([jpeg().subarray(0, 2), app0, jpeg().subarray(2)]);
    expect(mpfListedOffsets(withApp0)).toEqual([]);
  });

  it('a JPEG whose first segment runs past the file lists nothing, and as the first picture it refuses the file', async () => {
    const broken = jpeg();
    broken[4] = 0xff;
    broken[5] = 0xff;
    expect(mpfListedOffsets(broken)).toEqual([]);
    expect(await fingerprintEveryPicture(broken, readOk)).toEqual({
      ok: false,
      reason: 'unreadable',
    });
  });

  it('a WebP after a JPEG is read as a second picture when it is whole', async () => {
    const found = await fingerprintEveryPicture(Buffer.concat([jpeg(), webp()]), readOk);
    expect(found).toMatchObject({ ok: true, prints: [{}, {}] });
  });
});

describe('a JPEG start later in the file', () => {
  const soi = Buffer.from([0xff, 0xd8]);

  it('a header cut short by the end of the file, after its marker, is a picture of the file: the file is refused', async () => {
    const cut = Buffer.concat([soi, Buffer.from([0xff, 0xe0])]);
    expect(await fingerprintEveryPicture(Buffer.concat([jpeg(), cut]), readOk)).toEqual({
      ok: false,
      reason: 'unreadable',
    });
  });

  it('fill bytes before a marker are skipped, and a segment of length below 2 is not a header', async () => {
    const filled = Buffer.concat([soi, Buffer.from([0xff, 0xff, 0xe0, 0x00, 0x02])]);
    expect(await fingerprintEveryPicture(Buffer.concat([jpeg(), filled]), readOk)).toEqual({
      ok: false,
      reason: 'unreadable',
    });
    const short = Buffer.concat([soi, Buffer.from([0xff, 0xe0, 0x00, 0x01, 0x00])]);
    const found = await fingerprintEveryPicture(Buffer.concat([jpeg(), short]), readOk);
    expect(found).toMatchObject({ ok: true });
  });

  it('a header of more segments than the walk reads (64) is taken as a picture, and refuses the file when it does not open', async () => {
    const segments: Buffer[] = [soi];
    for (let i = 0; i < 70; i += 1) segments.push(Buffer.from([0xff, 0xe0, 0x00, 0x02]));
    const long = Buffer.concat(segments);
    expect(await fingerprintEveryPicture(Buffer.concat([jpeg(), long]), readOk)).toEqual({
      ok: false,
      reason: 'unreadable',
    });
  });

  it('a start with a marker outside the JPEG set is no header, and is passed over', async () => {
    const other = Buffer.concat([soi, Buffer.from([0xff, 0x01, 0x00, 0x02])]);
    expect(await fingerprintEveryPicture(Buffer.concat([jpeg(), other]), readOk)).toMatchObject({
      ok: true,
    });
  });

  it('an MP entry that points past the end of the file names nothing to read', async () => {
    const base = jpeg();
    const tiff = Buffer.alloc(8 + 2 + 12 + 4 + 32);
    tiff.write('MM', 0, 'latin1');
    tiff.writeUInt16BE(0x2a, 2);
    tiff.writeUInt32BE(8, 4);
    tiff.writeUInt16BE(1, 8);
    tiff.writeUInt16BE(0xb002, 10);
    tiff.writeUInt16BE(7, 12);
    tiff.writeUInt32BE(32, 14);
    tiff.writeUInt32BE(24, 18);
    tiff.writeUInt32BE(0, 24 + 8);
    tiff.writeUInt32BE(5000, 24 + 16 + 8);
    const body = Buffer.concat([Buffer.from('MPF\0', 'latin1'), tiff]);
    const picture = Buffer.concat([
      base.subarray(0, 2),
      Buffer.from([0xff, 0xe2, 0, body.length + 2]),
      body,
      base.subarray(2),
    ]);
    expect(mpfListedOffsets(picture)).toEqual([10 + 5000]);
    expect(await fingerprintEveryPicture(picture, readOk)).toMatchObject({ ok: true });
  });
});

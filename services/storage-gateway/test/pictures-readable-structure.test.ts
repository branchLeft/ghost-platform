import { crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { isReadableRaster, pictureEnd } from '../src/pictures/readable.js';
import { memorySource } from '../src/pictures/source.js';
import { gif, jpeg, png, webp } from './support/picture-bytes.js';

// A picture is whole only when its own structure is: every segment, chunk or block it names is present
// and inside the body, the checksums agree, and it ends where its format says. Each test breaks one of
// those on purpose: a truncated or corrupt picture must end as "not whole", so the gateway refuses it.

const be32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n, 0);
  return b;
};
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IHDR = Buffer.concat([be32(1), be32(1), Buffer.from([8, 0, 0, 0, 0])]);
const IDAT = Buffer.from([0x78, 0x9c, 0x63, 0x60, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]);

/** One PNG chunk. `crc` overrides the checksum, to make a corrupt one. */
function chunk(type: string, data: Buffer, crc?: number): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  return Buffer.concat([be32(data.length), body, be32(crc ?? crc32(body))]);
}

function pngOf(...chunks: Buffer[]): Buffer {
  return Buffer.concat([SIGNATURE, ...chunks]);
}

const end = async (
  kind: 'png' | 'gif' | 'webp' | 'jpeg',
  bytes: Buffer
): Promise<number | undefined> => pictureEnd(kind, memorySource(bytes));

describe('a PNG is whole only when its chunks are', () => {
  it('reads a PNG with an ancillary chunk before its data, and ends after IEND', async () => {
    const bytes = pngOf(
      chunk('IHDR', IHDR),
      chunk('tEXt', Buffer.from('k\0v')),
      chunk('IDAT', IDAT),
      chunk('IEND', Buffer.alloc(0))
    );
    expect(await end('png', bytes)).toBe(bytes.length);
    expect(await isReadableRaster('png', memorySource(bytes))).toBe(true);
  });

  it('refuses a file that does not begin with the PNG signature', async () => {
    const bytes = png();
    bytes[1] = 0x00;
    expect(await end('png', bytes)).toBeUndefined();
  });

  it('refuses a first chunk that is not a 13-byte IHDR', async () => {
    expect(
      await end('png', pngOf(chunk('IDAT', IDAT), chunk('IEND', Buffer.alloc(0))))
    ).toBeUndefined();
    expect(
      await end('png', pngOf(chunk('IHDR', Buffer.alloc(12)), chunk('IEND', Buffer.alloc(0))))
    ).toBeUndefined();
  });

  it('refuses a chunk whose type is not four letters', async () => {
    const bad = Buffer.concat([be32(0), Buffer.from([0x01, 0x02, 0x03, 0x04]), be32(0)]);
    expect(await end('png', pngOf(chunk('IHDR', IHDR), bad))).toBeUndefined();
  });

  it('refuses an animated PNG, which the reader does not decode', async () => {
    const acTL = chunk('acTL', Buffer.alloc(8));
    expect(
      await end(
        'png',
        pngOf(chunk('IHDR', IHDR), acTL, chunk('IDAT', IDAT), chunk('IEND', Buffer.alloc(0)))
      )
    ).toBeUndefined();
  });

  it('refuses a second IHDR', async () => {
    expect(
      await end(
        'png',
        pngOf(
          chunk('IHDR', IHDR),
          chunk('IHDR', IHDR),
          chunk('IDAT', IDAT),
          chunk('IEND', Buffer.alloc(0))
        )
      )
    ).toBeUndefined();
  });

  it('refuses a chunk whose checksum is wrong', async () => {
    expect(
      await end(
        'png',
        pngOf(chunk('IHDR', IHDR, 1), chunk('IDAT', IDAT), chunk('IEND', Buffer.alloc(0)))
      )
    ).toBeUndefined();
  });

  it('refuses a chunk cut short by the end of the file', async () => {
    const whole = pngOf(chunk('IHDR', IHDR), chunk('IDAT', IDAT), chunk('IEND', Buffer.alloc(0)));
    expect(await end('png', whole.subarray(0, whole.length - 6))).toBeUndefined();
    expect(await end('png', whole.subarray(0, 10))).toBeUndefined();
  });

  it('refuses an IEND that carries data, or a picture with no data before its IEND', async () => {
    expect(
      await end(
        'png',
        pngOf(chunk('IHDR', IHDR), chunk('IDAT', IDAT), chunk('IEND', Buffer.from([1])))
      )
    ).toBeUndefined();
    expect(
      await end('png', pngOf(chunk('IHDR', IHDR), chunk('IEND', Buffer.alloc(0))))
    ).toBeUndefined();
  });

  it('refuses a file whose chunks end with no IEND', async () => {
    expect(await end('png', pngOf(chunk('IHDR', IHDR), chunk('IDAT', IDAT)))).toBeUndefined();
  });
});

describe('a GIF is whole only when its blocks are', () => {
  const header = (flags: number): Buffer =>
    Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.from([1, 0, 1, 0, flags, 0, 0])]);
  const imageBlock = (flags: number): Buffer =>
    Buffer.concat([
      Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, flags]),
      Buffer.from([2, 2, 0x4c, 0x01, 0]),
    ]);
  const colourTable = Buffer.alloc(6); // two colours: 3 * 2^(0+1)

  it('reads a GIF with a global colour table, an extension and a local colour table', async () => {
    const bytes = Buffer.concat([
      header(0x80),
      colourTable,
      Buffer.from([0x21, 0xf9, 4, 0, 10, 0, 0, 0]),
      Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x80]), // an image with its own colour table
      colourTable,
      Buffer.from([2, 2, 0x4c, 0x01, 0]),
      Buffer.from([0x3b]),
    ]);
    expect(await end('gif', bytes)).toBe(bytes.length);
  });

  it('reads the frames of an animated GIF to its trailer', async () => {
    expect(await end('gif', gif(3))).toBe(gif(3).length);
  });

  it('refuses a GIF with no image, and one with a block it does not know', async () => {
    expect(await end('gif', Buffer.concat([header(0), Buffer.from([0x3b])]))).toBeUndefined();
    expect(
      await end('gif', Buffer.concat([header(0), Buffer.from([0x99]), Buffer.from([0x3b])]))
    ).toBeUndefined();
  });

  it('refuses a GIF whose header is cut short, whose signature is not GIF, or whose data runs past the file', async () => {
    expect(await end('gif', gif().subarray(0, 8))).toBeUndefined();
    const notGif = gif();
    notGif[0] = 0x58;
    expect(await end('gif', notGif)).toBeUndefined();
    const whole = gif();
    expect(await end('gif', whole.subarray(0, whole.length - 3))).toBeUndefined();
    expect(
      await end('gif', Buffer.concat([header(0), imageBlock(0).subarray(0, 12)]))
    ).toBeUndefined();
  });

  it('refuses an image whose descriptor is cut short, and an extension cut short', async () => {
    expect(await end('gif', Buffer.concat([header(0), Buffer.from([0x2c, 0, 0])]))).toBeUndefined();
    expect(
      await end('gif', Buffer.concat([header(0), Buffer.from([0x21, 0xf9, 4, 0, 10])]))
    ).toBeUndefined();
  });
});

describe('a WebP is whole only when its RIFF size and chunks are', () => {
  it('reads a WebP whose RIFF size ends it, and says so only for the whole file', async () => {
    const bytes = webp();
    expect(await end('webp', bytes)).toBe(bytes.length);
    expect(await isReadableRaster('webp', memorySource(bytes))).toBe(true);
  });

  it('a WebP with bytes after its RIFF size is read to its end, but is not whole', async () => {
    const bytes = Buffer.concat([webp(), Buffer.from('trailer')]);
    expect(await end('webp', bytes)).toBe(webp().length);
    expect(await isReadableRaster('webp', memorySource(bytes))).toBe(false);
  });

  it('refuses a file that is not RIFF/WEBP, or whose RIFF size runs past the file', async () => {
    const bytes = webp();
    const notRiff = Buffer.from(bytes);
    notRiff[0] = 0x58;
    expect(await end('webp', notRiff)).toBeUndefined();
    const notWebp = Buffer.from(bytes);
    notWebp[8] = 0x58;
    expect(await end('webp', notWebp)).toBeUndefined();
    expect(await end('webp', bytes.subarray(0, bytes.length - 2))).toBeUndefined();
    expect(await end('webp', bytes.subarray(0, 9))).toBeUndefined();
  });

  it('refuses a RIFF whose chunk runs past its own size, or that holds no image chunk', async () => {
    const chunkOf = (name: string, data: Buffer): Buffer =>
      Buffer.concat([Buffer.from(name, 'latin1'), be32Le(data.length), data]);
    const riff = (body: Buffer): Buffer =>
      Buffer.concat([
        Buffer.from('RIFF', 'latin1'),
        be32Le(body.length + 4),
        Buffer.from('WEBP', 'latin1'),
        body,
      ]);
    const past = Buffer.concat([Buffer.from('VP8L', 'latin1'), be32Le(100), Buffer.alloc(4)]);
    expect(await end('webp', riff(past))).toBeUndefined();
    expect(await end('webp', riff(chunkOf('EXIF', Buffer.alloc(4))))).toBeUndefined();
    expect(await end('webp', riff(Buffer.from([1, 2, 3])))).toBeUndefined();
  });
});

function be32Le(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n, 0);
  return b;
}

describe('a JPEG is whole only when its markers are', () => {
  const whole = jpeg();

  it('refuses a JPEG with a zero byte where a marker should be', async () => {
    const bytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0x00]), whole.subarray(2)]);
    expect(await end('jpeg', bytes)).toBeUndefined();
  });

  it('refuses a JPEG with no start of scan, and one cut short inside its scan', async () => {
    const noScan = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from([0xff, 0xd9])]);
    expect(await end('jpeg', noScan)).toBeUndefined();
    expect(await end('jpeg', whole.subarray(0, 40))).toBeUndefined();
    expect(await end('jpeg', whole.subarray(0, whole.length - 2))).toBeUndefined();
  });

  it('refuses a segment whose length is below 2', async () => {
    const bytes = Buffer.from(whole);
    bytes[4] = 0;
    bytes[5] = 1;
    expect(await end('jpeg', bytes)).toBeUndefined();
  });
});

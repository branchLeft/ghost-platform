import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { admitPicture, type PictureClaim } from '../src/pictures/admit-picture.js';
import { classifyMediaKind, MEDIA_KIND } from '../src/pictures/shared/index.js';
import { fileSource, memorySource, type ByteSource } from '../src/pictures/source.js';
import * as bytes from './support/picture-bytes.js';

const claim = (key: string, contentType = ''): PictureClaim => ({ key, contentType });
const judge = (buf: Buffer, c: PictureClaim): Promise<boolean> =>
  admitPicture(memorySource(buf), c);

describe('pictures the gateway reads are admitted', () => {
  it.each([
    ['jpeg', bytes.jpeg(), 'a.jpg', 'image/jpeg'],
    ['png', bytes.png(), 'a.png', 'image/png'],
    ['webp', bytes.webp(), 'a.webp', 'image/webp'],
    ['gif', bytes.gif(1), 'a.gif', 'image/gif'],
    ['animated gif, three frames', bytes.gif(3), 'a.gif', 'image/gif'],
    ['animated webp', bytes.animatedWebp(), 'a.webp', 'image/webp'],
  ])('%s passes', async (_name, buf, key, type) => {
    expect(await judge(buf, claim(key, type))).toBe(true);
  });

  it('judges a picture from its bytes when the name and type are wrong', async () => {
    expect(await judge(bytes.png(), claim('photo.bin', 'application/octet-stream'))).toBe(true);
  });
});

describe('what is refused is refused whatever its name or type', () => {
  it.each([
    ['svg named .svg', bytes.svg(), 'a.svg', 'image/svg+xml'],
    ['svg named .png', bytes.svg(), 'a.png', 'image/png'],
    ['svg named .bin', bytes.svg(), 'a.bin', 'application/octet-stream'],
    ['compressed svg named .svgz', bytes.svgz(), 'a.svgz', ''],
    ['compressed svg named .gz', bytes.svgz(), 'a.gz', 'application/gzip'],
    ['icon named .ico', bytes.ico(), 'a.ico', 'image/x-icon'],
    ['icon named .png', bytes.ico(), 'a.png', 'image/png'],
    ['truncated jpeg', bytes.jpeg().subarray(0, bytes.jpeg().length - 2), 'a.jpg', 'image/jpeg'],
    ['html named .jpg', bytes.html(), 'page.jpg', 'image/jpeg'],
    ['pdf named .jpg', bytes.pdf(), 'doc.jpg', 'image/jpeg'],
    ['png without its end chunk', bytes.png().subarray(0, bytes.png().length - 12), 'a.png', ''],
    ['png with a wrong checksum', flipLast(bytes.png(), 16), 'a.png', ''],
    ['animated png', animatedPng(), 'a.png', ''],
    ['gif without its trailer', bytes.gif(1).subarray(0, bytes.gif(1).length - 1), 'a.gif', ''],
    ['webp with a cut body', bytes.webp().subarray(0, bytes.webp().length - 2), 'a.webp', ''],
    ['tiff named .tif', tiff(), 'a.tif', 'image/tiff'],
  ])('%s is refused', async (_name, buf, key, type) => {
    expect(await judge(buf, claim(key, type))).toBe(false);
  });
});

describe('what is not a picture passes unchanged', () => {
  it.each([
    ['mp4 named .mp4', bytes.mp4(), 'clip.mp4', 'video/mp4'],
    ['pdf named .pdf', bytes.pdf(), 'doc.pdf', 'application/pdf'],
    ['gzip that is not svg', gzipText('plain text'), 'a.gz', 'application/gzip'],
    ['bytes with no name or type', bytes.noise(), 'blob', ''],
  ])('%s passes', async (_name, buf, key, type) => {
    expect(await judge(buf, claim(key, type))).toBe(true);
  });

  it('the video fixture is a video to the shared reader, so the pass above is the video case', () => {
    expect(classifyMediaKind(bytes.mp4())).toBe(MEDIA_KIND.VIDEO_OR_AUDIO);
  });
});

describe('the same decision on a file read from disk in windows', () => {
  it('judges a spooled picture the same as an in-memory one', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-pictures-'));
    try {
      const path = join(dir, 'spool.part');
      await writeFile(path, bytes.svg());
      const opened = await fileSource(path, bytes.svg().length);
      try {
        expect(await admitPicture(opened.source, claim('a.png'))).toBe(false);
      } finally {
        await opened.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reads a large spooled picture in windows, never as one buffer', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-pictures-big-'));
    try {
      const path = join(dir, 'big.part');
      // One IDAT of 64 MiB, so the file is the largest body the gateway takes.
      const big = bigPng(bytes.SIXTY_FOUR_MIB);
      await writeFile(path, big);
      const opened = await fileSource(path, big.length);
      let largest = 0;
      const measured: ByteSource = {
        size: opened.source.size,
        read: async (offset, length) => {
          const part = await opened.source.read(offset, length);
          largest = Math.max(largest, part.length);
          return part;
        },
      };
      try {
        expect(await admitPicture(measured, claim('big.png'))).toBe(true);
      } finally {
        await opened.close();
      }
      // The largest single read is one window; no read is the whole body.
      expect(largest).toBeLessThanOrEqual(64 * 1024 + 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

function flipLast(buf: Buffer, fromEnd: number): Buffer {
  const copy = Buffer.from(buf);
  const at = copy.length - fromEnd;
  copy[at] = (copy[at] ?? 0) ^ 0xff;
  return copy;
}

function animatedPng(): Buffer {
  const good = bytes.png();
  // Insert an acTL chunk straight after IHDR (8 + 25 bytes into the file).
  const data = Buffer.alloc(8);
  data.writeUInt32BE(1, 0);
  const body = Buffer.concat([Buffer.from('acTL', 'latin1'), data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(body), 0);
  const chunk = Buffer.concat([Buffer.from([0, 0, 0, 8]), body, crcBuf]);
  return Buffer.concat([good.subarray(0, 33), chunk, good.subarray(33)]);
}

function tiff(): Buffer {
  return Buffer.concat([Buffer.from([0x49, 0x49, 0x2a, 0x00, 8, 0, 0, 0]), Buffer.alloc(24)]);
}

function gzipText(text: string): Buffer {
  return gzipSync(Buffer.from(text, 'utf8'));
}

/** A PNG whose one IDAT holds `dataBytes` of zeros, with its checksum right. */
function bigPng(dataBytes: number): Buffer {
  const be = (n: number): Buffer => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n, 0);
    return b;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    return Buffer.concat([be(data.length), body, be(crc32(body))]);
  };
  const ihdr = Buffer.concat([be(1), be(1), Buffer.from([8, 0, 0, 0, 0])]);
  // Incompressible content, so the file really is about the size asked for.
  const idat = deflateSync(Buffer.alloc(dataBytes, 0x5a), { level: 0 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

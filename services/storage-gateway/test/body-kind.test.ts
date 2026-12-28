import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, pipeline } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RefusalLogEntry } from '../src/admit.js';
import { receiveBody, type ReceiveBodyOptions, type SpoolFile } from '../src/body.js';
import { createUnsignedTrailerDecoder, type StreamingTrailer } from '../src/aws-chunked.js';
import { KIND_SNIFF_BYTES } from '../src/kind-refusal.js';

const MIB = 1024 * 1024;
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>');
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(3 * MIB, 7),
]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]), Buffer.alloc(64, 9)]);

let spoolDir: string;

beforeEach(async () => {
  spoolDir = await mkdtemp(join(tmpdir(), 'kind-stage-'));
});

afterEach(async () => {
  await rm(spoolDir, { recursive: true, force: true });
});

function sourceOf(data: Buffer, chunkSize = 1024): Readable {
  const chunks: Buffer[] = [];
  for (let at = 0; at < data.length; at += chunkSize)
    chunks.push(data.subarray(at, at + chunkSize));
  return Readable.from(chunks);
}

function options(
  extra: Partial<ReceiveBodyOptions> = {},
  logged: RefusalLogEntry[] = []
): ReceiveBodyOptions {
  return {
    ceilingBytes: 64 * MIB,
    spoolDir,
    log: { method: 'PUT' },
    logger: { refusal: (e: RefusalLogEntry) => logged.push(e) },
    ...extra,
  };
}

describe('receiveBody refuses svg and icon bodies before any byte is stored', () => {
  it('refuses an svg by bytes alone, in memory, and stores nothing', async () => {
    const logged: RefusalLogEntry[] = [];
    const result = await receiveBody(sourceOf(SVG), options({ kind: {} }, logged));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.refusal.code).toBe('file-kind-refused');
    expect(await readdir(spoolDir)).toEqual([]);
    expect(logged[0]?.reason).toBe('svg');
  });

  it('refuses an svg by name alone, before reading the body', async () => {
    const logged: RefusalLogEntry[] = [];
    const result = await receiveBody(sourceOf(PNG), options({ kind: { name: 'a.svgz' } }, logged));
    expect(result.ok).toBe(false);
    expect(logged[0]?.reason).toBe('name');
  });

  it('refuses an icon by declared type alone', async () => {
    const result = await receiveBody(
      sourceOf(JPEG),
      options({ kind: { contentType: 'image/x-icon' } })
    );
    expect(result.ok).toBe(false);
  });

  it('never opens a spool file for an svg above the spool threshold', async () => {
    const openSpool = vi.fn(async (): Promise<SpoolFile> => {
      throw new Error('must not be called');
    });
    const big = Buffer.concat([SVG, Buffer.alloc(2 * MIB, 32)]);
    const result = await receiveBody(
      sourceOf(big),
      options({ kind: {}, thresholdBytes: 1024, openSpool })
    );
    expect(result.ok).toBe(false);
    expect(openSpool).not.toHaveBeenCalled();
    expect(await readdir(spoolDir)).toEqual([]);
  });

  it('refuses an svg hidden behind a huge comment when the name says image', async () => {
    const head = Buffer.from(`<!--${'x'.repeat(KIND_SNIFF_BYTES * 2)}--><svg/>`);
    const result = await receiveBody(sourceOf(head), options({ kind: { name: 'pic.webp' } }));
    expect(result.ok).toBe(false);
  });

  it('refuses an svg that arrives as aws-chunked, because the decoded bytes are what is judged', async () => {
    const expected: StreamingTrailer = {
      decodedLength: SVG.length,
      checksum: 'x-amz-checksum-crc32',
    };
    const chunk = 8;
    const parts: Buffer[] = [];
    for (let at = 0; at < SVG.length; at += chunk) {
      const piece = SVG.subarray(at, at + chunk);
      parts.push(Buffer.from(`${piece.length.toString(16)}\r\n`), piece, Buffer.from('\r\n'));
    }
    parts.push(Buffer.from('0\r\nx-amz-checksum-crc32:AAAAAA==\r\n\r\n'));
    const framed = Buffer.concat(parts);
    const decoded = pipeline(
      sourceOf(framed, 16),
      createUnsignedTrailerDecoder(expected),
      () => undefined
    );
    const result = await receiveBody(decoded, options());
    expect(result.ok).toBe(false);
  });
});

describe('receiveBody still stores a PNG and a JPEG', () => {
  it('stores a small JPEG in memory with its digest', async () => {
    const result = await receiveBody(
      sourceOf(JPEG),
      options({ kind: { name: 'a.jpg', contentType: 'image/jpeg' } })
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.body.size).toBe(JPEG.length);
  });

  it('stores a PNG above the spool threshold', async () => {
    const result = await receiveBody(
      sourceOf(PNG),
      options({ kind: { name: 'a.png', contentType: 'image/png' } })
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.body.size).toBe(PNG.length);
      await result.body.dispose();
    }
  });
});

describe('receiveBody with no kind claims reads an svg as main does', () => {
  it('stores an svg body when the picture check is off', async () => {
    const logged: RefusalLogEntry[] = [];
    const result = await receiveBody(sourceOf(SVG), options({}, logged));
    expect(result.ok).toBe(true);
  });
});

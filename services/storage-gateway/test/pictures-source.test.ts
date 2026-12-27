import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fileSource, memorySource } from '../src/pictures/source.js';
import { answerOf } from '../src/reader/server.js';

// The byte sources a picture is judged from. A spool file is read in windows of 64 KiB, a longer read in
// one piece; a read past the end is short, never an error; the handle is closed by its owner.

const SIZE = 200 * 1024 + 7;
let dir = '';
let path = '';
let bytes: Buffer;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'source-'));
  path = join(dir, 'spool');
  bytes = Buffer.alloc(SIZE);
  for (let i = 0; i < SIZE; i += 1) bytes[i] = (i * 31) & 0xff;
  await writeFile(path, bytes);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('a spool file as a byte source', () => {
  it('reads a short window, a window inside the one already read, and a window in another place', async () => {
    const opened = await fileSource(path, SIZE);
    try {
      expect((await opened.source.read(0, 16)).equals(bytes.subarray(0, 16))).toBe(true);
      expect((await opened.source.read(4, 8)).equals(bytes.subarray(4, 12))).toBe(true);
      expect((await opened.source.read(100_000, 32)).equals(bytes.subarray(100_000, 100_032))).toBe(
        true
      );
    } finally {
      await opened.close();
    }
  });

  it('reads a window longer than 64 KiB in one piece, and a window that runs past the end is short', async () => {
    const opened = await fileSource(path, SIZE);
    try {
      expect((await opened.source.read(10, 150_000)).equals(bytes.subarray(10, 150_010))).toBe(
        true
      );
      const tail = await opened.source.read(SIZE - 5, 64 * 1024 + 10);
      expect(tail.equals(bytes.subarray(SIZE - 5))).toBe(true);
    } finally {
      await opened.close();
    }
  });

  it('a read at or past the end is empty, and a window beyond the file reads what is there', async () => {
    const opened = await fileSource(path, SIZE);
    try {
      expect((await opened.source.read(SIZE, 10)).length).toBe(0);
      expect((await opened.source.read(SIZE + 50, 10)).length).toBe(0);
      expect((await opened.source.read(SIZE - 3, 10)).length).toBe(3);
    } finally {
      await opened.close();
    }
  });

  it('a file shorter than the size the judge was told is read as far as it goes, not past it', async () => {
    const opened = await fileSource(path, SIZE + 1000);
    try {
      expect((await opened.source.read(SIZE - 1, 2000)).length).toBe(1);
    } finally {
      await opened.close();
    }
  });

  it('the in-memory source reads the same bytes, short at its end', async () => {
    const source = memorySource(Buffer.from('abcdef'));
    expect(source.size).toBe(6);
    expect((await source.read(4, 10)).toString()).toBe('ef');
  });
});

describe('the reader answer for each outcome of the pool', () => {
  it('a file the child refuses for its size or its count is refused as that kind; any other refusal is unreadable', () => {
    expect(answerOf({ ok: false, reason: 'refused-by-child', detail: 'too-large' })).toEqual([
      200,
      { result: 'refused', kind: 'too-large' },
    ]);
    expect(answerOf({ ok: false, reason: 'refused-by-child', detail: 'too-many' })).toEqual([
      200,
      { result: 'refused', kind: 'too-many' },
    ]);
    expect(answerOf({ ok: false, reason: 'refused-by-child', detail: 'not-an-image' })).toEqual([
      200,
      { result: 'refused', kind: 'unreadable' },
    ]);
  });

  it('a file that finds no place is busy; a sender that went away gets no answer read back', () => {
    expect(answerOf({ ok: false, reason: 'queue-full' })[0]).toBe(503);
    expect(answerOf({ ok: false, reason: 'abandoned' })[0]).toBe(499);
    expect(answerOf({ ok: false, reason: 'not-cleared' })).toEqual([
      200,
      { result: 'refused', kind: 'unreadable' },
    ]);
    expect(answerOf({ ok: false, reason: 'too-large' })).toEqual([
      200,
      { result: 'refused', kind: 'too-large' },
    ]);
  });
});

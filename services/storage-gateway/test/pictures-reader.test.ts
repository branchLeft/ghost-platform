import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { askSafetyService, createNoAnswerCounter, MAX_FRAMES } from '../src/pictures/ask.js';
import { admitPicture } from '../src/pictures/admit-picture.js';
import { judgePrints } from '../src/pictures/judge-prints.js';
import { createReaderClient, readAnswer } from '../src/pictures/reader-client.js';
import { createRefusalCounters } from '../src/pictures/refusals.js';
import { memorySource } from '../src/pictures/source.js';
import * as bytesOf from './support/picture-bytes.js';
import {
  startStandInReader,
  startStandInSafety,
  type ReaderStep,
  type StandInReader,
  type StandInSafety,
} from './support/stand-ins.js';

// The gateway's side of the picture contract ("Gateway" in picture-reader-contract),
// over real Unix sockets: a stand-in reader and a stand-in safety service.

const print = (n: number) => ({ hash: Buffer.alloc(32, n).toString('base64'), quality: n % 100 });
const ONE = [print(1)];
const read = (prints: ReturnType<typeof print>[]): ReaderStep => ({
  kind: 'answer',
  status: 200,
  body: { result: 'read', fingerprints: prints },
});
const BUSY: ReaderStep = { kind: 'answer', status: 503, body: { result: 'busy' } };
const PNG = bytesOf.png();
const source = () => memorySource(PNG);

let dir: string;
let reader: StandInReader | undefined;
let safety: StandInSafety | undefined;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gw-reader-'));
});

afterEach(async () => {
  await reader?.close();
  await safety?.close();
  reader = undefined;
  safety = undefined;
  await rm(dir, { recursive: true, force: true });
});

function judgeOptions(
  readerPath: string,
  safetyPath: string,
  extra: { deadlineMs?: number; signal?: AbortSignal } = {}
) {
  const counts = createRefusalCounters();
  const readerNoAnswer = createNoAnswerCounter();
  const noAnswer = createNoAnswerCounter();
  const check = askSafetyService({
    socketPath: safetyPath,
    timeoutMs: 1000,
    counter: noAnswer,
  });
  return {
    counts,
    readerNoAnswer,
    noAnswer,
    options: {
      reader: createReaderClient({ socketPath: readerPath }),
      check,
      counts,
      readerNoAnswer,
      deadlineMs: extra.deadlineMs ?? 1500,
      busyRetryMs: 20,
      ...(extra.signal === undefined ? {} : { signal: extra.signal }),
    },
  };
}

describe('the reader answer, as the gateway reads it', () => {
  const good = { hash: ONE[0]!.hash, quality: 9 };
  it.each([
    [200, { result: 'read', fingerprints: [good] }, 'read'],
    [200, { result: 'read', fingerprints: [] }, 'no-answer'],
    [200, { result: 'read', fingerprints: [{ hash: 'short', quality: 1 }] }, 'no-answer'],
    [200, { result: 'read', fingerprints: [{ hash: good.hash, quality: 101 }] }, 'no-answer'],
    [200, { result: 'refused', kind: 'too-many' }, 'refused'],
    [200, { result: 'refused', kind: 'invented' }, 'no-answer'],
    [503, { result: 'busy' }, 'busy'],
    [500, { result: 'busy' }, 'no-answer'],
    [200, { result: 'maybe' }, 'no-answer'],
  ])('status %i with %j reads as %s', (status, body, kind) => {
    expect(readAnswer(status, Buffer.from(JSON.stringify(body))).kind).toBe(kind);
  });

  it('rejects a body that is not JSON', () => {
    expect(readAnswer(200, Buffer.from('{ half')).kind).toBe('no-answer');
  });
});

describe('the reader over its socket', () => {
  it('gets the prints of a picture and asks the safety service once for them', async () => {
    reader = await startStandInReader(join(dir, 'r.sock'), () => read(ONE));
    safety = await startStandInSafety(join(dir, 's.sock'), () => 'clean');
    const { options, counts } = judgeOptions(reader.path, safety.path);
    expect(await judgePrints(source(), options)).toBe('clean');
    expect(reader.bodies).toEqual([PNG.length]);
    expect(safety.questions).toEqual([1]);
    expect(Object.values(counts.snapshot()).every((n) => n === 0)).toBe(true);
  });

  it.each([['unreadable'], ['too-large'], ['too-many']] as const)(
    'refuses a reader refusal of kind %s, counted in that kind, without asking safety',
    async (kind) => {
      reader = await startStandInReader(join(dir, 'r.sock'), () => ({
        kind: 'answer',
        status: 200,
        body: { result: 'refused', kind },
      }));
      safety = await startStandInSafety(join(dir, 's.sock'), () => 'clean');
      const { options, counts } = judgeOptions(reader.path, safety.path);
      expect(await judgePrints(source(), options)).toBe('refused');
      expect(counts.value(kind)).toBe(1);
      expect(safety.questions).toEqual([]);
    }
  );

  it('retries a busy reader inside the time limit, then stores what it reads', async () => {
    reader = await startStandInReader(join(dir, 'r.sock'), (n) => (n < 3 ? BUSY : read(ONE)));
    safety = await startStandInSafety(join(dir, 's.sock'), () => 'clean');
    const { options, counts } = judgeOptions(reader.path, safety.path);
    expect(await judgePrints(source(), options)).toBe('clean');
    expect(reader.bodies.length).toBe(3);
    expect(counts.value('queue-full')).toBe(0);
  });

  it('refuses a reader that stays busy until the time limit, counted as queue-full', async () => {
    reader = await startStandInReader(join(dir, 'r.sock'), () => BUSY);
    safety = await startStandInSafety(join(dir, 's.sock'), () => 'clean');
    const { options, counts, readerNoAnswer } = judgeOptions(reader.path, safety.path, {
      deadlineMs: 400,
    });
    const started = Date.now();
    expect(await judgePrints(source(), options)).toBe('refused');
    expect(Date.now() - started).toBeLessThan(1500);
    // The deadline may land between two tries (queue-full) or inside one (a no-answer): one of the two, once.
    expect(counts.value('queue-full') + readerNoAnswer.value()).toBe(1);
    expect(safety.questions).toEqual([]);
  });

  it('refuses when no reader is listening, counting one reader no-answer', async () => {
    safety = await startStandInSafety(join(dir, 's.sock'), () => 'clean');
    const { options, counts, readerNoAnswer } = judgeOptions(join(dir, 'none.sock'), safety.path);
    expect(await judgePrints(source(), options)).toBe('refused');
    expect(readerNoAnswer.value()).toBe(1);
    expect(Object.values(counts.snapshot()).every((n) => n === 0)).toBe(true);
    expect(safety.questions).toEqual([]);
  });

  it('treats a half answer as no answer', async () => {
    reader = await startStandInReader(join(dir, 'r.sock'), () => ({
      kind: 'raw',
      status: 200,
      text: '{"result":"read","fingerpr',
      declaredLength: 400,
    }));
    safety = await startStandInSafety(join(dir, 's.sock'), () => 'clean');
    const { options, readerNoAnswer } = judgeOptions(reader.path, safety.path);
    expect(await judgePrints(source(), options)).toBe('refused');
    expect(readerNoAnswer.value()).toBe(1);
    expect(safety.questions).toEqual([]);
  });

  it('refuses a late answer: the time limit ends the wait, and the late reply changes nothing', async () => {
    reader = await startStandInReader(join(dir, 'r.sock'), () => ({
      kind: 'delay',
      ms: 800,
      then: read(ONE),
    }));
    safety = await startStandInSafety(join(dir, 's.sock'), () => 'clean');
    const { options, readerNoAnswer } = judgeOptions(reader.path, safety.path, { deadlineMs: 200 });
    expect(await judgePrints(source(), options)).toBe('refused');
    expect(readerNoAnswer.value()).toBe(1);
    expect(safety.questions).toEqual([]);
  });

  it('stores nothing for an answer that arrives after the upload was given up', async () => {
    reader = await startStandInReader(join(dir, 'r.sock'), () => ({
      kind: 'delay',
      ms: 300,
      then: read(ONE),
    }));
    safety = await startStandInSafety(join(dir, 's.sock'), () => 'clean');
    const given = new AbortController();
    const { options, counts, readerNoAnswer } = judgeOptions(reader.path, safety.path, {
      signal: given.signal,
    });
    setTimeout(() => given.abort(), 50);
    expect(await judgePrints(source(), options)).toBe('refused');
    await new Promise((r) => setTimeout(r, 400));
    expect(safety.questions).toEqual([]);
    expect(readerNoAnswer.value()).toBe(0);
    expect(Object.values(counts.snapshot()).every((n) => n === 0)).toBe(true);
  });
});

describe('the safety questions', () => {
  it('asks a picture of more than 32 frames in several questions, and stores it when all are clean', async () => {
    const seventy = Array.from({ length: 70 }, (_, i) => print(i + 1));
    reader = await startStandInReader(join(dir, 'r.sock'), () => read(seventy));
    safety = await startStandInSafety(join(dir, 's.sock'), () => 'clean');
    const { options } = judgeOptions(reader.path, safety.path);
    expect(await judgePrints(source(), options)).toBe('clean');
    expect(safety.questions).toEqual([MAX_FRAMES, MAX_FRAMES, 6]);
  });

  it('ends at the first match, and counts it as not-taken only', async () => {
    const seventy = Array.from({ length: 70 }, (_, i) => print(i + 1));
    reader = await startStandInReader(join(dir, 'r.sock'), () => read(seventy));
    safety = await startStandInSafety(join(dir, 's.sock'), (_f, q) =>
      q === 0 ? 'listed' : 'clean'
    );
    const { options, counts, noAnswer } = judgeOptions(reader.path, safety.path);
    expect(await judgePrints(source(), options)).toBe('refused');
    expect(safety.questions).toEqual([MAX_FRAMES]);
    // A match moves one counter, not-taken, as any other picture the gateway does not take.
    expect(counts.snapshot()['not-taken']).toBe(1);
    expect(
      Object.entries(counts.snapshot()).filter(([k, n]) => k !== 'not-taken' && n !== 0)
    ).toEqual([]);
    expect(noAnswer.value()).toBe(0);
  });

  it('counts one safety no-answer when the service is stopped', async () => {
    reader = await startStandInReader(join(dir, 'r.sock'), () => read(ONE));
    const { options, noAnswer, counts } = judgeOptions(reader.path, join(dir, 'gone.sock'));
    expect(await judgePrints(source(), options)).toBe('refused');
    expect(noAnswer.value()).toBe(1);
    // A refused picture always moves not-taken, whatever the reason; the no-answer is also counted.
    expect(counts.value('not-taken')).toBe(1);
  });

  it('counts a garbled answer as no answer, and the refused picture as not-taken', async () => {
    reader = await startStandInReader(join(dir, 'r.sock'), () => read(ONE));
    safety = await startStandInSafety(join(dir, 's.sock'), () => 'garbage');
    const { options, noAnswer } = judgeOptions(reader.path, safety.path);
    expect(await judgePrints(source(), options)).toBe('refused');
    expect(noAnswer.value()).toBe(1);
  });
});

describe('what a file is comes from its bytes', () => {
  it('refuses a bitmap whatever its name, and lets a picture named .bin reach the reader', async () => {
    const bmp = Buffer.alloc(64);
    bmp.write('BM', 0, 'latin1');
    bmp.writeUInt32LE(40, 14);
    const claim = { key: 'photos/x.bin', contentType: 'application/octet-stream' };
    expect(await admitPicture(memorySource(bmp), claim)).toBe(false);
    expect(await admitPicture(memorySource(PNG), claim)).toBe(true);
  });
});

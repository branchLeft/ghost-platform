import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createNoAnswerCounter } from '../src/pictures/ask.js';
import { judgePrints } from '../src/pictures/judge-prints.js';
import { createFairPlaces, type FairPlaces } from '../src/pictures/fair-places.js';
import { createReaderClient } from '../src/pictures/reader-client.js';
import { createRefusalCounters } from '../src/pictures/refusals.js';
import { memorySource } from '../src/pictures/source.js';
import * as bytes from './support/picture-bytes.js';
import { standInPlacesReader, type PlacesReader } from './support/places-reader.js';

// Places are shared fairly (review High 3). The reader's places are read by the gateway's own
// fair share: one customer holds at most half of them, and waiting customers are taken in turn.
// The stand-in reader takes SERVICE_MS per file, so one picture time is SERVICE_MS.

const SERVICE_MS = 150;
const DEADLINE_MS = 30_000;
let dir = '';
let reader: PlacesReader | undefined;
let places: FairPlaces | undefined;
const gate = createFairPlaces({ capacity: 256 * 1024 * 1024, perCustomer: 128 * 1024 * 1024 });

afterEach(async () => {
  await reader?.close();
  reader = undefined;
  if (dir !== '') await rm(dir, { recursive: true, force: true });
  dir = '';
});

async function start(serviceMs: number): Promise<string> {
  dir = await mkdtemp(join(tmpdir(), 'gw-fair-'));
  const path = join(dir, 'reader.sock');
  reader = await standInPlacesReader(path, serviceMs);
  places = createFairPlaces({ capacity: 6, perCustomer: 2 });
  return path;
}

function judge(
  socketPath: string,
  customer: string,
  signal?: AbortSignal
): Promise<'clean' | 'refused'> {
  return judgePrints(memorySource(bytes.png()), {
    reader: createReaderClient({ socketPath }),
    check: async () => 'clean',
    counts: createRefusalCounters(),
    readerNoAnswer: createNoAnswerCounter(),
    gate,
    places,
    customer,
    deadlineMs: DEADLINE_MS,
    ...(signal === undefined ? {} : { signal }),
  });
}

describe('a customer with many slow pictures does not starve another customer', () => {
  it('stores the one picture of customer B within two picture times', async () => {
    const socketPath = await start(SERVICE_MS);
    const heavy = Array.from({ length: 32 }, () => judge(socketPath, 'A'));
    await new Promise((done) => setTimeout(done, 20));
    const started = Date.now();
    const verdict = await judge(socketPath, 'B');
    const took = Date.now() - started;
    await Promise.all(heavy);
    process.stdout.write(`customer B, one picture beside 32 of A: ${took} ms\n`);
    expect(verdict).toBe('clean');
    expect(took).toBeLessThan(2 * SERVICE_MS + 100);
  }, 60_000);
});

describe('an upload whose sender has gone gives its place back at once', () => {
  it('stores a good picture after five abandoned uploads', async () => {
    const socketPath = await start(SERVICE_MS);
    const gone = Array.from({ length: 5 }, () => {
      const ac = new AbortController();
      const p = judge(socketPath, 'A', ac.signal);
      setTimeout(() => ac.abort(), 30);
      return p;
    });
    await Promise.all(gone);
    expect(await judge(socketPath, 'B')).toBe('clean');
  }, 60_000);
});

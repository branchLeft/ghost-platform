import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createNoAnswerCounter } from '../src/pictures/ask.js';
import { createFairPlaces } from '../src/pictures/fair-places.js';
import { judgePrints } from '../src/pictures/judge-prints.js';
import { createReaderClient } from '../src/pictures/reader-client.js';
import { createRefusalCounters, type RefusalCounts } from '../src/pictures/refusals.js';
import { memorySource } from '../src/pictures/source.js';
import * as bytes from './support/picture-bytes.js';
import { standInPlacesReader, type PlacesReader } from './support/places-reader.js';

// One customer's import of PICTURES pictures through the gateway's picture check: the real judge, the
// fair places and the real reader client over a unix socket. The reader is a stand-in with the
// reader's places (2 read at once, 4 waiting) and 150 ms for each file. The safety service says clean.

const SERVICE_MS = 150;
const PICTURES = 200;
const DEADLINE_MS = 60_000;

let dir = '';
let reader: PlacesReader | undefined;
afterEach(async () => {
  await reader?.close();
  reader = undefined;
  if (dir !== '') await rm(dir, { recursive: true, force: true });
  dir = '';
});

interface Run {
  readonly refused: number;
  readonly counts: RefusalCounts;
  readonly stored: number;
  readonly seconds: number;
  readonly readerNoAnswer: number;
}

/** Sends the pictures `width` at a time for one customer: the next starts when one of the running ones is done. */
async function importInWaves(width: number): Promise<Run> {
  dir = await mkdtemp(join(tmpdir(), 'gw-import-'));
  reader = await standInPlacesReader(join(dir, 'reader.sock'), SERVICE_MS);
  const counts = createRefusalCounters();
  const readerNoAnswer = createNoAnswerCounter();
  const gate = createFairPlaces({ capacity: 256 * 1024 * 1024, perCustomer: 128 * 1024 * 1024 });
  const places = createFairPlaces({ capacity: 6, perCustomer: 2 });
  const client = createReaderClient({ socketPath: reader.path });
  const started = Date.now();
  let next = 0;
  const verdicts: ('clean' | 'refused')[] = [];
  const lane = async (): Promise<void> => {
    while (next < PICTURES) {
      next += 1;
      verdicts.push(
        await judgePrints(memorySource(bytes.png()), {
          reader: client,
          check: async () => 'clean',
          counts,
          readerNoAnswer,
          gate,
          places,
          customer: 'import',
          deadlineMs: DEADLINE_MS,
        })
      );
    }
  };
  await Promise.all(Array.from({ length: width }, () => lane()));
  const stored = verdicts.filter((v) => v === 'clean').length;
  return {
    refused: PICTURES - stored,
    counts: counts.snapshot(),
    stored,
    seconds: (Date.now() - started) / 1000,
    readerNoAnswer: readerNoAnswer.value(),
  };
}

describe('an import of 200 pictures by one customer through the picture check', () => {
  it.each([8, 32, 200])(
    'loses none when sent %i at a time',
    async (width) => {
      const run = await importInWaves(width);
      process.stdout.write(`import ${width} at a time: ${JSON.stringify(run)}\n`);
      expect(run.refused).toBe(0);
      expect(run.readerNoAnswer).toBe(0);
    },
    120_000
  );
});

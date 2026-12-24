import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createNoAnswerCounter } from '../src/pictures/ask.js';
import { createRefusalCounters, type RefusalCounts } from '../src/pictures/refusals.js';
import { createReaderClient } from '../src/pictures/reader-client.js';
import { createReadGate, judgePrints } from '../src/pictures/judge-prints.js';
import { memorySource } from '../src/pictures/source.js';
import * as bytes from './support/picture-bytes.js';

// One import's pictures through the gateway's picture check: the real judge, the
// real reader client over a unix socket, the gate and the busy retry. The reader is
// a stand-in that keeps the reader's places (2 files at once, 4 waiting, then busy)
// and takes 150 ms for each file. The safety service says clean at once, so the
// numbers are the reader's and the gateway's, not the safety service's.

const CLEAN_PRINT = 'LEsRNAAAggBVSyxLETSCABE0LEsRNFVLETQsS14BETQ=';
const READER_LANES = 2;
const READER_WAITING = 4;
const READER_MS = 150;
/** The gateway's own gate, as start.ts sets it. */
const GATE_LIMIT = 8;
/** The gateway's picture time limit, as config sets it by default. */
const DEADLINE_MS = 30_000;
const PICTURES = 200;

let dir = '';
let reader: Server | undefined;

afterEach(async () => {
  await new Promise<void>((done) => (reader ? reader.close(() => done()) : done()));
  reader = undefined;
  if (dir !== '') await rm(dir, { recursive: true, force: true });
  dir = '';
});

/** A reader with the pool's places: READER_LANES running, READER_WAITING queued, then 503 busy. */
function standInReader(socketPath: string): Promise<void> {
  let running = 0;
  const queue: (() => void)[] = [];
  const serve = (answer: () => void): void => {
    running += 1;
    setTimeout(() => {
      running -= 1;
      answer();
      const next = queue.shift();
      if (next !== undefined) serve(next);
    }, READER_MS);
  };
  reader = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const reply = (status: number, body: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify(body));
      };
      const read = (): void =>
        reply(200, { result: 'read', fingerprints: [{ hash: CLEAN_PRINT, quality: 1 }] });
      if (running + queue.length >= READER_LANES + READER_WAITING) {
        return reply(503, { result: 'busy' });
      }
      if (running < READER_LANES) serve(read);
      else queue.push(read);
    });
  });
  return new Promise<void>((done) => reader?.listen(socketPath, () => done()));
}

interface Run {
  readonly refused: number;
  readonly counts: RefusalCounts;
  readonly stored: number;
  readonly seconds: number;
  readonly readerNoAnswer: number;
}

describe('an import of 200 pictures through the picture check', () => {
  it.each([8, 32, 200])(
    'sent %i at a time',
    async (width) => {
      dir = await mkdtemp(join(tmpdir(), 'gw-import-'));
      const socketPath = join(dir, 'reader.sock');
      await standInReader(socketPath);
      const run = await importAllInWaves(socketPath, width);
      process.stdout.write(`import ${width} at a time: ${JSON.stringify(run)}\n`);
      expect(run.readerNoAnswer).toBe(0);
      if (width <= 32) expect(run.refused).toBe(0);
    },
    120_000
  );
});

/** Sends the pictures `width` at a time: the next starts when one of the running ones is done. */
async function importAllInWaves(socketPath: string, width: number): Promise<Run> {
  const counts = createRefusalCounters();
  const readerNoAnswer = createNoAnswerCounter();
  const gate = createReadGate(GATE_LIMIT);
  const reader = createReaderClient({ socketPath });
  const started = Date.now();
  let next = 0;
  const verdicts: ('clean' | 'refused')[] = [];
  const lane = async (): Promise<void> => {
    while (next < PICTURES) {
      next += 1;
      verdicts.push(
        await judgePrints(memorySource(bytes.png()), {
          reader,
          check: async () => 'clean',
          counts,
          readerNoAnswer,
          gate,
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

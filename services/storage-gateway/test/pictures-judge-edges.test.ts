import { describe, expect, it } from 'vitest';
import { createNoAnswerCounter } from '../src/pictures/ask.js';
import {
  judgePrints,
  MAX_FINGERPRINT_BYTES,
  type JudgeOptions,
} from '../src/pictures/judge-prints.js';
import { readAnswer, type ReaderCall, type ReaderOutcome } from '../src/pictures/reader-client.js';
import { createRefusalCounters } from '../src/pictures/refusals.js';
import { memorySource, type ByteSource } from '../src/pictures/source.js';
import type { FairPlaces } from '../src/pictures/fair-places.js';
import { png } from './support/picture-bytes.js';

// The judgement of one picture: refused or stored, each refusal counted once, in its kind. The reader and
// the check are stood in here: the real ones are tested in their own files.

const HASH = 'LEsRNAAAggBVSyxLETSCABE0LEsRNFVLETQsS14BETQ=';
const PRINTS = [{ hash: HASH, quality: 50 }];

/** A reader that answers each call with the next outcome of `outcomes`; the last one repeats. */
function readerOf(...outcomes: ReaderOutcome[]): ReaderCall {
  let next = 0;
  return async () => {
    const outcome = outcomes[Math.min(next, outcomes.length - 1)] as ReaderOutcome;
    next += 1;
    return outcome;
  };
}
const READ: ReaderOutcome = { kind: 'read', prints: PRINTS };
const CLEAN = async () => 'clean' as const;

function options(
  overrides: Partial<JudgeOptions>
): JudgeOptions & { counts: ReturnType<typeof createRefusalCounters> } {
  return {
    reader: readerOf(READ),
    check: CLEAN,
    counts: createRefusalCounters(),
    deadlineMs: 5_000,
    busyRetryMs: 1,
    ...overrides,
  } as JudgeOptions & { counts: ReturnType<typeof createRefusalCounters> };
}

describe('judging a picture', () => {
  it('stores a picture the reader reads and the check calls clean', async () => {
    const opts = options({});
    expect(await judgePrints(memorySource(png()), opts)).toBe('clean');
    expect(opts.counts.snapshot().unreadable).toBe(0);
  });

  it('a picture that the reader cannot read is refused unreadable, and the check is never asked', async () => {
    const opts = options({
      reader: readerOf({ kind: 'refused', reason: 'unreadable' }),
      check: async () => {
        throw new Error('not asked');
      },
    });
    expect(await judgePrints(memorySource(png()), opts)).toBe('refused');
    expect(opts.counts.value('unreadable')).toBe(1);
  });

  it('without a reader or a check, a raster picture is refused as a service error, and counted once', async () => {
    const opts = options({ reader: undefined });
    expect(await judgePrints(memorySource(png()), opts)).toBe('refused');
    expect(opts.counts.value('service-error')).toBe(1);
    const noCheck = options({ check: undefined });
    expect(await judgePrints(memorySource(png()), noCheck)).toBe('refused');
    expect(noCheck.counts.value('service-error')).toBe(1);
  });

  it('a file over the reader limit is refused too-large before any byte is read', async () => {
    const huge: ByteSource = {
      size: MAX_FINGERPRINT_BYTES + 1,
      read: async (offset, length) => png().subarray(offset, offset + length),
    };
    const opts = options({});
    expect(await judgePrints(huge, opts)).toBe('refused');
    expect(opts.counts.value('too-large')).toBe(1);
  });

  it('a file whose bytes come back short is refused unreadable', async () => {
    const short: ByteSource = {
      size: png().length,
      read: async (offset, length) => png().subarray(offset, offset + Math.min(length, 10)),
    };
    const opts = options({});
    expect(await judgePrints(short, opts)).toBe('refused');
    expect(opts.counts.value('unreadable')).toBe(1);
  });

  it('a check that says no refuses the picture as not-taken; a check that throws is no yes', async () => {
    const no = options({ check: async () => 'refused' });
    expect(await judgePrints(memorySource(png()), no)).toBe('refused');
    expect(no.counts.value('not-taken')).toBe(1);
    const throws = options({
      check: async () => {
        throw new Error('down');
      },
    });
    expect(await judgePrints(memorySource(png()), throws)).toBe('refused');
    expect(throws.counts.value('not-taken')).toBe(1);
  });

  it('a reader that gives no answer is counted once on the no-answer counter and refuses the picture', async () => {
    const noAnswer = createNoAnswerCounter();
    const opts = options({ reader: readerOf({ kind: 'no-answer' }), readerNoAnswer: noAnswer });
    expect(await judgePrints(memorySource(png()), opts)).toBe('refused');
    expect(noAnswer.value()).toBe(1);
  });

  it('a busy reader is asked again until it reads the picture, within the time limit', async () => {
    const opts = options({ reader: readerOf({ kind: 'busy' }, { kind: 'busy' }, READ) });
    expect(await judgePrints(memorySource(png()), opts)).toBe('clean');
  });

  it('a reader that stays busy past the time limit refuses the picture as queue-full', async () => {
    const opts = options({ reader: readerOf({ kind: 'busy' }), deadlineMs: 30, busyRetryMs: 5 });
    expect(await judgePrints(memorySource(png()), opts)).toBe('refused');
    expect(opts.counts.value('queue-full')).toBe(1);
  });

  it('a reader that is busy when the upload is given up refuses with nothing counted', async () => {
    const controller = new AbortController();
    const opts = options({
      reader: readerOf({ kind: 'busy' }),
      signal: controller.signal,
      deadlineMs: 5_000,
      busyRetryMs: 20,
    });
    setTimeout(() => controller.abort(), 10);
    expect(await judgePrints(memorySource(png()), opts)).toBe('refused');
    expect(opts.counts.value('queue-full')).toBe(0);
  });

  it('a gate that does not let the picture in before its time limit refuses it queue-full', async () => {
    const gate = { acquire: async () => undefined } as unknown as FairPlaces;
    const opts = options({ gate });
    expect(await judgePrints(memorySource(png()), opts)).toBe('refused');
    expect(opts.counts.value('queue-full')).toBe(1);
  });

  it('a gate held for the picture is given back once it is judged', async () => {
    let released = 0;
    const gate = {
      acquire: async () => ({
        release: () => {
          released += 1;
        },
      }),
    } as unknown as FairPlaces;
    expect(await judgePrints(memorySource(png()), options({ gate }))).toBe('clean');
    expect(released).toBe(1);
  });

  it('a reader place that is not free before the time limit refuses the picture queue-full', async () => {
    const places = { acquire: async () => undefined } as unknown as FairPlaces;
    const opts = options({ places });
    expect(await judgePrints(memorySource(png()), opts)).toBe('refused');
    expect(opts.counts.value('queue-full')).toBe(1);
  });

  it('a check asked in questions of at most 32 prints; the first refusal ends the questions', async () => {
    const many = Array.from({ length: 70 }, () => ({ hash: HASH, quality: 1 }));
    const asked: number[] = [];
    const reader = readerOf({ kind: 'read', prints: many });
    const opts = options({
      reader,
      check: async (prints) => {
        asked.push(prints.length);
        return asked.length === 2 ? 'refused' : 'clean';
      },
    });
    expect(await judgePrints(memorySource(png()), opts)).toBe('refused');
    expect(asked).toEqual([32, 32]);
  });
});

describe('the reader answer, read from its status and body', () => {
  const body = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));

  it('reads a complete answer of prints, and a refusal of a known kind', () => {
    expect(
      readAnswer(200, body({ result: 'read', fingerprints: [{ hash: HASH, quality: 3 }] }))
    ).toEqual({
      kind: 'read',
      prints: [{ hash: HASH, quality: 3 }],
    });
    expect(readAnswer(200, body({ result: 'refused', kind: 'too-many' }))).toEqual({
      kind: 'refused',
      reason: 'too-many',
    });
  });

  it('a busy answer is busy only with a 503 and the busy result', () => {
    expect(readAnswer(503, body({ result: 'busy' }))).toEqual({ kind: 'busy' });
    expect(readAnswer(503, body({ result: 'error' })).kind).toBe('no-answer');
    expect(readAnswer(200, body({ result: 'busy' })).kind).toBe('no-answer');
  });

  it('anything else is no answer: no status, a body that is not JSON, an array or null, a refusal of an unknown kind, or a read that is not whole', () => {
    expect(readAnswer(undefined, body({ result: 'read' })).kind).toBe('no-answer');
    expect(readAnswer(200, Buffer.from('{not json')).kind).toBe('no-answer');
    expect(readAnswer(200, body([1])).kind).toBe('no-answer');
    expect(readAnswer(200, body(null)).kind).toBe('no-answer');
    expect(readAnswer(200, body({ result: 'refused', kind: 'bad-pixels' })).kind).toBe('no-answer');
    expect(readAnswer(200, body({ result: 'refused' })).kind).toBe('no-answer');
    expect(readAnswer(500, body({ result: 'read', fingerprints: [] })).kind).toBe('no-answer');
    expect(readAnswer(200, body({ result: 'nope' })).kind).toBe('no-answer');
    expect(readAnswer(200, body({ result: 'read', fingerprints: {} })).kind).toBe('no-answer');
  });

  it('a read answer must hold between one and 300 prints, each with a hash and a number quality', () => {
    expect(readAnswer(200, body({ result: 'read', fingerprints: [] })).kind).toBe('no-answer');
    const many = Array.from({ length: 301 }, () => ({ hash: HASH, quality: 1 }));
    expect(readAnswer(200, body({ result: 'read', fingerprints: many })).kind).toBe('no-answer');
    expect(readAnswer(200, body({ result: 'read', fingerprints: [null] })).kind).toBe('no-answer');
    expect(
      readAnswer(200, body({ result: 'read', fingerprints: [{ hash: 'short', quality: 1 }] })).kind
    ).toBe('no-answer');
    expect(
      readAnswer(200, body({ result: 'read', fingerprints: [{ hash: HASH, quality: 'high' }] }))
        .kind
    ).toBe('no-answer');
  });
});

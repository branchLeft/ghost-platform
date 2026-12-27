import { describe, expect, it } from 'vitest';
import { createFairPlaces } from '../src/pictures/fair-places.js';
import { judgePrints, type JudgeOptions } from '../src/pictures/judge-prints.js';
import type { ReaderOutcome } from '../src/pictures/reader-client.js';
import { createRefusalCounters } from '../src/pictures/refusals.js';
import { memorySource } from '../src/pictures/source.js';
import * as bytes from './support/picture-bytes.js';

// The picture check's own branches: a wait that ends on the deadline, a busy reader, a safety check that
// throws, an upload given up during the check. No reader or safety service: stand-ins only.

const HASH = `${'A'.repeat(43)}=`;
const readOne = async (): Promise<ReaderOutcome> => ({
  kind: 'read',
  prints: [{ hash: HASH, quality: 1 }],
});
const clean = async (): Promise<'clean'> => 'clean';

function options(
  extra: Partial<JudgeOptions>
): JudgeOptions & { counts: ReturnType<typeof createRefusalCounters> } {
  const counts = createRefusalCounters();
  return {
    reader: readOne,
    check: clean,
    counts,
    deadlineMs: 60,
    busyRetryMs: 5,
    ...extra,
  } as JudgeOptions & { counts: ReturnType<typeof createRefusalCounters> };
}

const open = (): AbortSignal => new AbortController().signal;

describe('the picture check gives up on its own deadline', () => {
  it('refuses as queue-full when the gate is still held at the deadline', async () => {
    const gate = createFairPlaces({ capacity: 4, perCustomer: 4 });
    await gate.acquire('someone-else', 4, open());
    const opts = options({ gate, customer: 'me' });
    expect(await judgePrints(memorySource(bytes.png()), opts)).toBe('refused');
    expect(opts.counts.value('queue-full')).toBe(1);
  });

  it('refuses as queue-full when every reader place is still held at the deadline', async () => {
    const places = createFairPlaces({ capacity: 1, perCustomer: 1 });
    await places.acquire('someone-else', 1, open());
    const opts = options({ places, customer: 'me' });
    expect(await judgePrints(memorySource(bytes.png()), opts)).toBe('refused');
    expect(opts.counts.value('queue-full')).toBe(1);
  });

  it('keeps asking a busy reader until the deadline, then refuses as queue-full', async () => {
    let asked = 0;
    const busy = async (): Promise<ReaderOutcome> => {
      asked += 1;
      return { kind: 'busy' };
    };
    const opts = options({ reader: busy });
    expect(await judgePrints(memorySource(bytes.png()), opts)).toBe('refused');
    expect(asked).toBeGreaterThan(1);
    expect(opts.counts.value('queue-full')).toBe(1);
  });
});

describe('the safety check', () => {
  it('a check that throws refuses the picture as not-taken', async () => {
    const opts = options({
      check: async () => {
        throw new Error('the safety service broke');
      },
    });
    expect(await judgePrints(memorySource(bytes.png()), opts)).toBe('refused');
    expect(opts.counts.value('not-taken')).toBe(1);
  });

  it('an upload given up during the check is refused and counts nothing', async () => {
    const upload = new AbortController();
    const opts = options({
      signal: upload.signal,
      check: async () => {
        upload.abort();
        return 'clean';
      },
    });
    expect(await judgePrints(memorySource(bytes.png()), opts)).toBe('refused');
    expect(opts.counts.snapshot()).toEqual({
      'service-error': 0,
      'queue-full': 0,
      unreadable: 0,
      'too-large': 0,
      'too-many': 0,
      'not-taken': 0,
    });
  });
});

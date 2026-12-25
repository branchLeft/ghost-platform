import { describe, expect, it } from 'vitest';
import { createFingerprintPool } from '../../src/reader/fingerprint-pool.js';

// A file whose sender has gone gives its place back at once (review High 3): the child reading it
// is stopped and the place is free for the next file, which need not wait for the child to end.

describe('the pool gives a place back when the sender of a file has gone', () => {
  it('stops the child at once and frees the place', async () => {
    // A child that never answers: it sleeps. Only the abort can end the file early.
    const pool = createFingerprintPool({
      childEntry: '-e',
      childExecArgv: [],
      childArgs: ['setTimeout(() => {}, 20000)'],
      size: 1,
      queueLimit: 0,
      timeoutMs: 15_000,
    });
    const ac = new AbortController();
    const started = Date.now();
    const pending = pool.fingerprint(Buffer.from('x'), ac.signal);
    setTimeout(() => ac.abort(), 100);
    await pending;
    const took = Date.now() - started;
    expect(took).toBeLessThan(1000);
    pool.close();
  }, 30_000);
});

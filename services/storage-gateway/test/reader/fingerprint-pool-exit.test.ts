import { describe, expect, it } from 'vitest';
import { createFingerprintPool } from '../../src/reader/fingerprint-pool.js';

// A user that cannot be cleared is retired, and the reader must not keep serving with one user fewer than it
// has places: the process is ended so the service restarts with every user (review High, fingerprint-pool).

describe('the reader ends its process when a child user cannot be cleared', () => {
  it('calls the exit hook, and refuses the file as not-cleared', async () => {
    const ended: string[] = [];
    const pool = createFingerprintPool({
      childEntry: '-e',
      childExecArgv: [],
      childArgs: ['0'],
      childUids: [60201],
      size: 1,
      queueLimit: 0,
      timeoutMs: 5_000,
      clearDeps: { list: () => [9], kill: () => undefined, wait: async () => undefined },
      onUnclearable: () => ended.push('exit'),
    });
    const outcome = await pool.fingerprint(Buffer.from('x'));
    expect(outcome).toEqual(expect.objectContaining({ ok: false, reason: 'not-cleared' }));
    expect(ended).toEqual(['exit']);
    pool.close();
  }, 30_000);
});

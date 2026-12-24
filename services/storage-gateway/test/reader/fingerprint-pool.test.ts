import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createFingerprintPool,
  lockedExecArgv,
  type FingerprintPool,
} from '../../src/reader/fingerprint-pool.js';

// The pool, against stand-in children that answer, refuse, speak garbage, hang,
// crash, or hold too much memory. The real child is covered in
// pictures-fingerprint-known.test.ts.

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(here, '../support/fingerprint-fixture-child.ts');
const PICTURE = Buffer.from('not really a picture: the fixture does not read it');
const pools: FingerprintPool[] = [];

function pool(
  mode: string,
  options: Parameters<typeof createFingerprintPool>[0] = {}
): FingerprintPool {
  const made = createFingerprintPool({
    childEntry: FIXTURE,
    childExecArgv: [],
    childArgs: [mode],
    timeoutMs: 1000,
    ...options,
  });
  pools.push(made);
  return made;
}

afterEach(() => {
  for (const p of pools.splice(0)) p.close();
});

describe('a child’s answer is trusted only as one print per frame', () => {
  it('returns the child’s print for the picture', async () => {
    const outcome = await pool('answer', { size: 1 }).fingerprint(PICTURE);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.prints).toEqual([
        { hash: 'LEsRNAAAggBVSyxLETSCABE0LEsRNFVLETQsS14BETQ=', quality: 1 },
      ]);
    }
  });

  it('refuses a child that says the picture is not one', async () => {
    const outcome = await pool('refuse', { size: 1 }).fingerprint(PICTURE);
    expect(outcome).toEqual({ ok: false, reason: 'refused-by-child', detail: 'not-an-image' });
  });

  it('refuses an answer that is not JSON', async () => {
    expect(await pool('garbage', { size: 1 }).fingerprint(PICTURE)).toMatchObject({
      ok: false,
      reason: 'bad-answer',
    });
  });

  it('refuses an empty picture without starting a child', async () => {
    expect(await pool('answer', { size: 1 }).fingerprint(Buffer.alloc(0))).toEqual({
      ok: false,
      reason: 'empty',
    });
  });
});

describe('the lock the production child runs under', () => {
  it('gives an empty environment, no read outside the package, and no child process', async () => {
    const root = resolve(here, '..');
    const outcome = await createFingerprintPool({
      childEntry: FIXTURE,
      childExecArgv: [...lockedExecArgv(root), '--experimental-strip-types'],
      childArgs: ['probe'],
      size: 1,
      timeoutMs: 5000,
    }).fingerprint(PICTURE);
    expect(outcome).toEqual({
      ok: false,
      reason: 'refused-by-child',
      detail: 'probe env=0 outside=denied spawn=denied',
    });
  });
});

describe('every failure is a refusal', () => {
  it('refuses a child that hangs, at the time limit', async () => {
    const started = Date.now();
    const outcome = await pool('hang', { size: 1, timeoutMs: 300 }).fingerprint(PICTURE);
    expect(outcome).toEqual({ ok: false, reason: 'timeout' });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('refuses a child that crashes', async () => {
    expect(await pool('crash', { size: 1 }).fingerprint(PICTURE)).toEqual({
      ok: false,
      reason: 'crashed',
    });
  });

  it('refuses the file that finds every place taken', async () => {
    const p = pool('hang', { size: 1, queueLimit: 1, timeoutMs: 400 });
    const [first, second, third] = await Promise.all([
      p.fingerprint(PICTURE),
      p.fingerprint(PICTURE),
      p.fingerprint(PICTURE),
    ]);
    expect(third).toEqual({ ok: false, reason: 'queue-full' });
    expect(first).toEqual({ ok: false, reason: 'timeout' });
    expect(second).toEqual({ ok: false, reason: 'timeout' });
  });

  it('refuses everything after close', async () => {
    const p = pool('answer', { size: 1 });
    p.close();
    expect(await p.fingerprint(PICTURE)).toEqual({ ok: false, reason: 'closed' });
  });
});

describe('places: two read at once, four waiting, the rest refused', () => {
  it('answers each file that finds a place, and refuses the other', async () => {
    const p = pool('answer', { size: 2, queueLimit: 4 });
    const outcomes = await Promise.all(Array.from({ length: 9 }, () => p.fingerprint(PICTURE)));
    expect(outcomes.filter((o) => o.ok).length).toBe(6);
    expect(outcomes.filter((o) => !o.ok && o.reason === 'queue-full').length).toBe(3);
  });
});

describe('a child that ends itself does not take the next file down', () => {
  it('answers every file that follows one from a child which ends after its answer', async () => {
    const p = pool('selfend', { size: 1 });
    for (let i = 0; i < 3; i += 1) {
      expect((await p.fingerprint(PICTURE)).ok).toBe(true);
    }
  });
});

describe('one child for each file: a child never answers a second file', () => {
  it('starts a new child for each file, so no two files share a process', async () => {
    const p = pool('answer', { size: 1 });
    const pids = new Set<number>();
    for (let i = 0; i < 4; i += 1) {
      const outcome = await p.fingerprint(PICTURE);
      if (!outcome.ok || outcome.childPid === undefined) throw new Error('expected an answer');
      pids.add(outcome.childPid);
    }
    expect(pids.size).toBe(4);
  });
});

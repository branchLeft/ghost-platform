import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createFingerprintPool, lockedExecArgv } from '../src/pictures/fingerprint-pool.js';

// The real child, on pictures whose hashes the adapter's own tests hold
// (test/unit/pdq.test.ts). The child needs sharp, which this package does not
// declare yet; without it every picture is refused, and these tests are
// skipped rather than passed. They run where sharp resolves.

const here = dirname(fileURLToPath(import.meta.url));
const ADAPTER_FIXTURES = resolve(here, '../../../adapters/scanning-storage/test/fixtures');
const CHILD = resolve(here, '../src/pictures/fingerprint-child.ts');
const PKG_ROOT = resolve(here, '..');

function sharpResolves(): boolean {
  try {
    createRequire(resolve(here, '../src/pictures/x.ts'))('sharp');
    return true;
  } catch {
    return false;
  }
}

const known: Array<[string, string]> = [
  ['clean.png', 'LEsRNAAAggBVSyxLETSCABE0LEsRNFVLETQsS14BETQ='],
  ['bad.png', 'ETQAABE0E6AAABE0LEsRNBE0ETSCAFVLAAAZDBE0AX4='],
];

describe.runIf(sharpResolves())('the real child, under the lock, on known pictures', () => {
  it.each(known)('%s gets the hash the adapter’s test holds', async (file, hash) => {
    const p = createFingerprintPool({
      childEntry: CHILD,
      childExecArgv: [
        ...lockedExecArgv(PKG_ROOT).filter((f) => !f.startsWith('--max-old')),
        '--experimental-strip-types',
      ],
      size: 1,
    });
    try {
      const outcome = await p.fingerprint(readFileSync(resolve(ADAPTER_FIXTURES, file)));
      expect(outcome.ok).toBe(true);
      if (outcome.ok) expect(outcome.prints).toEqual([{ hash, quality: expect.any(Number) }]);
    } finally {
      p.close();
    }
  });
});

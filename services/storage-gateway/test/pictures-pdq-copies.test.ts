import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The fingerprint reader is a byte-identical copy of the scanning adapter's
// pdq.js and vendored pdq-ts. A change to either side that is not made to both
// fails here.

const here = dirname(fileURLToPath(import.meta.url));
const ADAPTER = resolve(here, '../../../adapters/scanning-storage/src');
const COPY = resolve(here, '../src/pictures/shared');
const VENDORED = ['LICENSE', 'NOTICE', 'PIN.json', 'dct-table.js', 'hash.js', 'index.js', 'pdq.js'];

describe('the fingerprint reader is a byte-identical copy of the adapter’s', () => {
  it('pdq.cjs is pdq.js', () => {
    expect(
      readFileSync(resolve(COPY, 'pdq.cjs')).equals(readFileSync(resolve(ADAPTER, 'pdq.js')))
    ).toBe(true);
  });

  it.each(VENDORED)('pdq-ts/%s is the adapter’s', (file) => {
    const copy = readFileSync(resolve(COPY, 'pdq-ts', file));
    const original = readFileSync(resolve(ADAPTER, 'pdq-ts', file));
    expect(copy.equals(original)).toBe(true);
  });

  it('copies no vendored file the adapter does not have', () => {
    const copied = readdirSync(resolve(COPY, 'pdq-ts'))
      .filter((f) => f !== 'package.json')
      .sort();
    expect(copied).toEqual([...VENDORED].sort());
  });

  it('holds the vendored pdq-ts to its recorded SHA-256', () => {
    const pin = JSON.parse(readFileSync(resolve(COPY, 'pdq-ts/PIN.json'), 'utf8')) as {
      sha256: Record<string, string>;
    };
    for (const file of Object.keys(pin.sha256)) {
      const digest = createHash('sha256')
        .update(readFileSync(resolve(COPY, 'pdq-ts', file)))
        .digest('hex');
      expect(digest).toBe(pin.sha256[file]);
    }
  });
});

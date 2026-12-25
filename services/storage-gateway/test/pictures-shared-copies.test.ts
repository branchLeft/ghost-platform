import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The picture readers are copied from the scanning adapter, which keeps the
// original. Each copy must stay byte-identical: a change to either side that is
// not made to both fails here, so the two cannot quietly disagree about what a
// picture is.

const here = dirname(fileURLToPath(import.meta.url));
const SOURCE = resolve(here, '../../../adapters/scanning-storage/src');
const COPY = resolve(here, '../src/pictures/shared');

const PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['image-kind.js', 'image-kind.cjs'],
  ['media-kind.js', 'media-kind.cjs'],
  ['content-type.js', 'content-type.cjs'],
];

describe('the shared picture readers are byte-identical copies', () => {
  it.each(PAIRS)('%s and %s are the same bytes', (source, copy) => {
    const original = readFileSync(resolve(SOURCE, source));
    const duplicate = readFileSync(resolve(COPY, copy));
    expect(duplicate.equals(original)).toBe(true);
  });
});

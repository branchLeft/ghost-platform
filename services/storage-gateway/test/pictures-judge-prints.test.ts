import { describe, expect, it } from 'vitest';
import { judgePrints } from '../src/pictures/judge-prints.js';
import { memorySource } from '../src/pictures/source.js';
import type { FingerprintOutcome, PrintsCheck } from '../src/pictures/prints.js';
import * as bytesOf from './support/picture-bytes.js';

const PRINT = 'LEsRNAAAggBVSyxLETSCABE0LEsRNFVLETQsS14BETQ=';
const bytes = memorySource(bytesOf.png());

// Bytes that are not a raster picture have nothing to fingerprint: they pass.
it('passes bytes that are not a picture, without asking anything', async () => {
  const video = memorySource(Buffer.from('not a picture at all, just bytes'));
  expect(await judgePrints(video, undefined, undefined)).toBe('clean');
});
const answered: () => Promise<FingerprintOutcome> = async () => ({
  ok: true,
  prints: [{ hash: PRINT, quality: 9 }],
});
const clean: PrintsCheck = async () => 'clean';

describe('a picture is stored only when it has prints and the check says clean', () => {
  it('stores a fingerprinted picture the check calls clean', async () => {
    expect(await judgePrints(bytes, answered, clean)).toBe('clean');
  });

  it('refuses when the fingerprint function is missing', async () => {
    expect(await judgePrints(bytes, undefined, clean)).toBe('refused');
  });

  it('refuses when the check function is missing', async () => {
    expect(await judgePrints(bytes, answered, undefined)).toBe('refused');
  });

  it('refuses when the check says refused, throws, or answers something else', async () => {
    expect(await judgePrints(bytes, answered, async () => 'refused')).toBe('refused');
    expect(
      await judgePrints(bytes, answered, async () => {
        throw new Error('x');
      })
    ).toBe('refused');
    expect(
      await judgePrints(bytes, answered, (async () => 'maybe') as unknown as PrintsCheck)
    ).toBe('refused');
  });

  it('refuses a picture whose fingerprint failed, without asking the check', async () => {
    let asked = false;
    const failed: () => Promise<FingerprintOutcome> = async () => ({
      ok: false,
      reason: 'timeout',
    });
    const check: PrintsCheck = async () => {
      asked = true;
      return 'clean';
    };
    expect(await judgePrints(bytes, failed, check)).toBe('refused');
    expect(asked).toBe(false);
  });
});

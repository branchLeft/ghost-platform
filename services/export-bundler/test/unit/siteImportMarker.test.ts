import { describe, expect, it } from 'vitest';
import { parseMarker } from '../../src/siteImportMarker.js';

describe('parseMarker reads a marker file and refuses what is not one', () => {
  it.each(['null', '5', '"text"', '[]'])(
    'refuses a JSON value that is not an object: %s',
    (text) => {
      expect(parseMarker(text)).toBeUndefined();
    }
  );

  it('refuses a marker of another version', () => {
    expect(parseMarker(JSON.stringify({ version: 2 }))).toBeUndefined();
  });

  it('reads an absent baseline as empty, and an empty promotion as none', () => {
    const record = parseMarker(JSON.stringify({ version: 1, promotion: '' }));
    expect(record).toEqual({
      version: 1,
      promotion: null,
      baseline: { posts: [], tags: [], newsletters: [], labels: [], files: [] },
      passed: null,
      resetting: null,
    });
  });

  it('keeps only the strings of each baseline list', () => {
    const record = parseMarker(
      JSON.stringify({
        version: 1,
        promotion: 'promo-1',
        baseline: { posts: ['a', 7, null], tags: 'not a list', files: ['x.png'] },
      })
    );
    expect(record?.promotion).toBe('promo-1');
    expect(record?.baseline).toEqual({
      posts: ['a'],
      tags: [],
      newsletters: [],
      labels: [],
      files: ['x.png'],
    });
  });

  it('reads the counts of a passed import only when all three are numbers', () => {
    const whole = parseMarker(
      JSON.stringify({ version: 1, passed: { posts: 2, pages: 1, members: 3 } })
    );
    expect(whole?.passed).toEqual({ posts: 2, pages: 1, members: 3 });
    const partial = parseMarker(JSON.stringify({ version: 1, passed: { posts: 2, pages: 1 } }));
    expect(partial?.passed).toBeNull();
  });

  it('reads a reset in progress only when it names its promotion', () => {
    const named = parseMarker(JSON.stringify({ version: 1, resetting: { promotion: 'promo-1' } }));
    expect(named?.resetting).toEqual({ promotion: 'promo-1' });
    const unnamed = parseMarker(JSON.stringify({ version: 1, resetting: { promotion: 4 } }));
    expect(unnamed?.resetting).toBeNull();
  });
});

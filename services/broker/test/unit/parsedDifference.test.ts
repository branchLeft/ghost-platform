import { describe, expect, it } from 'vitest';
import { compareParsed } from '../../src/parsedDifference.js';

describe('compareParsed', () => {
  it('reports a key the parsed copy dropped as unknown, by its dotted path', () => {
    const sent = { descriptor: { hostname: { sub: 'k7m', extra: 'dropped' } } };
    const parsed = { descriptor: { hostname: { sub: 'k7m' } } };
    expect(compareParsed(sent, parsed)).toEqual({
      unknown: ['descriptor.hostname.extra'],
      altered: [],
    });
  });
});

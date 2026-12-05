import { describe, expect, it } from 'vitest';
import {
  ADDRESS_PATTERN,
  InvalidDemoRequestError,
  parseVerifiedAddress,
} from '../src/demoRequest.js';

const DATABASE_RULE = new RegExp(ADDRESS_PATTERN.replaceAll('[:space:]', '\\s'));
const SAMPLES = [
  'a@b.c',
  'a@.b.c',
  'a@b.',
  'a@.c',
  'a@..c',
  'a@b..c',
  'a@b',
  '@b.c',
  'a b@c.d',
  'a@b c.d',
  'a@@b.c',
  'a@b.c.d',
  'a@b\tc.d',
];

/**
 * The verified address is folded to lower case before it is checked and before
 * it is looked up. A mixed-case spelling of an address is that address, so it is
 * stored and read under the same key and is not refused as malformed.
 */
describe('parseVerifiedAddress accepts exactly what the table accepts', () => {
  it.each(SAMPLES)('agrees with the table rule on %j', (sample) => {
    const accepted = DATABASE_RULE.test(sample.toLowerCase());
    if (accepted) {
      expect(() => parseVerifiedAddress(sample)).not.toThrow();
    } else {
      expect(() => parseVerifiedAddress(sample)).toThrow(InvalidDemoRequestError);
    }
  });

  it('refuses a long domain without a dot promptly', () => {
    const started = Date.now();
    expect(() => parseVerifiedAddress(`a@${'b'.repeat(200)}`)).toThrow(InvalidDemoRequestError);
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe('parseVerifiedAddress folds case before it checks and looks up', () => {
  it('accepts a mixed-case address and returns it in lower case', () => {
    expect(parseVerifiedAddress('Ada.Lovelace@Example.Test')).toBe('ada.lovelace@example.test');
  });

  it('gives the same key for two spellings of one address', () => {
    expect(parseVerifiedAddress('Ada@example.test')).toBe(parseVerifiedAddress('ADA@EXAMPLE.TEST'));
  });

  it('still refuses a malformed address, naming the verifiedAddress field', () => {
    expect(() => parseVerifiedAddress('Not An Address')).toThrow(InvalidDemoRequestError);
    try {
      parseVerifiedAddress('Not An Address');
    } catch (error) {
      expect((error as InvalidDemoRequestError).field).toBe('verifiedAddress');
    }
  });
});

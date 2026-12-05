import { describe, expect, it } from 'vitest';
import { InvalidDemoRequestError, parseVerifiedAddress } from '../src/demoRequest.js';

/**
 * The verified address is folded to lower case before it is checked and before
 * it is looked up. A mixed-case spelling of an address is that address, so it is
 * stored and read under the same key and is not refused as malformed.
 */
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

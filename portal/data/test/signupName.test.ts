import { describe, expect, it } from 'vitest';
import { InvalidTenantNameError, normaliseTenantName } from '../src/tenantName.js';
import { parseSignupName } from '../src/signup.js';

// The name a visitor types at sign-up is stored in the form the tenant register uses.
// parseSignupName is the sign-up's own entry point to that rule; every value is a made-up placeholder.

describe('parseSignupName', () => {
  it('stores the chosen name in its normalised form', () => {
    expect(parseSignupName('Placeholder-One')).toBe('placeholder-one');
    expect(parseSignupName('  placeholder-one  ')).toBe('placeholder-one');
  });

  it('gives the same result as normaliseTenantName for the same input', () => {
    for (const value of ['placeholder-one', 'PLACEHOLDER-ONE', '  placeholder-one  ']) {
      expect(parseSignupName(value)).toBe(normaliseTenantName(value));
    }
  });

  it('refuses a value that is not a string', () => {
    expect(() => parseSignupName(42)).toThrow(InvalidTenantNameError);
    expect(() => parseSignupName(null)).toThrow(InvalidTenantNameError);
  });

  it('refuses a look-alike letter and a malformed name', () => {
    expect(() => parseSignupName('pla\u212Aeholder')).toThrow(InvalidTenantNameError);
    expect(() => parseSignupName('a')).toThrow(InvalidTenantNameError);
    expect(() => parseSignupName('a--b')).toThrow(InvalidTenantNameError);
  });
});

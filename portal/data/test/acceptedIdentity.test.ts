import { describe, expect, it } from 'vitest';
import {
  ACCEPTED_IDENTITY_MAX_CHARS,
  normaliseAcceptedClaim,
} from '../src/acceptedIdentity.js';

describe('the name and address held with an acceptance', () => {
  it('keeps a plain value, trimmed', () => {
    expect(normaliseAcceptedClaim('  Ada Lovelace  ')).toBe('Ada Lovelace');
    expect(normaliseAcceptedClaim('ada@example.test')).toBe('ada@example.test');
  });

  it('holds null for an absent, blank or non-text claim', () => {
    expect(normaliseAcceptedClaim(undefined)).toBeNull();
    expect(normaliseAcceptedClaim(null)).toBeNull();
    expect(normaliseAcceptedClaim(42)).toBeNull();
    expect(normaliseAcceptedClaim('   ')).toBeNull();
  });

  it('holds null for a control character anywhere in the value', () => {
    expect(normaliseAcceptedClaim('Ada\nLovelace')).toBeNull();
    expect(normaliseAcceptedClaim('Ada\u0000')).toBeNull();
    expect(normaliseAcceptedClaim('Ada\u009fx')).toBeNull();
  });

  it('holds the longest value the limit allows and null beyond it, counting characters', () => {
    const longest = 'a'.repeat(ACCEPTED_IDENTITY_MAX_CHARS);
    expect(normaliseAcceptedClaim(longest)).toBe(longest);
    expect(normaliseAcceptedClaim(`${longest}a`)).toBeNull();
    // Two code points that are one character each under the limit, as the table counts them.
    const astral = '\u{1F600}'.repeat(ACCEPTED_IDENTITY_MAX_CHARS);
    expect(normaliseAcceptedClaim(astral)).toBe(astral);
  });
});

import { describe, expect, it } from 'vitest';
import { normalizeDomain } from '../../src/headerFromScope.js';

describe('normalizeDomain', () => {
  it('drops trailing dots and lowercases, so a fully qualified spelling matches the plain domain', () => {
    expect(normalizeDomain('Tenant-A.Example..')).toBe('tenant-a.example');
  });
});

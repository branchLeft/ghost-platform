import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { requireDrainToken, type DrainTokenCheck } from '../../src/drainAuth.js';

const RAW = 'raw-token-value-for-tests';
const DIGEST = createHash('sha256').update(RAW).digest('hex');

/** Runs the middleware once and reports whether it let the request through. */
function admitted(expected: DrainTokenCheck, authorization: string | undefined): boolean {
  let passed = false;
  const req = { headers: authorization === undefined ? {} : { authorization } } as never;
  const res = {
    status: () => res,
    json: () => res,
  } as never;
  requireDrainToken(expected)(req, res, () => {
    passed = true;
  });
  return passed;
}

describe('requireDrainToken with the raw token', () => {
  it('admits the raw token as a bearer token', () => {
    expect(admitted(RAW, `Bearer ${RAW}`)).toBe(true);
  });

  it('refuses another token, a missing header, and the digest itself', () => {
    expect(admitted(RAW, 'Bearer wrong')).toBe(false);
    expect(admitted(RAW, undefined)).toBe(false);
    expect(admitted(RAW, `Bearer ${DIGEST}`)).toBe(false);
  });
});

describe('requireDrainToken with the token as a SHA-256 digest', () => {
  it('admits the raw token, whose digest the host holds', () => {
    expect(admitted({ sha256: DIGEST }, `Bearer ${RAW}`)).toBe(true);
  });

  it('refuses the digest presented as the token, so a hash is never compared as text', () => {
    expect(admitted({ sha256: DIGEST }, `Bearer ${DIGEST}`)).toBe(false);
  });

  it('refuses a different token, and a missing header', () => {
    expect(admitted({ sha256: DIGEST }, 'Bearer wrong')).toBe(false);
    expect(admitted({ sha256: DIGEST }, undefined)).toBe(false);
  });
});

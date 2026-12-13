import * as crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mightBeCredential } from '../../src/service/service.js';

vi.mock('node:crypto', async (original) => {
  const real = await original<typeof import('node:crypto')>();
  return { ...real, timingSafeEqual: vi.fn(real.timingSafeEqual) };
});

const OWNER = 'TEST-OWNER-CREDENTIAL-0123456789';
const HEX = 'ab'.repeat(32);
const request = (headers: Record<string, string>): IncomingMessage =>
  ({ headers }) as unknown as IncomingMessage;
const compared = (): number => vi.mocked(crypto.timingSafeEqual).mock.calls.length;

beforeEach(() => {
  vi.mocked(crypto.timingSafeEqual).mockClear();
});

/**
 * The owner's credential is never compared with `===`: the early check compares every credential
 * header it was given with the same constant-time comparison the rest of the service uses, and
 * does so first, whatever the value looks like and whatever the other header held.
 */
describe('the early credential check compares in constant time', () => {
  it.each([
    ['the owner credential', OWNER, true],
    ['a value shaped like a tenant credential', HEX, true],
    ['junk', 'junk', false],
  ])('compares %s in the owner header', (_name, value, possible) => {
    expect(mightBeCredential(request({ 'x-owner-credential': value }), OWNER)).toBe(possible);
    expect(compared()).toBe(1);
  });

  it('compares a value shaped like a tenant credential before it looks at its shape', () => {
    expect(mightBeCredential(request({ 'x-tenant-credential': HEX }), OWNER)).toBe(true);
    expect(compared()).toBe(1);
  });

  it('compares both headers even when the first already decides the answer', () => {
    const both = { 'x-owner-credential': OWNER, 'x-tenant-credential': HEX };
    expect(mightBeCredential(request(both), OWNER)).toBe(true);
    expect(compared()).toBe(2);
  });

  it('compares nothing, and says no, when no header is given', () => {
    expect(mightBeCredential(request({}), OWNER)).toBe(false);
    expect(compared()).toBe(0);
  });
});

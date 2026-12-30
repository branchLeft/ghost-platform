import { describe, expect, it } from 'vitest';
import { assertPictureGate, pictureCheckFromEnv } from './pictureGate';

const ungated = { slug: 'acme', gate: { kind: 'none' } };
const gated = { slug: 'acme', gate: { kind: 'passphrase' } };
const blog = { slug: 'blog', gate: { kind: 'none' } };

describe('the picture switch passphrase rule, enforced in infra/tenant', () => {
  it('refuses an ungated site other than the owner blog while the check is off', () => {
    expect(() => assertPictureGate(ungated, false, undefined)).toThrow(/passphrase gate/);
  });

  it('allows the owner blog ungated while the check is off and no one else uploads', () => {
    expect(() => assertPictureGate(blog, false, undefined)).not.toThrow();
    expect(() => assertPictureGate(blog, false, false)).not.toThrow();
  });

  it('refuses the owner blog ungated once anyone else can upload to it', () => {
    expect(() => assertPictureGate(blog, false, true)).toThrow(/passphrase gate/);
  });

  it('allows an ungated site once the check is on', () => {
    expect(() => assertPictureGate(ungated, true, undefined)).not.toThrow();
  });

  it('allows a passphrase-gated site while the check is off', () => {
    expect(() => assertPictureGate(gated, false, undefined)).not.toThrow();
  });

  it('reads the switch unset or false as off, true as on, anything else as a refusal', () => {
    expect(pictureCheckFromEnv(undefined)).toBe(false);
    expect(pictureCheckFromEnv('false')).toBe(false);
    expect(pictureCheckFromEnv('true')).toBe(true);
    expect(() => pictureCheckFromEnv('yes')).toThrow(/must be true or false/);
  });
});

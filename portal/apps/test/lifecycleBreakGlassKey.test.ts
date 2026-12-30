import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  BreakGlassKeyError,
  parseBreakGlassPublicKey,
  readBreakGlassPublicKey,
} from '../src/lifecycle/breakGlassKey.js';

const ed25519Spki = (): string =>
  generateKeyPairSync('ed25519')
    .publicKey.export({ format: 'der', type: 'spki' })
    .toString('base64');

const rsaSpki = (): string =>
  generateKeyPairSync('rsa', { modulusLength: 2048 })
    .publicKey.export({ format: 'der', type: 'spki' })
    .toString('base64');

function refusalOf(action: () => unknown): BreakGlassKeyError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(BreakGlassKeyError);
    return error as BreakGlassKeyError;
  }
  throw new Error('expected the key to be refused');
}

describe('the break-glass public key file', () => {
  it('is read as the Ed25519 SPKI base64 the adapter takes, white space around it ignored', () => {
    const key = ed25519Spki();
    expect(parseBreakGlassPublicKey(`  ${key}\n`)).toBe(key);
    expect(readBreakGlassPublicKey('/run/key', () => `${key}\n`)).toBe(key);
  });

  it('refuses a file that cannot be read, naming only the setting, never the path', () => {
    const error = refusalOf(() =>
      readBreakGlassPublicKey('/secret/place/key', () => {
        throw new Error('ENOENT: /secret/place/key');
      })
    );
    expect(error.message).toContain('LIFECYCLE_BREAK_GLASS_PUBLIC_KEY_FILE');
    expect(error.message).not.toContain('/secret/place');
  });

  it('refuses text that is not base64, with no text of it in the message', () => {
    const error = refusalOf(() => parseBreakGlassPublicKey('-----BEGIN PUBLIC KEY-----'));
    expect(error.message).not.toContain('BEGIN');
  });

  it('refuses a key that is not Ed25519', () => {
    refusalOf(() => parseBreakGlassPublicKey(rsaSpki()));
  });

  it('refuses base64 that is not a public key at all', () => {
    refusalOf(() => parseBreakGlassPublicKey(Buffer.from('not a key').toString('base64')));
  });
});

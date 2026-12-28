import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';

const base = { SHIM_ALLOW_EPHEMERAL_DB: 'true' };
const RAW = 'raw-token-value-for-tests';
const DIGEST = createHash('sha256').update(RAW).digest('hex');

describe('drain token configuration', () => {
  it('takes the raw SHIM_DRAIN_TOKEN, unchanged', () => {
    expect(loadConfig({ ...base, SHIM_DRAIN_TOKEN: RAW }).drainToken).toBe(RAW);
  });

  it('takes a well-formed SHIM_DRAIN_TOKEN_SHA256 as a digest, not as a token', () => {
    expect(loadConfig({ ...base, SHIM_DRAIN_TOKEN_SHA256: DIGEST }).drainToken).toEqual({
      sha256: DIGEST,
    });
  });

  it('refuses both variables set, naming both and printing no value', () => {
    const env = { ...base, SHIM_DRAIN_TOKEN: RAW, SHIM_DRAIN_TOKEN_SHA256: DIGEST };
    let message = '';
    try {
      loadConfig(env);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/SHIM_DRAIN_TOKEN/);
    expect(message).toMatch(/SHIM_DRAIN_TOKEN_SHA256/);
    expect(message).not.toContain(RAW);
    expect(message).not.toContain(DIGEST);
  });

  it('refuses neither variable set, naming both', () => {
    expect(() => loadConfig({ ...base })).toThrow(/SHIM_DRAIN_TOKEN_SHA256/);
    expect(() => loadConfig({ ...base })).toThrow(/SHIM_DRAIN_TOKEN\b/);
  });

  it('treats an empty SHIM_DRAIN_TOKEN as unset, so the hash alone is accepted', () => {
    expect(
      loadConfig({ ...base, SHIM_DRAIN_TOKEN: '', SHIM_DRAIN_TOKEN_SHA256: DIGEST }).drainToken
    ).toEqual({
      sha256: DIGEST,
    });
  });

  it.each([
    ['too short', DIGEST.slice(0, 63)],
    ['too long', `${DIGEST}0`],
    ['uppercase hex', DIGEST.toUpperCase()],
    ['not hex', `${'z'.repeat(64)}`],
    ['the raw token in the hash variable', RAW],
  ])(
    'refuses a SHIM_DRAIN_TOKEN_SHA256 that is %s, naming the variable and printing no value',
    (_label, value) => {
      let message = '';
      try {
        loadConfig({ ...base, SHIM_DRAIN_TOKEN_SHA256: value });
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toMatch(/SHIM_DRAIN_TOKEN_SHA256/);
      expect(message).not.toContain(value);
    }
  );
});

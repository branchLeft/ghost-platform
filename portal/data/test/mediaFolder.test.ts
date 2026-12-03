import { describe, expect, it } from 'vitest';
import {
  MEDIA_FOLDER_ATTEMPTS,
  MEDIA_FOLDER_BYTES,
  MediaFolderUnavailableError,
  mintMediaFolder,
} from '../src/mediaFolder.js';

// The gateway's own folder rule, as render-core's GATEWAY_FOLDER_PATTERN states it.
const GATEWAY_FOLDER = /^[A-Za-z0-9_-]{16,128}$/;
const anything = (): boolean => true;

describe('mintMediaFolder', () => {
  it('is 128 bits of the random source, base64url', () => {
    expect(MEDIA_FOLDER_BYTES * 8).toBeGreaterThanOrEqual(128);
    const bytes = Uint8Array.from({ length: 16 }, (_unused, i) => 250 - i * 3);
    expect(mintMediaFolder(anything, () => bytes)).toBe(Buffer.from(bytes).toString('base64url'));
  });

  it('is what the gateway accepts, and a different value each call', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i += 1) {
      const folder = mintMediaFolder(anything);
      expect(folder).toMatch(GATEWAY_FOLDER);
      seen.add(folder);
    }
    expect(seen.size).toBe(500);
  });

  it('draws again on a refusal and gives up after a fixed number of refusals', () => {
    let draws = 0;
    const source = (size: number): Uint8Array => new Uint8Array(size).fill(++draws);
    expect(mintMediaFolder((f) => f !== Buffer.alloc(16, 1).toString('base64url'), source)).toBe(
      Buffer.alloc(16, 2).toString('base64url')
    );
    draws = 0;
    expect(() => mintMediaFolder(() => false, source)).toThrow(MediaFolderUnavailableError);
    expect(draws).toBe(MEDIA_FOLDER_ATTEMPTS);
  });

  it('refuses a source that gives fewer bytes than 128 bits', () => {
    expect(() => mintMediaFolder(anything, () => new Uint8Array(8))).toThrow(RangeError);
  });
});

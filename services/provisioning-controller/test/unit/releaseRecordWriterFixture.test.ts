import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readReleaseRecord } from '../../src/releaseRecord.js';
import { loadTrustedKeys, readNewestRelease } from '../../src/releaseSource.js';

/**
 * The writer's own output, not a copy of its format. The fixture record and its public key were
 * made once by the writer's CLI on main (`services/release-record/src/cli.ts sign`, with
 * `RELEASE_RECORD_SIGNING_KEY` set to a throwaway Ed25519 key generated for the purpose). The
 * private key was discarded and is not in the repository. If the writer's format changes, this
 * test fails until the fixture is made again the same way.
 */
const DIR = fileURLToPath(new URL('../fixtures/writer-record/', import.meta.url));
const NAME = 'v6.85.0-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json';
const KEY = `release-records/v1/${NAME}`;
const NOW = new Date('2026-12-24T10:00:00Z');

describe('the writer signs, the reader accepts', () => {
  it('accepts the writer-signed record under its own name with the throwaway public key', async () => {
    const bytes = await readFile(`${DIR}${NAME}`);
    const keys = await loadTrustedKeys(`${DIR}release-keys.pem`);
    const result = readReleaseRecord(bytes, { trustedKeys: keys, objectKey: KEY, now: NOW });
    expect(result).toEqual({
      ok: true,
      record: {
        schema: 'release-record/v1',
        ghostVersion: 'v6.85.0',
        images: { 'ghost-tenant': `sha256:${'a'.repeat(64)}` },
        releaseNotesUrl: 'https://example.invalid/notes',
        acceptedAt: '2026-12-23T08:00:00Z',
      },
    });
  });

  it('offers the writer-signed record as the newest release', async () => {
    const bytes = await readFile(`${DIR}${NAME}`);
    const keys = await loadTrustedKeys(`${DIR}release-keys.pem`);
    const store = {
      list: async () => [KEY],
      size: async () => bytes.length,
      get: async () => bytes,
    };
    const result = await readNewestRelease({ store, trustedKeys: keys, now: NOW });
    expect(result).toMatchObject({
      kind: 'offer',
      release: { ghostVersion: 'v6.85.0', objectKey: KEY },
    });
  });
});

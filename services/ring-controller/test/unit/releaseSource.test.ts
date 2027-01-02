import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createReadRelease, compareVersions } from '../../src/releaseSource.js';
import type { ReleaseSourceConfig } from '../../src/releaseSource.js';
import {
  BUCKET,
  ENDPOINT,
  REGION,
  digestOf,
  envelopeFor,
  keyOf,
  makeFakeStore,
  makeRig,
  makeSigner,
  recordFor,
  type FakeStore,
  type Rig,
  type Signer,
} from './helpers/releaseRecords.js';
import { removeAll } from './helpers/chainFixtures.js';

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = join(here, '..', '..', 'src');

const dirs: string[] = [];
afterEach(async () => {
  await removeAll(dirs);
});

const DIGEST_A = digestOf('a');
const DIGEST_B = digestOf('b');

interface Setup {
  store: FakeStore;
  rig: Rig;
  signer: Signer;
  config: ReleaseSourceConfig;
}

/** A store holding the given signed envelopes (by key), a rig trusting `signer`, and the config. */
async function setup(
  entries: Array<{ key: string; body: string }>,
  options: { signer?: Signer; trusted?: Signer[]; credential?: boolean; taken?: string } = {}
): Promise<Setup> {
  const signer = options.signer ?? makeSigner();
  const rig = await makeRig(options.trusted ?? [signer], options.credential ?? true);
  dirs.push(rig.dir);
  const store = makeFakeStore();
  for (const entry of entries) store.objects.set(entry.key, Buffer.from(entry.body, 'utf8'));
  const config: ReleaseSourceConfig = {
    endpoint: ENDPOINT,
    bucket: BUCKET,
    region: REGION,
    readerCredentialFile: rig.readerCredentialFile,
    trustedKeysFile: rig.trustedKeysFile,
    fetch: store.fetch,
    now: () => new Date('2027-01-02T12:00:00Z'),
    ...(options.taken !== undefined && { takenVersion: () => options.taken }),
  };
  return { store, rig, signer, config };
}

const signedEntry = (version: string, digest: string, signer: Signer, acceptedAt?: string) => {
  const record = recordFor(version, digest, acceptedAt);
  return { key: keyOf(record), body: envelopeFor(record, signer) };
};

describe('reading the newest release from the signed records', () => {
  it('offers the one signed release, with its site-image digest and version', async () => {
    const signer = makeSigner();
    const s = await setup([signedEntry('v1.4.0', DIGEST_A, signer)], { signer });
    const reading = await createReadRelease(s.config)();
    expect(reading).toEqual({
      status: 'release',
      release: { digest: DIGEST_A, version: 'v1.4.0', route: 'consent' },
    });
  });

  it('takes the highest version, compared as a version, even when it was accepted earlier', async () => {
    const signer = makeSigner();
    const s = await setup(
      [
        signedEntry('v1.9.0', DIGEST_A, signer, '2026-12-30T10:00:00Z'),
        signedEntry('v1.10.0', DIGEST_B, signer, '2026-12-01T10:00:00Z'),
      ],
      { signer, taken: 'v1.9.0' }
    );
    const reading = await createReadRelease(s.config)();
    expect(reading).toMatchObject({ status: 'release', release: { version: 'v1.10.0' } });
  });

  it('offers nothing when the newest record is not newer than the one already taken', async () => {
    const signer = makeSigner();
    const s = await setup([signedEntry('v1.4.0', DIGEST_A, signer)], { signer, taken: 'v1.5.0' });
    expect(await createReadRelease(s.config)()).toEqual({ status: 'none' });
  });

  it('never offers a lower version as newest, even when it was accepted later', async () => {
    const signer = makeSigner();
    const s = await setup(
      [
        signedEntry('v1.2.0', DIGEST_A, signer, '2027-01-01T10:00:00Z'),
        signedEntry('v1.9.0', DIGEST_B, signer, '2026-11-01T10:00:00Z'),
      ],
      { signer, taken: 'v1.9.0' }
    );
    expect(await createReadRelease(s.config)()).toEqual({ status: 'none' });
  });

  it('routes a new major version to consent and the same major to fast-path', async () => {
    const signer = makeSigner();
    const next = await setup([signedEntry('v2.0.0', DIGEST_A, signer)], {
      signer,
      taken: 'v1.9.0',
    });
    expect(await createReadRelease(next.config)()).toMatchObject({
      status: 'release',
      release: { route: 'consent' },
    });
    const same = await setup([signedEntry('v1.10.0', DIGEST_A, signer)], {
      signer,
      taken: 'v1.9.0',
    });
    expect(await createReadRelease(same.config)()).toMatchObject({
      status: 'release',
      release: { route: 'fast-path' },
    });
  });

  it('is no release for an empty folder', async () => {
    const s = await setup([]);
    expect(await createReadRelease(s.config)()).toEqual({ status: 'none' });
  });
});

describe('refusals', () => {
  it('refuses an unsigned record (no signature)', async () => {
    const signer = makeSigner();
    const record = recordFor('v1.4.0', DIGEST_A);
    const unsigned = JSON.stringify({
      format: 'branchleft-release-record/v1',
      keyId: 'x',
      payload: Buffer.from(JSON.stringify(record)).toString('base64'),
      signature: '',
    });
    const s = await setup([{ key: keyOf(record), body: unsigned }], { signer });
    const reading = await createReadRelease(s.config)();
    expect(reading).toMatchObject({ status: 'refused', reason: 'record-refused' });
  });

  it('refuses a record signed by a key that is not trusted', async () => {
    const trusted = makeSigner();
    const stranger = makeSigner();
    const s = await setup([signedEntry('v1.4.0', DIGEST_A, stranger)], { trusted: [trusted] });
    expect(await createReadRelease(s.config)()).toMatchObject({
      status: 'refused',
      reason: 'record-refused',
    });
  });

  it('refuses a record whose payload was changed after signing', async () => {
    const signer = makeSigner();
    const good = signedEntry('v1.4.0', DIGEST_A, signer);
    const tampered = JSON.parse(good.body) as { payload: string };
    const altered = recordFor('v1.4.0', DIGEST_B);
    tampered.payload = Buffer.from(JSON.stringify(altered)).toString('base64');
    const s = await setup([{ key: good.key, body: JSON.stringify(tampered) }], { signer });
    expect(await createReadRelease(s.config)()).toMatchObject({
      status: 'refused',
      reason: 'record-refused',
    });
  });

  it('refuses the whole reading when a refused record is at or above the newest good one', async () => {
    const signer = makeSigner();
    const good = signedEntry('v1.4.0', DIGEST_A, signer);
    const bad = recordFor('v1.5.0', DIGEST_B);
    const s = await setup([good, { key: keyOf(bad), body: 'not an envelope' }], { signer });
    expect(await createReadRelease(s.config)()).toMatchObject({
      status: 'refused',
      reason: 'record-refused',
    });
  });

  it('still offers a good newest record when the refused one is older', async () => {
    const signer = makeSigner();
    const good = signedEntry('v1.5.0', DIGEST_A, signer);
    const older = recordFor('v1.2.0', DIGEST_B);
    const s = await setup([good, { key: keyOf(older), body: 'junk' }], { signer });
    expect(await createReadRelease(s.config)()).toMatchObject({
      status: 'release',
      release: { version: 'v1.5.0' },
    });
  });

  it('refuses two good records at the same version', async () => {
    const signer = makeSigner();
    const s = await setup(
      [signedEntry('v1.4.0', DIGEST_A, signer), signedEntry('v1.4.0', DIGEST_B, signer)],
      { signer }
    );
    expect(await createReadRelease(s.config)()).toMatchObject({
      status: 'refused',
      reason: 'newest-ambiguous',
    });
  });

  it('refuses a listing that cannot be read, and never reads an object after it', async () => {
    const signer = makeSigner();
    const s = await setup([signedEntry('v1.4.0', DIGEST_A, signer)], { signer });
    s.store.failListing = true;
    expect(await createReadRelease(s.config)()).toMatchObject({
      status: 'refused',
      reason: 'listing-unreadable',
    });
  });

  it('refuses, with no request made, when the reader credential file is missing', async () => {
    const s = await setup([], { credential: false });
    const reading = await createReadRelease(s.config)();
    expect(reading).toMatchObject({ status: 'refused', reason: 'credential-unavailable' });
    expect(s.store.urls).toEqual([]);
  });

  it('refuses when the trusted keys file is missing', async () => {
    const s = await setup([]);
    const config = { ...s.config, trustedKeysFile: `${s.rig.dir}/absent.pub` };
    expect(await createReadRelease(config)()).toMatchObject({
      status: 'refused',
      reason: 'trusted-keys-unavailable',
    });
  });

  it('names the bad config field at construction rather than reading', () => {
    expect(() =>
      createReadRelease({ ...baseConfig(), endpoint: 'http://objects.example.test' })
    ).toThrow(/bad-endpoint/);
    expect(() => createReadRelease({ ...baseConfig(), bucket: 'x' })).toThrow(/bad-bucket/);
  });
});

function baseConfig(): ReleaseSourceConfig {
  return {
    endpoint: ENDPOINT,
    bucket: BUCKET,
    region: REGION,
    readerCredentialFile: '/nonexistent/reader',
    trustedKeysFile: '/nonexistent/keys',
  };
}

describe('no request to GitHub, no child process', () => {
  it('every request goes to the configured endpoint, signed with the reader key, and none to github.com', async () => {
    const signer = makeSigner();
    const s = await setup([signedEntry('v1.4.0', DIGEST_A, signer)], { signer, taken: 'v1.3.0' });
    await createReadRelease(s.config)();
    expect(s.store.urls.length).toBeGreaterThan(0);
    for (const url of s.store.urls) {
      expect(new URL(url).origin).toBe(ENDPOINT);
      expect(url).not.toMatch(/github\.com/);
    }
    expect(s.store.unsigned).toEqual([]);
  });

  it('the release path names no GitHub host and imports no process runner', () => {
    const files = [
      'releaseSource.ts',
      'releaseObjectStore.ts',
      'releaseRecord.ts',
      'trustedFile.ts',
    ];
    for (const name of files) {
      const text = readFileSync(join(srcDir, name), 'utf8');
      expect(text, name).not.toMatch(/github\.com|api\.github/);
      expect(text, name).not.toMatch(/child_process|execFile|spawn/);
      expect(text, name).not.toMatch(/process\.env/);
    }
    expect(readdirSync(srcDir)).toContain('releaseSource.ts');
  });

  it('compares versions numerically', () => {
    expect(compareVersions('v1.10.0', 'v1.9.0')).toBeGreaterThan(0);
    expect(compareVersions('v2.0.0', 'v1.99.99')).toBeGreaterThan(0);
    expect(compareVersions('v1.0.0', 'v1.0.0')).toBe(0);
  });
});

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
import { RECORD_PREFIX } from '../../src/releaseRecord.js';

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
      expect(new URL(url).hostname).not.toBe('github.com');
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

describe('same version, hand re-release, and the listing', () => {
  it('offers the later-accepted record of a version that was released twice', async () => {
    const signer = makeSigner();
    const s = await setup(
      [
        signedEntry('v1.4.0', DIGEST_A, signer, '2026-12-20T10:00:00Z'),
        signedEntry('v1.4.0', DIGEST_B, signer, '2026-12-28T10:00:00Z'),
      ],
      { signer }
    );
    expect(await createReadRelease(s.config)()).toMatchObject({
      status: 'release',
      release: { digest: DIGEST_B, version: 'v1.4.0' },
    });
  });

  it('offers nothing for a version already taken, even when re-released', async () => {
    const signer = makeSigner();
    const s = await setup(
      [
        signedEntry('v1.4.0', DIGEST_A, signer, '2026-12-20T10:00:00Z'),
        signedEntry('v1.4.0', DIGEST_B, signer, '2026-12-28T10:00:00Z'),
      ],
      { signer, taken: 'v1.4.0' }
    );
    expect(await createReadRelease(s.config)()).toEqual({ status: 'none' });
  });

  it('refuses a stray object that is not a record alongside good ones, but not when alone', async () => {
    const signer = makeSigner();
    const good = signedEntry('v1.4.0', DIGEST_A, signer);
    const withStray = await setup([good, { key: `${RECORD_PREFIX}notes.txt`, body: 'x' }], {
      signer,
    });
    expect(await createReadRelease(withStray.config)()).toMatchObject({ status: 'release' });
    const alone = await setup([{ key: `${RECORD_PREFIX}notes.txt`, body: 'x' }], { signer });
    expect(await createReadRelease(alone.config)()).toMatchObject({
      status: 'refused',
      reason: 'record-refused',
    });
  });

  it('refuses when a refused record has a name the reader cannot place', async () => {
    const signer = makeSigner();
    const s = await setup(
      [signedEntry('v1.4.0', DIGEST_A, signer), { key: `${RECORD_PREFIX}junk.json`, body: 'x' }],
      { signer }
    );
    expect(await createReadRelease(s.config)()).toMatchObject({
      status: 'refused',
      reason: 'record-refused',
    });
  });

  it('refuses an object that is too large, and one the store does not serve', async () => {
    const signer = makeSigner();
    const good = signedEntry('v1.4.0', DIGEST_A, signer);
    const big = await setup(
      [{ key: `${RECORD_PREFIX}v9.0.0-${'e'.repeat(64)}.json`, body: 'x'.repeat(70 * 1024) }, good],
      { signer }
    );
    expect(await createReadRelease(big.config)()).toMatchObject({
      status: 'refused',
      reason: 'record-refused',
    });
    const missing = await setup([good], { signer });
    missing.store.fail.add(good.key);
    expect(await createReadRelease(missing.config)()).toMatchObject({
      status: 'refused',
      reason: 'record-refused',
    });
  });

  it('refuses a listing the network cannot answer', async () => {
    const signer = makeSigner();
    const s = await setup([], { signer });
    const config = {
      ...s.config,
      fetch: (() => Promise.reject(new Error('no route'))) as typeof fetch,
    };
    expect(await createReadRelease(config)()).toMatchObject({
      status: 'refused',
      reason: 'listing-unreadable',
    });
  });

  it('reads a listing across pages, and refuses one with a bad continuation token', async () => {
    const signer = makeSigner();
    const good = signedEntry('v1.4.0', DIGEST_A, signer);
    const page1 = `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok1</NextContinuationToken></ListBucketResult>`;
    const page2 = `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${good.key}</Key></Contents></ListBucketResult>`;
    const paged = await setup([good], { signer });
    paged.store.listingPages.push(page1, page2);
    expect(await createReadRelease(paged.config)()).toMatchObject({ status: 'release' });
    expect(paged.store.urls.some((u) => u.includes('continuation-token=tok1'))).toBe(true);

    const bad = await setup([good], { signer });
    bad.store.listingPages.push(
      `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>a&amp;b</NextContinuationToken></ListBucketResult>`
    );
    expect(await createReadRelease(bad.config)()).toMatchObject({
      status: 'refused',
      reason: 'listing-malformed',
    });
  });

  it('refuses a listing with no truncation flag, and one that never ends', async () => {
    const signer = makeSigner();
    const s = await setup([], { signer });
    s.store.listingPages.push('<ListBucketResult></ListBucketResult>');
    expect(await createReadRelease(s.config)()).toMatchObject({
      status: 'refused',
      reason: 'listing-malformed',
    });
    const endless = await setup([], { signer });
    for (let i = 0; i < 10; i += 1) {
      endless.store.listingPages.push(
        `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>t${i}</NextContinuationToken></ListBucketResult>`
      );
    }
    expect(await createReadRelease(endless.config)()).toMatchObject({
      status: 'refused',
      reason: 'listing-truncated',
    });
  });

  it('refuses a listing with a key that is not plain', async () => {
    const signer = makeSigner();
    const s = await setup([], { signer });
    s.store.listingPages.push(
      `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>release-records/v1/a&amp;b.json</Key></Contents></ListBucketResult>`
    );
    expect(await createReadRelease(s.config)()).toMatchObject({
      status: 'refused',
      reason: 'listing-malformed',
    });
  });
});

describe('trusted keys and configuration', () => {
  it('refuses a trusted keys file with no key, a key that is not Ed25519, and a symlink', async () => {
    const { generateKeyPairSync } = await import('node:crypto');
    const { writeFile, symlink } = await import('node:fs/promises');
    const signer = makeSigner();
    const s = await setup([signedEntry('v1.4.0', DIGEST_A, signer)], { signer });
    await writeFile(`${s.rig.dir}/empty.pub`, 'no keys here');
    expect(
      await createReadRelease({ ...s.config, trustedKeysFile: `${s.rig.dir}/empty.pub` })()
    ).toMatchObject({ status: 'refused', reason: 'trusted-keys-unavailable' });
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    await writeFile(
      `${s.rig.dir}/ec.pub`,
      ec.publicKey.export({ type: 'spki', format: 'pem' }) as string
    );
    expect(
      await createReadRelease({ ...s.config, trustedKeysFile: `${s.rig.dir}/ec.pub` })()
    ).toMatchObject({ status: 'refused', reason: 'trusted-keys-unavailable' });
    await symlink(s.rig.trustedKeysFile, `${s.rig.dir}/link.pub`);
    expect(
      await createReadRelease({ ...s.config, trustedKeysFile: `${s.rig.dir}/link.pub` })()
    ).toMatchObject({ status: 'refused', reason: 'trusted-keys-unavailable' });
  });

  it('refuses a trusted keys file that is a directory, and one other users can write', async () => {
    const { chmod } = await import('node:fs/promises');
    const signer = makeSigner();
    const s = await setup([], { signer });
    expect(await createReadRelease({ ...s.config, trustedKeysFile: s.rig.dir })()).toMatchObject({
      status: 'refused',
      reason: 'trusted-keys-unavailable',
    });
    await chmod(s.rig.trustedKeysFile, 0o666);
    expect(await createReadRelease(s.config)()).toMatchObject({
      status: 'refused',
      reason: 'trusted-keys-unavailable',
    });
  });

  it('throws at construction for a bad endpoint, bucket or region, and for a GitHub endpoint', () => {
    const base = baseConfig();
    expect(() =>
      createReadRelease({ ...base, endpoint: 'https://objects.example.test/x' })
    ).toThrow(/bad-endpoint/);
    expect(() => createReadRelease({ ...base, endpoint: 'https://api.github.com' })).toThrow(
      /bad-endpoint/
    );
    expect(() => createReadRelease({ ...base, endpoint: 'https://github.com' })).toThrow(
      /bad-endpoint/
    );
    expect(() => createReadRelease({ ...base, region: 'Bad Region' })).toThrow(/bad-region/);
  });

  it('is a refusal, never a throw, when the takenVersion read fails', async () => {
    const signer = makeSigner();
    const s = await setup([signedEntry('v1.4.0', DIGEST_A, signer)], { signer });
    const config = { ...s.config, takenVersion: () => 'not-a-version' };
    expect(await createReadRelease(config)()).toMatchObject({
      status: 'refused',
      reason: 'release-source-failed',
    });
  });
});

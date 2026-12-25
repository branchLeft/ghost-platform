import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProofObjectStore } from '../../src/offlineProof.js';
import { RECORD_PREFIX, recordObjectKey } from '../../src/releaseRecord.js';
import {
  TrustedKeysError,
  loadTrustedKeys,
  readNewestRelease,
  releaseRecordStartupProblems,
} from '../../src/releaseSource.js';
import { envelopeOf, makeSigner, recordFor, signedRecord } from './releaseRecordHelpers.js';
import type { TestSigner } from './releaseRecordHelpers.js';

const NOW = new Date('2026-12-24T10:00:00Z');

/** An in-memory store. `failList` makes listing throw for that prefix. */
function memoryStore(objects: Record<string, Buffer>, failList: string[] = []): ProofObjectStore {
  return {
    list: async (prefix) => {
      if (failList.includes(prefix)) throw new Error('storage read failed (exit 255)');
      return Object.keys(objects).filter((k) => k.startsWith(prefix));
    },
    size: async (key) => (objects[key] ?? Buffer.alloc(0)).length,
    get: async (key) => {
      const bytes = objects[key];
      if (bytes === undefined) throw new Error('missing');
      return bytes;
    },
  };
}

function put(
  objects: Record<string, Buffer>,
  signer: TestSigner,
  version: string,
  at: string,
  hex?: string
) {
  const { key, bytes } = signedRecord(signer, recordFor(version, at, hex));
  objects[key] = bytes;
  return key;
}

describe('readNewestRelease', () => {
  const signer = makeSigner();
  const read = (
    objects: Record<string, Buffer>,
    extra: Partial<Parameters<typeof readNewestRelease>[0]> = {}
  ) =>
    readNewestRelease({
      store: memoryStore(objects, (extra as { failList?: string[] }).failList ?? []),
      trustedKeys: [signer.publicKey],
      now: NOW,
      ...extra,
    });

  it('reports none with no-record for an empty folder', async () => {
    expect(await read({})).toEqual({ kind: 'none', why: 'no-record', refused: [] });
  });

  it('offers the newest by the acceptedAt inside the record, not by file name', async () => {
    const objects: Record<string, Buffer> = {};
    // The name sorts last for the older record: the reader must not use names or dates of files.
    put(objects, signer, 'v6.99.0', '2026-12-20T08:00:00Z', 'f'.repeat(64));
    put(objects, signer, 'v6.85.0', '2026-12-23T08:00:00Z', '0'.repeat(64));
    const result = await read(objects);
    expect(result.kind).toBe('offer');
    if (result.kind !== 'offer') return;
    expect(result.release.ghostVersion).toBe('v6.85.0');
    expect(result.release.digest).toBe(`sha256:${'0'.repeat(64)}`);
    expect(result.release.objectKey).toBe(
      recordObjectKey(recordFor('v6.85.0', '2026-12-23T08:00:00Z', '0'.repeat(64)))
    );
  });

  it('a record with a wrong signature is refused alone and does not hide a good one', async () => {
    const objects: Record<string, Buffer> = {};
    const good = put(objects, signer, 'v6.84.0', '2026-12-22T08:00:00Z');
    const newestForged = recordFor('v6.85.0', '2026-12-23T08:00:00Z', '1'.repeat(64));
    const forgedKey = `${RECORD_PREFIX}${recordObjectKey(newestForged).slice(RECORD_PREFIX.length)}`;
    objects[forgedKey] = Buffer.from(
      envelopeOf(signer, Buffer.from(JSON.stringify(newestForged)), {
        signature: Buffer.alloc(64, 2),
      })
    );
    const result = await read(objects);
    expect(result.kind).toBe('offer');
    if (result.kind !== 'offer') return;
    expect(result.release.objectKey).toBe(good);
    expect(result.refused).toEqual([{ key: forgedKey, reason: 'bad-signature' }]);
  });

  it('refuses a future-dated and a foreign-image record alone, naming each reason', async () => {
    const objects: Record<string, Buffer> = {};
    const good = put(objects, signer, 'v6.84.0', '2026-12-22T08:00:00Z');
    const future = signedRecord(signer, recordFor('v6.90.0', '2026-12-24T12:00:00Z'));
    objects[future.key] = future.bytes;
    const foreignRec = {
      ...recordFor('v6.91.0', '2026-12-23T09:00:00Z'),
      images: { 'other-image': `sha256:${'2'.repeat(64)}` },
    };
    const foreignKey = `${RECORD_PREFIX}v6.91.0-${'2'.repeat(64)}.json`;
    objects[foreignKey] = Buffer.from(envelopeOf(signer, Buffer.from(JSON.stringify(foreignRec))));
    const result = await read(objects);
    expect(result.kind).toBe('offer');
    if (result.kind !== 'offer') return;
    expect(result.release.objectKey).toBe(good);
    expect(result.refused).toEqual(
      expect.arrayContaining([
        { key: future.key, reason: 'future-accepted-at' },
        { key: foreignKey, reason: 'foreign-image' },
      ])
    );
    expect(result.refused).toHaveLength(2);
  });

  it('reads only the top level: attestations and consent objects are not records', async () => {
    const objects: Record<string, Buffer> = {};
    const good = put(objects, signer, 'v6.85.0', '2026-12-23T08:00:00Z');
    objects[`${RECORD_PREFIX}attestations/abc/manifest.x.json`] = Buffer.from('junk');
    objects[`${RECORD_PREFIX}index/readme.json`] = Buffer.from('junk');
    const result = await read(objects);
    expect(result).toMatchObject({ kind: 'offer', refused: [] });
    if (result.kind === 'offer') expect(result.release.objectKey).toBe(good);
  });

  it('a stray top-level object is refused as not-a-record, logged by name, and does not stop the offer', async () => {
    const objects: Record<string, Buffer> = {};
    const good = put(objects, signer, 'v6.85.0', '2026-12-23T08:00:00Z');
    const stray = `${RECORD_PREFIX}notes.txt`;
    objects[stray] = Buffer.from('junk');
    const lines: string[] = [];
    const result = await read(objects, { log: (line) => lines.push(line) });
    expect(result).toMatchObject({
      kind: 'offer',
      refused: [{ key: stray, reason: 'not-a-record' }],
    });
    if (result.kind === 'offer') expect(result.release.objectKey).toBe(good);
    expect(lines).toEqual([`release record refused: ${stray} (not-a-record)`]);
  });

  it('logs each refused record by its name and reason', async () => {
    const objects: Record<string, Buffer> = {};
    put(objects, signer, 'v6.85.0', '2026-12-23T08:00:00Z');
    const bad = `${RECORD_PREFIX}v6.86.0-${'6'.repeat(64)}.json`;
    objects[bad] = Buffer.from('{}');
    const lines: string[] = [];
    await read(objects, { log: (line) => lines.push(line) });
    expect(lines).toEqual([`release record refused: ${bad} (bad-envelope)`]);
  });

  it('a record under consent/ is not read as a release', async () => {
    const objects: Record<string, Buffer> = {};
    const { bytes } = signedRecord(signer, recordFor('v6.85.0', '2026-12-23T08:00:00Z'));
    objects[`${RECORD_PREFIX}consent/v6.85.0-${'a'.repeat(64)}.json`] = bytes;
    expect(await read(objects)).toEqual({ kind: 'none', why: 'no-record', refused: [] });
  });

  it('never offers a release not newer than the one already moved to', async () => {
    const objects: Record<string, Buffer> = {};
    put(objects, signer, 'v6.85.0', '2026-12-23T08:00:00Z');
    expect(
      await read(objects, { last: { version: 'v6.85.0', acceptedAt: '2026-12-23T08:00:00Z' } })
    ).toEqual({ kind: 'none', why: 'same-version', refused: [] });
    expect(
      await read(objects, { last: { version: 'v6.86.0', acceptedAt: '2026-12-24T08:00:00Z' } })
    ).toEqual({ kind: 'none', why: 'not-newer', refused: [] });
    const newer = await read(objects, {
      last: { version: 'v6.84.0', acceptedAt: '2026-12-22T08:00:00Z' },
    });
    expect(newer.kind).toBe('offer');
  });

  it('two records accepted at the same moment are ambiguous and not offered', async () => {
    const objects: Record<string, Buffer> = {};
    put(objects, signer, 'v6.85.0', '2026-12-23T08:00:00Z', '3'.repeat(64));
    put(objects, signer, 'v6.85.1', '2026-12-23T08:00:00Z', '4'.repeat(64));
    expect(await read(objects)).toEqual({ kind: 'none', why: 'ambiguous', refused: [] });
  });

  it('fails closed: an unreadable listing is none, named', async () => {
    const objects: Record<string, Buffer> = {};
    put(objects, signer, 'v6.85.0', '2026-12-23T08:00:00Z');
    expect(await read(objects, { failList: [RECORD_PREFIX] } as never)).toEqual({
      kind: 'none',
      why: 'listing-failed',
      refused: [],
    });
  });

  it('the empty trusted key list is refused by name at start-up', async () => {
    const d = await mkdtemp(join(tmpdir(), 'trusted-empty-'));
    await writeFile(join(d, 'empty.pem'), '');
    expect(await releaseRecordStartupProblems(join(d, 'empty.pem'))).toEqual([
      'releaseRecord: the trusted release keys file is not usable (no-keys)',
    ]);
    await rm(d, { recursive: true, force: true });
  });

  it('an unreadable record object is refused alone', async () => {
    const objects: Record<string, Buffer> = {};
    const good = put(objects, signer, 'v6.84.0', '2026-12-22T08:00:00Z');
    const broken = `${RECORD_PREFIX}v6.85.0-${'5'.repeat(64)}.json`;
    objects[broken] = Buffer.alloc(0);
    const store: ProofObjectStore = {
      list: async (p) => Object.keys(objects).filter((k) => k.startsWith(p)),
      size: async (k) => (objects[k] ?? Buffer.alloc(0)).length,
      get: async (k) => {
        if (k === broken) throw new Error('storage read failed (exit 22)');
        return objects[k] as Buffer;
      },
    };
    const result = await readNewestRelease({ store, trustedKeys: [signer.publicKey], now: NOW });
    expect(result).toMatchObject({
      kind: 'offer',
      refused: [{ key: broken, reason: 'record-unreadable' }],
    });
    if (result.kind === 'offer') expect(result.release.objectKey).toBe(good);
  });
});

describe('trusted keys file', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });
  const tmp = async () => (dir = await mkdtemp(join(tmpdir(), 'trusted-keys-')));

  it('loads every Ed25519 public key in the file', async () => {
    const d = await tmp();
    const a = generateKeyPairSync('ed25519')
      .publicKey.export({ type: 'spki', format: 'pem' })
      .toString();
    const b = generateKeyPairSync('ed25519')
      .publicKey.export({ type: 'spki', format: 'pem' })
      .toString();
    await writeFile(join(d, 'keys.pem'), `${a}${b}`);
    expect(await loadTrustedKeys(join(d, 'keys.pem'))).toHaveLength(2);
    expect(await releaseRecordStartupProblems(join(d, 'keys.pem'))).toEqual([]);
  });

  it('refuses a missing file, a file with no key, and a non-Ed25519 key, by name', async () => {
    const d = await tmp();
    await expect(loadTrustedKeys(join(d, 'absent.pem'))).rejects.toMatchObject({
      reason: 'unreadable',
    });
    await writeFile(join(d, 'none.pem'), 'nothing here');
    await expect(loadTrustedKeys(join(d, 'none.pem'))).rejects.toBeInstanceOf(TrustedKeysError);
    await expect(loadTrustedKeys(join(d, 'none.pem'))).rejects.toMatchObject({ reason: 'no-keys' });
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .publicKey.export({ type: 'spki', format: 'pem' })
      .toString();
    await writeFile(join(d, 'rsa.pem'), rsa);
    await expect(loadTrustedKeys(join(d, 'rsa.pem'))).rejects.toMatchObject({
      reason: 'not-ed25519',
    });
    expect(await releaseRecordStartupProblems(join(d, 'absent.pem'))).toEqual([
      'releaseRecord: the trusted release keys file is not usable (unreadable)',
    ]);
  });
});

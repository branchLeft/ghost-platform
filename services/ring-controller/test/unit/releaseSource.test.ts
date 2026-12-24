import { afterEach, describe, expect, it } from 'vitest';
import { removeAll } from './helpers/chainFixtures.js';
import {
  BUCKET,
  ENDPOINT,
  NOW,
  canonicalPayload,
  envelopeFor,
  fakeStore,
  keyPaths,
  recordOf,
  signer,
} from './helpers/releaseFixtures.js';
import {
  ENV_PUBLIC_KEY_FILE,
  ENV_READER_KEY_FILE,
  ReleaseSourceConfigError,
  createReadRelease,
} from '../../src/releaseSource.js';
import { recordObjectKey, RECORD_PREFIX } from '../../src/releaseRecord.js';

const dirs: string[] = [];
afterEach(async () => {
  await removeAll(dirs);
});

async function rig(
  options: { readerMode?: number; keys?: ReturnType<typeof signer> } = {}
): Promise<{
  store: ReturnType<typeof fakeStore>;
  signed: ReturnType<typeof signer>;
  read: () => ReturnType<ReturnType<typeof createReadRelease>>;
}> {
  const signed = options.keys ?? signer();
  const store = fakeStore();
  const paths = await keyPaths(signed.keys.publicKey, options.readerMode);
  dirs.push(paths.readerKeyFile.replace(/\/[^/]+$/, ''));
  const readRelease = createReadRelease({
    endpoint: ENDPOINT,
    readerKeyFile: paths.readerKeyFile,
    publicKeyFile: paths.publicKeyFile,
    fetch: store.fetch,
    now: () => NOW,
  });
  return { store, signed, read: () => readRelease() };
}

const putRecord = (store: ReturnType<typeof fakeStore>, signed: ReturnType<typeof signer>, record = recordOf()) => {
  const object = signed.object(record);
  store.objects.set(`${RECORD_PREFIX}${object.name.slice(RECORD_PREFIX.length)}`, object.bytes);
  return object;
};

describe('release source reads signed records from storage', () => {
  it('one signed record gives its digest and version, on the fast path', async () => {
    const r = await rig();
    const record = recordOf();
    putRecord(r.store, r.signed, record);
    expect(await r.read()).toEqual({
      status: 'release',
      release: { digest: record.images['ghost-tenant'], version: 'v6.66.0', route: 'fast-path' },
    });
  });

  it('asks no GitHub host, and signs every request it makes', async () => {
    const r = await rig();
    putRecord(r.store, r.signed);
    await r.read();
    expect(r.store.requests.length).toBeGreaterThan(0);
    expect(r.store.requests.filter((url) => /github/i.test(new URL(url).hostname))).toEqual([]);
    for (const headers of r.store.headers) {
      expect(headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=RELEASEREADER0001\//);
    }
  });

  it('an empty folder is no release, not a refusal', async () => {
    const r = await rig();
    expect(await r.read()).toEqual({ status: 'none' });
  });

  it('takes the newest record by acceptedAt', async () => {
    const r = await rig();
    putRecord(r.store, r.signed, recordOf({ ghostVersion: 'v6.65.0', acceptedAt: '2026-11-01T00:00:00Z' }));
    putRecord(r.store, r.signed, recordOf({ ghostVersion: 'v6.66.0', acceptedAt: '2026-12-03T10:15:00Z' }));
    expect(((await r.read()) as { release: { version: string } }).release.version).toBe('v6.66.0');
  });

  it('a changed byte is refused', async () => {
    const r = await rig();
    const record = recordOf();
    const payload = canonicalPayload(record);
    // Change one byte of the signed payload (the notes link), keep the old signature.
    const changed = Buffer.from(payload.toString('utf8').replace('notes.example.test', 'notes.example.tesu'));
    const bytes = Buffer.from(envelopeFor(payload, r.signed.keys.privateKey, r.signed.keys.publicKey));
    const parsed = JSON.parse(bytes.toString('utf8'));
    parsed.payload = changed.toString('base64');
    r.store.objects.set(recordObjectKey(record), Buffer.from(JSON.stringify(parsed)));
    const reading = await r.read();
    expect(reading).toMatchObject({ status: 'refused', reason: 'record-refused' });
    expect((reading as { detail: string }).detail).toContain('bad-signature');
  });

  it('a record signed by a key that is not trusted is refused', async () => {
    const other = signer();
    const r = await rig();
    const object = other.object(recordOf());
    r.store.objects.set(object.name, object.bytes);
    expect(await r.read()).toMatchObject({ status: 'refused', reason: 'record-refused' });
  });

  it('a listed record that is missing is a named refusal', async () => {
    const r = await rig();
    const object = r.signed.object(recordOf());
    r.store.objects.set(object.name, object.bytes);
    // The listing shows the name, the read finds nothing: remove the body but keep the name listed.
    const fetchMissing = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.searchParams.get('list-type') === '2') {
        return new Response(
          `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${object.name}</Key></Contents></ListBucketResult>`,
          { status: 200 }
        );
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;
    const paths = await keyPaths(r.signed.keys.publicKey);
    const read = createReadRelease({
      endpoint: ENDPOINT,
      readerKeyFile: paths.readerKeyFile,
      publicKeyFile: paths.publicKeyFile,
      fetch: fetchMissing,
      now: () => NOW,
    });
    expect(await read()).toEqual({
      status: 'refused',
      reason: 'record-missing',
      detail: 'a listed record is missing',
    });
  });

  it('a record stored under another name is refused', async () => {
    const r = await rig();
    const object = r.signed.object(recordOf());
    r.store.objects.set(`${RECORD_PREFIX}v6.1.0-${'c'.repeat(64)}.json`, object.bytes);
    expect(await r.read()).toMatchObject({ status: 'refused', reason: 'record-refused' });
  });

  it('a reader key file with a group or other bit set is refused by reason, with no key read', async () => {
    const r = await rig({ readerMode: 0o644 });
    putRecord(r.store, r.signed);
    expect(await r.read()).toEqual({
      status: 'refused',
      reason: 'reader-key-unreadable',
      detail: 'the reader key file was refused (loose-permissions)',
    });
    expect(r.store.requests).toEqual([]);
  });

  it('refuses at construction, naming the setting, when the reader key is unset', () => {
    expect(() =>
      createReadRelease({ endpoint: ENDPOINT, readerKeyFile: '', publicKeyFile: '/x.pub' })
    ).toThrow(ReleaseSourceConfigError);
    try {
      createReadRelease({ endpoint: ENDPOINT, readerKeyFile: '', publicKeyFile: '/x.pub' });
    } catch (error) {
      expect((error as ReleaseSourceConfigError).setting).toBe(ENV_READER_KEY_FILE);
    }
  });

  it('refuses at construction, naming the setting, when the public key is unset', () => {
    try {
      createReadRelease({ endpoint: ENDPOINT, readerKeyFile: '/r.key', publicKeyFile: '' });
    } catch (error) {
      expect((error as ReleaseSourceConfigError).setting).toBe(ENV_PUBLIC_KEY_FILE);
      return;
    }
    throw new Error('expected a refusal');
  });

  it('reads the bucket the release workflow writes to', async () => {
    const r = await rig();
    putRecord(r.store, r.signed);
    await r.read();
    expect(r.store.requests.every((url) => url.includes(`/${BUCKET}`))).toBe(true);
  });
});

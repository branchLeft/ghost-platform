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
  ENV_READER_KEY_FILE,
  ENV_RELEASE_PUBLIC_KEY_FILE,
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

const putRecord = (
  store: ReturnType<typeof fakeStore>,
  signed: ReturnType<typeof signer>,
  record = recordOf()
) => {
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
    putRecord(
      r.store,
      r.signed,
      recordOf({ ghostVersion: 'v6.65.0', acceptedAt: '2026-11-01T00:00:00Z' })
    );
    putRecord(
      r.store,
      r.signed,
      recordOf({ ghostVersion: 'v6.66.0', acceptedAt: '2026-12-03T10:15:00Z' })
    );
    expect(((await r.read()) as { release: { version: string } }).release.version).toBe('v6.66.0');
  });

  it('a changed byte is refused', async () => {
    const r = await rig();
    const record = recordOf();
    const payload = canonicalPayload(record);
    // Change one byte of the signed payload (the notes link), keep the old signature.
    const changed = Buffer.from(
      payload.toString('utf8').replace('notes.example.test', 'notes.example.tesu')
    );
    const bytes = Buffer.from(
      envelopeFor(payload, r.signed.keys.privateKey, r.signed.keys.publicKey)
    );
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
    const fetchMissing = (async (input: string | URL | Request) => {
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
      expect((error as ReleaseSourceConfigError).setting).toBe(ENV_RELEASE_PUBLIC_KEY_FILE);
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

describe('release source refusals, one named reason each', () => {
  const failing = (responder: (url: URL) => Response | Promise<Response>): typeof fetch =>
    (async (input: string | URL | Request) => responder(new URL(String(input)))) as typeof fetch;

  async function readWith(fetchImpl: typeof fetch) {
    const signed = signer();
    const paths = await keyPaths(signed.keys.publicKey);
    return createReadRelease({
      endpoint: ENDPOINT,
      readerKeyFile: paths.readerKeyFile,
      publicKeyFile: paths.publicKeyFile,
      fetch: fetchImpl,
      now: () => NOW,
    })();
  }
  const listing = (body: string) => new Response(body, { status: 200 });

  it('a listing that cannot be read is refused', async () => {
    expect(
      await readWith(
        failing(() => {
          throw new Error('down');
        })
      )
    ).toMatchObject({ reason: 'listing-unreadable' });
    expect(await readWith(failing(() => new Response('', { status: 503 })))).toMatchObject({
      reason: 'listing-unreadable',
    });
  });

  it('a listing that is not a bucket listing is malformed', async () => {
    expect(await readWith(failing(() => listing('<html/>')))).toMatchObject({
      reason: 'listing-malformed',
    });
  });

  it('a listing that is truncated is refused', async () => {
    expect(
      await readWith(
        failing(() =>
          listing('<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>')
        )
      )
    ).toMatchObject({ reason: 'listing-truncated' });
  });

  it('a listed object outside the folder or with a foreign name is malformed', async () => {
    const outside =
      '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>other/x.json</Key></Contents></ListBucketResult>';
    expect(await readWith(failing(() => listing(outside)))).toMatchObject({
      reason: 'listing-malformed',
    });
    const foreign = `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${RECORD_PREFIX}notes.txt</Key></Contents></ListBucketResult>`;
    expect(await readWith(failing(() => listing(foreign)))).toMatchObject({
      reason: 'listing-malformed',
    });
  });

  it('a listing longer than the read limit is truncated', async () => {
    const keys = Array.from(
      { length: 201 },
      (_, i) => `<Contents><Key>${RECORD_PREFIX}v1.0.${i}-${'a'.repeat(64)}.json</Key></Contents>`
    ).join('');
    expect(
      await readWith(
        failing(() =>
          listing(`<ListBucketResult><IsTruncated>false</IsTruncated>${keys}</ListBucketResult>`)
        )
      )
    ).toMatchObject({ reason: 'listing-truncated' });
  });

  it('a record that cannot be read is unreadable, and one that is too large is refused', async () => {
    const name = `${RECORD_PREFIX}v6.66.0-${'a'.repeat(64)}.json`;
    const one = `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>${name}</Key></Contents></ListBucketResult>`;
    expect(
      await readWith(
        failing((url) =>
          url.searchParams.get('list-type') ? listing(one) : new Response('', { status: 500 })
        )
      )
    ).toMatchObject({ reason: 'record-unreadable' });
    expect(
      await readWith(
        failing((url) =>
          url.searchParams.get('list-type')
            ? listing(one)
            : new Response('x'.repeat(64 * 1024 + 1), { status: 200 })
        )
      )
    ).toMatchObject({ reason: 'record-refused' });
  });

  it('two records accepted at the same time are ambiguous', async () => {
    const signed = signer();
    const a = signed.object(recordOf({ ghostVersion: 'v6.66.0' }));
    const b = signed.object(
      recordOf({ ghostVersion: 'v6.67.0', images: { 'ghost-tenant': `sha256:${'d'.repeat(64)}` } })
    );
    const bytes = new Map([
      [a.name, a.bytes],
      [b.name, b.bytes],
    ]);
    const names = [a.name, b.name];
    const fetchImpl = failing((url) => {
      if (url.searchParams.get('list-type')) {
        const keys = names.map((n) => `<Contents><Key>${n}</Key></Contents>`).join('');
        return listing(
          `<ListBucketResult><IsTruncated>false</IsTruncated>${keys}</ListBucketResult>`
        );
      }
      return new Response(
        bytes.get(decodeURIComponent(url.pathname.split('/').slice(2).join('/'))) ?? '',
        {
          status: bytes.has(decodeURIComponent(url.pathname.split('/').slice(2).join('/')))
            ? 200
            : 404,
        }
      );
    });
    const paths = await keyPaths(signed.keys.publicKey);
    const read = createReadRelease({
      endpoint: ENDPOINT,
      readerKeyFile: paths.readerKeyFile,
      publicKeyFile: paths.publicKeyFile,
      fetch: fetchImpl,
      now: () => NOW,
    });
    expect(await read()).toMatchObject({ reason: 'newest-ambiguous' });
  });

  it('a public key file that is refused is named by reason', async () => {
    const signed = signer();
    const paths = await keyPaths(signed.keys.publicKey);
    const read = createReadRelease({
      endpoint: ENDPOINT,
      readerKeyFile: paths.readerKeyFile,
      publicKeyFile: paths.readerKeyFile,
      fetch: fakeStore().fetch,
      now: () => NOW,
    });
    expect(await read()).toMatchObject({ reason: 'public-key-unreadable' });
  });

  it('a reader key file that is missing is named by reason', async () => {
    const signed = signer();
    const paths = await keyPaths(signed.keys.publicKey);
    const read = createReadRelease({
      endpoint: ENDPOINT,
      readerKeyFile: `${paths.readerKeyFile}.absent`,
      publicKeyFile: paths.publicKeyFile,
      fetch: fakeStore().fetch,
      now: () => NOW,
    });
    expect(await read()).toEqual({
      status: 'refused',
      reason: 'reader-key-unreadable',
      detail: 'the reader key file was refused (missing)',
    });
  });

  it('a constructor refuses a non-https endpoint by name', () => {
    expect(() =>
      createReadRelease({
        endpoint: 'http://store.example.test',
        readerKeyFile: '/r',
        publicKeyFile: '/p',
      })
    ).toThrow(ReleaseSourceConfigError);
  });

  it('a reading whose clock throws is a refusal, never a rejection', async () => {
    const signed = signer();
    const paths = await keyPaths(signed.keys.publicKey);
    const read = createReadRelease({
      endpoint: ENDPOINT,
      readerKeyFile: paths.readerKeyFile,
      publicKeyFile: paths.publicKeyFile,
      fetch: (() => {
        throw new TypeError('boom');
      }) as unknown as typeof fetch,
      now: () => {
        throw new Error('clock');
      },
    });
    expect(await read()).toMatchObject({ status: 'refused', reason: 'listing-unreadable' });
  });
});

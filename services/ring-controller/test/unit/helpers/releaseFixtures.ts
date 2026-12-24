/**
 * A fake object store and signed release records for the release adapter's tests. Keys are
 * generated at test time in throwaway directories. Nothing here names GitHub, and the fake
 * store records every URL the adapter asks for, so a test can prove none is a GitHub host.
 */
import { sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keyIdOf, RECORD_PREFIX, recordObjectKey } from '../../../src/releaseRecord.js';
import type { ReleaseRecord } from '../../../src/releaseRecord.js';
import { makeKeys } from './chainFixtures.js';
import type { TestKeys } from './chainFixtures.js';

export const ENDPOINT = 'https://store.example.test';
export const BUCKET = 'branchleft-release-records';
export const NOW = new Date('2026-12-24T00:00:00Z');
export const READER_KEY_BODY = 'RELEASEREADER0001\nreaderSecretValue0001\n';

export const recordOf = (overrides: Partial<ReleaseRecord> = {}): ReleaseRecord => ({
  schema: 'release-record/v1',
  ghostVersion: 'v6.66.0',
  images: { 'ghost-tenant': `sha256:${'a'.repeat(64)}`, 'portal-apps': `sha256:${'b'.repeat(64)}` },
  releaseNotesUrl: 'https://notes.example.test/v6.66.0',
  acceptedAt: '2026-12-03T10:15:00Z',
  ...overrides,
});

/** The canonical payload, spelled as the writer spells it: fixed key order, images sorted. */
export function canonicalPayload(record: ReleaseRecord): Buffer {
  const images: Record<string, string> = {};
  for (const name of Object.keys(record.images).sort())
    images[name] = record.images[name] as string;
  return Buffer.from(
    JSON.stringify({
      schema: record.schema,
      ghostVersion: record.ghostVersion,
      images,
      releaseNotesUrl: record.releaseNotesUrl,
      acceptedAt: record.acceptedAt,
    }),
    'utf8'
  );
}

/** The envelope the writer stores: Ed25519 over the label, the length and the payload bytes. */
export function envelopeFor(payload: Buffer, key: KeyObject, publicKey: KeyObject): string {
  const signedBytes = Buffer.concat([
    Buffer.from(`branchleft-release-record/v1\n${payload.length}\n`, 'utf8'),
    payload,
  ]);
  return `${JSON.stringify({
    format: 'branchleft-release-record/v1',
    keyId: keyIdOf(publicKey),
    payload: payload.toString('base64'),
    signature: sign(null, signedBytes, key).toString('base64'),
  })}\n`;
}

export interface Signer {
  keys: TestKeys;
  /** A signed object for `record`, under its own object name. */
  object(record: ReleaseRecord): { name: string; bytes: Buffer };
}

export function signer(keys: TestKeys = makeKeys()): Signer {
  return {
    keys,
    object(record) {
      const payload = canonicalPayload(record);
      const name = recordObjectKey(record);
      return { name, bytes: Buffer.from(envelopeFor(payload, keys.privateKey, keys.publicKey)) };
    },
  };
}

export interface FakeStore {
  objects: Map<string, Buffer>;
  /** Every URL asked for, in order. */
  requests: string[];
  /** Every request's headers, in order. */
  headers: Record<string, string>[];
  fetch: typeof fetch;
}

/** A store holding named objects. A listed name with no object answers 404 on read. */
export function fakeStore(): FakeStore {
  const objects = new Map<string, Buffer>();
  const requests: string[] = [];
  const headers: Record<string, string>[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: Parameters<typeof fetch>[1]) => {
    const url = new URL(String(input));
    requests.push(url.href);
    headers.push({ ...(init?.headers as Record<string, string>) });
    if (url.searchParams.get('list-type') === '2') {
      const keys = [...objects.keys()]
        .filter((key) => key.startsWith(RECORD_PREFIX))
        .map((key) => `<Contents><Key>${key}</Key></Contents>`)
        .join('');
      const body = `<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>${keys}</ListBucketResult>`;
      return new Response(body, { status: 200 });
    }
    const key = decodeURIComponent(url.pathname.slice(`/${BUCKET}/`.length));
    const bytes = objects.get(key);
    if (bytes === undefined) return new Response('', { status: 404 });
    return new Response(bytes, { status: 200 });
  }) as typeof fetch;
  return { objects, requests, headers, fetch: fetchImpl };
}

/** A reader key file and a public key file, in a throwaway directory, with the given mode for the reader key. */
export async function keyPaths(
  publicKey: KeyObject,
  readerMode = 0o600
): Promise<{ readerKeyFile: string; publicKeyFile: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'rc-release-'));
  const readerKeyFile = join(dir, 'reader.key');
  const publicKeyFile = join(dir, 'release-record.pub');
  await writeFile(readerKeyFile, READER_KEY_BODY, { mode: 0o600 });
  await chmod(readerKeyFile, readerMode);
  await writeFile(publicKeyFile, publicKey.export({ type: 'spki', format: 'pem' }));
  return { readerKeyFile, publicKeyFile };
}

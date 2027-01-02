/**
 * Fixtures for the release reader: a fake Object Storage that answers the two calls the reader
 * makes and records every URL it was asked for, and signed release records built the way the
 * release workflow builds them. Keys are generated at test time and exist nowhere else.
 */
import { generateKeyPairSync, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { mkdtemp, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ENVELOPE_FORMAT,
  RECORD_PREFIX,
  encodePayload,
  keyIdOf,
  recordObjectKey,
} from '../../../src/releaseRecord.js';
import type { ReleaseRecord } from '../../../src/releaseRecord.js';

type RequestInit = NonNullable<Parameters<typeof fetch>[1]>;

export const ENDPOINT = 'https://objects.example.test';
export const BUCKET = 'release-records-test';
export const REGION = 'test-1';
export const ACCESS_KEY_ID = 'TESTREADERKEY0000001';
export const SECRET_ACCESS_KEY = 'testsecretkeytestsecretkeytestsecret00';

export interface Signer {
  publicKey: KeyObject;
  privateKey: KeyObject;
}

export function makeSigner(): Signer {
  const pair = generateKeyPairSync('ed25519');
  return { publicKey: pair.publicKey, privateKey: pair.privateKey };
}

export function recordFor(version: string, digest: string, acceptedAt?: string): ReleaseRecord {
  return {
    schema: 'release-record/v1',
    ghostVersion: version,
    images: { 'ghost-tenant': digest },
    releaseNotesUrl: 'https://notes.example.test/release',
    acceptedAt: acceptedAt ?? '2026-12-20T10:00:00Z',
  };
}

/** The writer's envelope: the canonical payload, signed over the format label and its length. */
export function envelopeFor(record: ReleaseRecord, signer: Signer): string {
  const payload = encodePayload(record);
  const signedBytes = Buffer.concat([
    Buffer.from(`${ENVELOPE_FORMAT}\n${payload.length}\n`, 'utf8'),
    payload,
  ]);
  const signature = sign(null, signedBytes, signer.privateKey);
  return JSON.stringify({
    format: ENVELOPE_FORMAT,
    keyId: keyIdOf(signer.publicKey),
    payload: payload.toString('base64'),
    signature: signature.toString('base64'),
  });
}

/** The object key a record is stored under. */
export function keyOf(record: ReleaseRecord): string {
  return recordObjectKey(record);
}

export const digestOf = (hex: string): string => `sha256:${hex.repeat(64).slice(0, 64)}`;

export interface FakeStore {
  objects: Map<string, Buffer>;
  urls: string[];
  /** Requests whose Authorization header is not an AWS SigV4 header naming the reader key. */
  unsigned: string[];
  fetch: typeof fetch;
  /** Makes every GET of this key answer 500 (a listing is unaffected). */
  fail: Set<string>;
  /** Makes the listing answer 500. */
  failListing: boolean;
  /** Listing answers taken in order, before the default listing. */
  listingPages: string[];
}

/** A fake store: answers ListObjectsV2 and GetObject for the bucket, and records every request. */
export function makeFakeStore(): FakeStore {
  const store: FakeStore = {
    objects: new Map(),
    urls: [],
    unsigned: [],
    fail: new Set(),
    failListing: false,
    listingPages: [],
    fetch: undefined as unknown as typeof fetch,
  };
  store.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    store.urls.push(url.toString());
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    if (!auth.startsWith(`AWS4-HMAC-SHA256 Credential=${ACCESS_KEY_ID}/`)) {
      store.unsigned.push(url.toString());
    }
    if (url.searchParams.get('list-type') === '2') {
      if (store.failListing) return new Response('down', { status: 500 });
      const scripted = store.listingPages.shift();
      if (scripted !== undefined) return new Response(scripted, { status: 200 });
      const prefix = url.searchParams.get('prefix') ?? '';
      const keys = [...store.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
      const body = `<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>${keys
        .map((key) => `<Contents><Key>${key}</Key></Contents>`)
        .join('')}</ListBucketResult>`;
      return new Response(body, { status: 200 });
    }
    const key = url.pathname.replace(`/${BUCKET}/`, '');
    const bytes = store.objects.get(key);
    if (bytes === undefined || store.fail.has(key)) return new Response('no', { status: 404 });
    return new Response(new Uint8Array(bytes), { status: 200 });
  }) as typeof fetch;
  return store;
}

export interface Rig {
  dir: string;
  readerCredentialFile: string;
  trustedKeysFile: string;
}

/** Writes a reader credential (0600) and a trusted keys file (0644) under a fresh directory. */
export async function makeRig(signers: readonly Signer[], credential = true): Promise<Rig> {
  const dir = await mkdtemp(join(tmpdir(), 'ring-release-'));
  const readerCredentialFile = join(dir, 'reader.credential');
  const trustedKeysFile = join(dir, 'trusted.pub');
  if (credential) {
    await writeFile(readerCredentialFile, `${ACCESS_KEY_ID}\n${SECRET_ACCESS_KEY}\n`, {
      mode: 0o600,
    });
    await chmod(readerCredentialFile, 0o600);
  }
  await writeFile(
    trustedKeysFile,
    signers.map((s) => s.publicKey.export({ type: 'spki', format: 'pem' }) as string).join('')
  );
  return { dir, readerCredentialFile, trustedKeysFile };
}

/** The prefix a record lives under; re-exported for tests that name the folder. */
export { RECORD_PREFIX };

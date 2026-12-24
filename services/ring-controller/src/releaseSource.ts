import { encodeObjectPath, sha256OfBytes, signV4 } from './awsSigV4.js';
import type { Release } from './ringController.js';
import { LEDGER_REGION, isLedgerEndpoint } from './ledgerS3Sink.js';
import {
  MAX_ENVELOPE_BYTES,
  RECORD_PREFIX,
  TENANT_IMAGE,
  readReleaseRecord,
} from './releaseRecord.js';
import type { ReleaseRecord } from './releaseRecord.js';
import { KeyFileError, loadPublicKeyFile, loadReaderKeyFile } from './signingKeyFile.js';
import type { LedgerWriterCredentials } from './ledgerS3Sink.js';
import type { KeyObject } from 'node:crypto';

/**
 * The release adapter of the ring controller: reads the signed release records the release
 * workflow writes to our own object storage under `release-records/v1/`. It never asks GitHub:
 * no GitHub URL, no `gh`, no child process. Each record's signature is verified in process
 * (`releaseRecord.ts`) against a committed public key before anything in it is used.
 *
 * Reading: list the folder, read every record, refuse the whole reading if any record is
 * refused (fail closed, as the rest of the controller does), and take the newest by
 * `acceptedAt`. An empty folder is `none`. Every failure is a `refused` reading with a fixed
 * reason, never a default release.
 *
 * The read-only key is a file (`RING_CONTROLLER_RELEASE_READER_KEY_FILE`), loaded with the same
 * permission checks as the ledger writer's key, on each read. It is refused by name when unset.
 * Placing that key on the host is an ops step and is not done here.
 */

/** The bucket the release workflow writes to. Equal to `RELEASE_RECORDS_BUCKET` in shared-infra. */
export const RELEASE_RECORDS_BUCKET = 'branchleft-release-records';
/** The read-only key file. Required; refused by name when unset. */
export const ENV_READER_KEY_FILE = 'RING_CONTROLLER_RELEASE_READER_KEY_FILE';
/** The committed public key the records are verified with. Required; refused by name when unset. */
export const ENV_RELEASE_PUBLIC_KEY_FILE = 'RING_CONTROLLER_RELEASE_PUBLIC_KEY_FILE';
/** A record's object name: `v<version>-<64 hex digest>.json`, under the folder. */
const RECORD_NAME = /^v[0-9]+\.[0-9]+\.[0-9]+-[0-9a-f]{64}\.json$/;
const LISTED_KEY = /<Key>([^<]*)<\/Key>/g;
/** More records than this is refused as truncated rather than read partly. */
export const MAX_LISTED_RECORDS = 200;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30 * 1000;
const EMPTY_SHA256 = sha256OfBytes(Buffer.alloc(0));

export type ReleaseRefusal =
  | 'reader-key-unreadable'
  | 'public-key-unreadable'
  | 'listing-unreadable'
  | 'listing-truncated'
  | 'listing-malformed'
  | 'record-missing'
  | 'record-unreadable'
  | 'record-refused'
  | 'newest-ambiguous'
  | 'release-source-failed';

/** `none`: no record is stored. `refused`: the store holds records and they cannot be taken. */
export type ReleaseReading =
  | { status: 'release'; release: Release }
  | { status: 'none' }
  | { status: 'refused'; reason: ReleaseRefusal; detail: string };

/** Thrown at construction, naming the setting, when a required path is not given. */
export class ReleaseSourceConfigError extends Error {
  readonly setting: string;
  constructor(setting: string) {
    super(`release source refused: ${setting} is unset`);
    this.name = 'ReleaseSourceConfigError';
    this.setting = setting;
  }
}

export interface ReleaseSourceConfig {
  /** An https origin, no path: the Object Storage endpoint. */
  endpoint: string;
  /** Defaults to `RELEASE_RECORDS_BUCKET`. */
  bucket?: string;
  /** Defaults to the estate's Object Storage region. */
  region?: string;
  /** Path to the read-only key file. Must be non-empty. */
  readerKeyFile: string;
  /** Path to the committed public key file. Must be non-empty. */
  publicKeyFile: string;
  /** Defaults to the global `fetch`. Tests inject a fake store here. */
  fetch?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
}

const refused = (reason: ReleaseRefusal, detail: string): ReleaseReading => ({
  status: 'refused',
  reason,
  detail,
});

/** Reads a body up to `limit` bytes. Null when it is over the limit. */
async function readBodyCapped(response: Response, limit: number): Promise<Buffer | null> {
  if (response.body === null) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * Builds `readRelease()`. It refuses at construction when a path is unset, and never rejects
 * after that: every failure is a `refused` reading.
 */
export function createReadRelease(config: ReleaseSourceConfig): () => Promise<ReleaseReading> {
  if (config.readerKeyFile === '') throw new ReleaseSourceConfigError(ENV_READER_KEY_FILE);
  if (config.publicKeyFile === '') throw new ReleaseSourceConfigError(ENV_RELEASE_PUBLIC_KEY_FILE);
  if (!isLedgerEndpoint(config.endpoint)) throw new ReleaseSourceConfigError('endpoint');

  const bucket = config.bucket ?? RELEASE_RECORDS_BUCKET;
  const region = config.region ?? LEDGER_REGION;
  const doFetch = config.fetch ?? fetch;
  const now = config.now ?? (() => new Date());
  const timeoutMs = config.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const host = new URL(config.endpoint).host;

  /** One signed, read-only GET. Redirects are refused: a redirect would carry the signature elsewhere. */
  async function get(
    credentials: LedgerWriterCredentials,
    path: string,
    query: string
  ): Promise<Response> {
    const signed = signV4({
      method: 'GET',
      host,
      path,
      query,
      headers: {},
      payloadSha256: EMPTY_SHA256,
      region,
      service: 's3',
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey,
      now: now(),
    });
    return doFetch(`https://${host}${path}${query === '' ? '' : `?${query}`}`, {
      method: 'GET',
      headers: signed.headers,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  async function read(): Promise<ReleaseReading> {
    let credentials: LedgerWriterCredentials;
    let publicKey: KeyObject;
    try {
      credentials = await loadReaderKeyFile(config.readerKeyFile);
    } catch (error) {
      const code = error instanceof KeyFileError ? error.code : 'unreadable';
      return refused('reader-key-unreadable', `the reader key file was refused (${code})`);
    }
    try {
      publicKey = await loadPublicKeyFile(config.publicKeyFile);
    } catch (error) {
      const code = error instanceof KeyFileError ? error.code : 'unreadable';
      return refused('public-key-unreadable', `the public key file was refused (${code})`);
    }

    const query = `list-type=2&prefix=${encodeURIComponent(RECORD_PREFIX)}`;
    let listing: string;
    try {
      const response = await get(credentials, `/${bucket}`, query);
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined);
        return refused('listing-unreadable', `the record listing answered ${response.status}`);
      }
      const body = await readBodyCapped(response, MAX_ENVELOPE_BYTES * MAX_LISTED_RECORDS);
      if (body === null) return refused('listing-malformed', 'the record listing is too large');
      listing = body.toString('utf8');
    } catch {
      return refused('listing-unreadable', 'the record listing could not be read');
    }
    if (!listing.includes('<ListBucketResult')) {
      return refused('listing-malformed', 'the record listing is not a bucket listing');
    }
    if (/<IsTruncated>true<\/IsTruncated>/.test(listing)) {
      return refused('listing-truncated', 'the record listing is longer than it will read');
    }
    const names: string[] = [];
    for (const match of listing.matchAll(LISTED_KEY)) {
      const key = match[1] ?? '';
      if (!key.startsWith(RECORD_PREFIX)) {
        return refused('listing-malformed', 'the listing holds an object outside the folder');
      }
      const name = key.slice(RECORD_PREFIX.length);
      if (!RECORD_NAME.test(name)) {
        return refused('listing-malformed', 'the listing holds an object that is not a record');
      }
      names.push(key);
    }
    if (names.length > MAX_LISTED_RECORDS) {
      return refused('listing-truncated', 'the record listing is longer than it will read');
    }
    if (names.length === 0) return { status: 'none' };

    const records: ReleaseRecord[] = [];
    for (const key of names) {
      let bytes: Buffer;
      try {
        const response = await get(credentials, `/${bucket}/${encodeObjectPath(key)}`, '');
        if (response.status === 404) {
          await response.body?.cancel().catch(() => undefined);
          return refused('record-missing', 'a listed record is missing');
        }
        if (response.status !== 200) {
          await response.body?.cancel().catch(() => undefined);
          return refused('record-unreadable', `a record answered ${response.status}`);
        }
        const body = await readBodyCapped(response, MAX_ENVELOPE_BYTES);
        if (body === null) return refused('record-refused', 'a record is too large to be one');
        bytes = body;
      } catch {
        return refused('record-unreadable', 'a record could not be read');
      }
      // Only a record whose signature verifies is used. Anything else refuses the whole reading.
      const checked = readReleaseRecord(bytes, { trustedKeys: [publicKey], objectKey: key });
      if (!checked.ok) {
        return refused('record-refused', `a record was refused (${checked.reason})`);
      }
      records.push(checked.record);
    }

    records.sort((a, b) =>
      a.acceptedAt < b.acceptedAt ? 1 : a.acceptedAt > b.acceptedAt ? -1 : 0
    );
    const newest = records[0] as ReleaseRecord;
    if (records[1]?.acceptedAt === newest.acceptedAt) {
      return refused('newest-ambiguous', 'two records were accepted at the same time');
    }
    return {
      status: 'release',
      release: {
        digest: newest.images[TENANT_IMAGE] as string,
        version: newest.ghostVersion,
        route: 'fast-path',
      },
    };
  }

  return async () => {
    try {
      return await read();
    } catch {
      return refused('release-source-failed', 'the release source failed');
    }
  };
}
